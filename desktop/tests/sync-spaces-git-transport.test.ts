// desktop/tests/sync-spaces-git-transport.test.ts
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { GitTransport } from '../src/main/sync-spaces/git-transport';
import { PERSONAL_KEPT_HERE } from '../src/main/sync-spaces/guards';
import type { SyncSpace } from '../src/main/sync-spaces/types';
import { describeTransportContract, TransportHarness } from './sync-transport-contract';

// Real git subprocesses: wall-clock scales with load, so the ceiling is generous (it only
// bounds failures). Covers the describeTransportContract() cases too.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// Real git, local bare repo as the "GitHub" remote. Needs git on PATH (CI has it).
async function makeHarness(): Promise<TransportHarness> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gt-'));
  const bare = path.join(tmp, 'remote.git');
  fs.mkdirSync(bare);
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
  let n = 0;
  const transport = new GitTransport({ deviceName: 'TestDevice' });
  return {
    transport,
    async makeDeviceSpace(): Promise<SyncSpace> {
      const root = path.join(tmp, `device-${n++}`);
      fs.mkdirSync(root, { recursive: true });
      const space: SyncSpace = { id: 'project:contract', kind: 'project', root };
      await transport.init(space);
      await transport.setRemote(space, bare);
      return space;
    },
    // Windows holds handles briefly after git exits (EPERM), so retry.
    async cleanup() { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); },
  };
}

describeTransportContract('GitTransport', makeHarness);

describe('GitTransport specifics', () => {
  // WHY (card #377): the GitHub token is remembered for a while; git refusing OUR token is what makes the client look again.
  it('tells the token source when git refuses the token, and only then', () => {
    const told = vi.fn();
    const t = new GitTransport({ deviceName: 'T', onAuthRejected: told });
    const note = (r: { code: number; stderr: string; tokenUsed: boolean }): void => (t as unknown as { noteAuthRejected(r: unknown): void }).noteAuthRejected({ stdout: '', ...r });
    note({ code: 128, stderr: "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/x/y.git/'", tokenUsed: true });
    expect(told).toHaveBeenCalledTimes(1);
    note({ code: 128, stderr: 'fatal: Authentication failed', tokenUsed: false });   // no token was used: nothing to forget
    note({ code: 128, stderr: 'fatal: unable to access: Could not resolve host', tokenUsed: true });   // offline is not a refusal
    note({ code: 0, stderr: 'Authentication failed', tokenUsed: true });
    expect(told).toHaveBeenCalledTimes(1);
  });

  // A link with nothing behind it at the copy's name is taken: writing there would follow it out of the folder.
  it.runIf(process.platform !== 'win32')('a conflict copy is never written through a broken link', async () => {
    const h = await makeHarness();
    try {
      const a = await h.makeDeviceSpace(); const b = await h.makeDeviceSpace();
      const file = (s: SyncSpace) => path.join(s.root, 'plan.md');
      fs.writeFileSync(file(a), 'base\n'); await h.transport.push(a, 'base'); await h.transport.pull(b);
      fs.writeFileSync(file(a), 'from A\n'); await h.transport.push(a, 'A');
      fs.writeFileSync(file(b), 'from B\n');
      const outside = path.join(path.dirname(b.root), 'outside.md');
      const name = `plan (from TestDevice, ${new Date().toISOString().slice(0, 10)}).md`;
      fs.symlinkSync(outside, path.join(b.root, name));
      const { conflictCopies } = await h.transport.pull(b);
      expect(fs.existsSync(outside)).toBe(false);
      expect(conflictCopies).toHaveLength(1);
      expect(fs.readFileSync(path.join(b.root, conflictCopies[0]), 'utf8')).toBe('from B\n');
    } finally { await h.cleanup(); }
  });

  // A file where a folder is coming. A synced one is git's to merge; one git does not manage must not be replaced.
  describe('a file turned into a folder on another device', () => {
    const texts = (root: string): string => fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.name !== '.youcoded')
      .map((e) => e.isDirectory() ? texts(path.join(root, e.name)) : fs.readFileSync(path.join(root, e.name), 'utf8')).join('');
    async function turned(rel: string) {
      const h = await makeHarness();
      const a = await h.makeDeviceSpace(); const b = await h.makeDeviceSpace();
      const put = (s: SyncSpace, name: string, text: string) => { fs.mkdirSync(path.dirname(path.join(s.root, name)), { recursive: true }); fs.writeFileSync(path.join(s.root, name), text); };
      put(a, rel, 'first\n'); await h.transport.push(a, 'file'); await h.transport.pull(b);
      fs.rmSync(path.join(a.root, rel)); put(a, `${rel}/in.md`, 'from A\n'); await h.transport.push(a, 'folder');
      return { h, a, b, put };
    }

    it.each([['unchanged', false], ['edited', true]])('a synced file, %s here: sync goes on and nothing typed is lost', async (_n, edit) => {
      const { h, a, b, put } = await turned('z');
      try {
        if (edit) put(b, 'z', 'typed on B\n');
        await h.transport.pull(b); await h.transport.push(b, 'b'); await h.transport.pull(a);
        for (const s of [a, b]) {
          expect(texts(s.root)).toContain('from A');
          if (edit) expect(texts(s.root)).toContain('typed on B');
        }
      } finally { await h.cleanup(); }
    });

    // Mac and Windows disks find `Notes` under `notes`; elsewhere these are two names and nothing is in the way.
    it('a synced file whose name differs only in capitals does not stop sync', async () => {
      const { h, a, b, put } = await turned('Notes');
      try {
        fs.rmSync(path.join(a.root, 'Notes'), { recursive: true }); put(a, 'notes/in.md', 'from A\n'); await h.transport.push(a, 'capitals');
        await h.transport.pull(b);
        expect(texts(b.root)).toContain('from A');
      } finally { await h.cleanup(); }
    });

    it.each([
      ['an ignored file', 'z', 'project', (b: SyncSpace) => fs.appendFileSync(path.join(b.root, '.youcoded', 'sync.git', 'info', 'exclude'), '/z\n')],
      ['a file kept on this computer', PERSONAL_KEPT_HERE[0].slice(0, -1), 'personal', () => {}],
    ] as const)('%s in the way keeps its text', async (_n, rel, kind, arrange) => {
      const h = await makeHarness();
      try {
        const a = await h.makeDeviceSpace(); const b: SyncSpace = { ...(await h.makeDeviceSpace()), kind };
        const put = (s: SyncSpace, name: string, text: string) => { fs.mkdirSync(path.dirname(path.join(s.root, name)), { recursive: true }); fs.writeFileSync(path.join(s.root, name), text); };
        put(a, 'other.md', 'other\n'); await h.transport.push(a, 'base'); await h.transport.pull(b);
        arrange(b); put(b, rel, 'only here\n');
        put(a, `${rel}/in.md`, 'from A\n'); await h.transport.push(a, 'folder');
        await expect(h.transport.pull(b)).rejects.toThrow('ENOTDIR');
        expect(fs.readFileSync(path.join(b.root, rel), 'utf8')).toBe('only here\n');
      } finally { await h.cleanup(); }
    });
  });

  // WHY: the phone's git has an empty template folder, so `git init` makes no info/ and sync died with ENOENT.
  it('init works when git creates no info/ folder (the phone)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gt-noinfo-'));
    const empty = path.join(tmp, 'empty-templates'); fs.mkdirSync(empty);
    const root = path.join(tmp, 'space'); fs.mkdirSync(root);
    const before = process.env.GIT_TEMPLATE_DIR;
    process.env.GIT_TEMPLATE_DIR = empty;
    try {
      const transport = new GitTransport({ deviceName: 'Phone' });
      const space: SyncSpace = { id: 'project:noinfo', kind: 'project', root };
      await transport.init(space);
      const gd = (transport as any).gitDir(space);
      expect(fs.readFileSync(path.join(gd, 'info', 'attributes'), 'utf8')).toBe('* -text\n');
      expect(fs.existsSync(path.join(gd, 'info', 'exclude'))).toBe(true);
      // a repo made earlier without info/ heals on the next init
      fs.rmSync(path.join(gd, 'info'), { recursive: true });
      await transport.init(space);
      expect(fs.existsSync(path.join(gd, 'info', 'exclude'))).toBe(true);
    } finally {
      if (before === undefined) delete process.env.GIT_TEMPLATE_DIR; else process.env.GIT_TEMPLATE_DIR = before;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // WHY: Antigravity chats stay on their own computer in v1 (PROVIDER_CAPS.syncsTranscript), and so do their records (title, folder, tags,
  // note): another computer could show nothing for them. Other providers' records go as before.
  it('the Personal space keeps Antigravity chat records on this computer and sends the others', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gt-local-'));
    try {
      const bare = path.join(tmp, 'remote.git');
      execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
      const transport = new GitTransport({ deviceName: 'TestDevice' });
      const space: SyncSpace = { id: 'personal', kind: 'personal', root: path.join(tmp, 'Personal') };
      for (const provider of ['antigravity', 'claude', 'native']) {
        for (const folder of ['Conversations', 'ConversationNames']) {
          fs.mkdirSync(path.join(space.root, folder, provider), { recursive: true });
          fs.writeFileSync(path.join(space.root, folder, provider, 'a.json'), '{"title":"x"}');
        }
      }
      await transport.init(space);
      await transport.setRemote(space, bare);
      await transport.push(space, 'sync');
      const sent = execFileSync('git', ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).trim().split('\n');
      // Nothing of an Antigravity chat leaves the computer through sync, names included.
      expect(sent.sort()).toEqual(['ConversationNames/claude/a.json', 'ConversationNames/native/a.json', 'Conversations/claude/a.json', 'Conversations/native/a.json']);
      // A project space is not the Personal space: nothing of this applies there.
      const project: SyncSpace = { id: 'project:p', kind: 'project', root: path.join(tmp, 'Project') };
      fs.mkdirSync(project.root);
      await transport.init(project);
      expect(fs.readFileSync(path.join((transport as any).gitDir(project), 'info', 'exclude'), 'utf8')).not.toContain('antigravity');
    } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  });

  it('the Personal space still syncs when no provider keeps its chats on this computer', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gt-nokept-'));
    // WHY emptied in place: git-transport reads this same list; an empty one is what a build would have if every provider synced its chats.
    const kept = PERSONAL_KEPT_HERE.splice(0);
    try {
      const bare = path.join(tmp, 'remote.git');
      execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
      const tree = () => execFileSync('git', ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).sort();
      const device = async (name: string) => {
        const transport = new GitTransport({ deviceName: name });
        const space: SyncSpace = { id: 'personal', kind: 'personal', root: path.join(tmp, name) };
        fs.mkdirSync(space.root, { recursive: true });
        await transport.init(space);
        await transport.setRemote(space, bare);
        return { transport, space };
      };
      const a = await device('A');
      fs.mkdirSync(path.join(a.space.root, 'Conversations', 'claude'), { recursive: true });
      fs.writeFileSync(path.join(a.space.root, 'Conversations', 'claude', 'a.json'), '{"title":"x"}');
      await a.transport.push(a.space, 'sync');
      expect(tree()).toEqual(['Conversations/claude/a.json']);
      const b = await device('B');
      await b.transport.pull(b.space);
      expect(fs.readFileSync(path.join(b.space.root, 'Conversations', 'claude', 'a.json'), 'utf8')).toBe('{"title":"x"}');
      fs.writeFileSync(path.join(b.space.root, 'note.md'), 'hi');
      await b.transport.push(b.space, 'sync');
      expect(tree()).toEqual(['Conversations/claude/a.json', 'note.md']);
    } finally {
      PERSONAL_KEPT_HERE.push(...kept);
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  // An earlier build sent Antigravity records and names before they were kept here. Ignoring a folder does not take back what git already
  // tracks, so they are taken out of the sync copy, while every computer keeps its own files on disk.
  describe('Antigravity leftovers an earlier build already sent', () => {
    const tree = (bare: string) => execFileSync('git', ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).sort();
    /** A computer on a build from before the records were kept here sends these files: plain git, as that build's sync did. */
    const oldBuildSends = (transport: GitTransport, space: SyncSpace, rels: string[]) => {
      const git = (...args: string[]) => execFileSync('git', ['--git-dir', (transport as any).gitDir(space), '--work-tree', space.root, ...args], { encoding: 'utf8' });
      git('add', '-f', '--', ...rels);
      git('commit', '-q', '-m', 'old build');
      git('push', '-q', 'origin', 'main');
    };
    const write = (root: string, rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
    const setup = async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gt-left-'));
      const bare = path.join(tmp, 'remote.git');
      execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
      const device = async (name: string) => {
        const transport = new GitTransport({ deviceName: name });
        const space: SyncSpace = { id: 'personal', kind: 'personal', root: path.join(tmp, name) };
        fs.mkdirSync(space.root);
        await transport.init(space);
        await transport.setRemote(space, bare);
        return { transport, space };
      };
      return { tmp, bare, device };
    };

    it('are taken out of the sync copy on the next sync, and stay on this computer', async () => {
      const { tmp, bare, device } = await setup();
      try {
        const a = await device('Laptop');
        write(a.space.root, 'Conversations/antigravity/c1.json', 'record');
        write(a.space.root, 'ConversationNames/antigravity/c1.json', 'name');
        write(a.space.root, 'Conversations/claude/c2.json', 'claude record');
        oldBuildSends(a.transport, a.space, ['Conversations', 'ConversationNames']);
        expect(tree(bare)).toContain('Conversations/antigravity/c1.json');
        await a.transport.push(a.space, 'sync'); // the first sync on the new build
        expect(tree(bare)).toEqual(['Conversations/claude/c2.json']);
        expect(fs.readFileSync(path.join(a.space.root, 'Conversations/antigravity/c1.json'), 'utf8')).toBe('record');
        expect(fs.readFileSync(path.join(a.space.root, 'ConversationNames/antigravity/c1.json'), 'utf8')).toBe('name');
      } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
    });

    it('another computer cleaning them up never deletes the first computer\'s own files', async () => {
      const { tmp, bare, device } = await setup();
      try {
        const a = await device('Laptop');
        const b = await device('Desktop');
        write(a.space.root, 'Conversations/antigravity/c1.json', 'laptop record');
        oldBuildSends(a.transport, a.space, ['Conversations']);
        await b.transport.pull(b.space); // the desktop got a copy of the laptop's record
        expect(fs.existsSync(path.join(b.space.root, 'Conversations/antigravity/c1.json'))).toBe(true);
        // Both are updated; the desktop syncs first and takes the record out of the sync copy.
        await b.transport.push(b.space, 'sync');
        expect(tree(bare)).toEqual([]);
        // The laptop then syncs: its own record is untouched, and nothing comes back.
        write(a.space.root, 'Conversations/antigravity/c1.json', 'laptop record, renamed');
        await a.transport.pull(a.space);
        await a.transport.push(a.space, 'sync');
        expect(fs.readFileSync(path.join(a.space.root, 'Conversations/antigravity/c1.json'), 'utf8')).toBe('laptop record, renamed');
        expect(tree(bare)).toEqual([]);
        expect(fs.readdirSync(path.join(a.space.root, 'Conversations/antigravity'))).toEqual(['c1.json']); // no "(from …)" copy
      } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
    });

    it('a change from a computer still on the old build is not taken back into the sync copy, and keeps this computer\'s copy as it was', async () => {
      const { tmp, bare, device } = await setup();
      try {
        const a = await device('Laptop');
        const b = await device('Desktop');
        write(a.space.root, 'Conversations/antigravity/c1.json', 'v1');
        oldBuildSends(a.transport, a.space, ['Conversations']);
        await b.transport.pull(b.space); // the desktop (already updated) got v1 and has not sent anything since
        // The laptop, still on the old build, changes its record and sends it first.
        write(a.space.root, 'Conversations/antigravity/c1.json', 'v2');
        oldBuildSends(a.transport, a.space, ['Conversations']);
        await b.transport.pull(b.space);
        await b.transport.push(b.space, 'sync');
        expect(tree(bare)).toEqual([]);
        expect(fs.readFileSync(path.join(b.space.root, 'Conversations/antigravity/c1.json'), 'utf8')).toBe('v1');
        expect(fs.readdirSync(path.join(b.space.root, 'Conversations/antigravity'))).toEqual(['c1.json']);
      } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
    });
  });

  it('oversize files are excluded from sync and reported', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    // 50MB cap — write cap+1 bytes sparsely is slow; instead the transport takes
    // an injectable cap for tests:
    const small = new GitTransport({ deviceName: 'T', maxFileBytes: 10 });
    fs.writeFileSync(path.join(a.root, 'big.bin'), 'x'.repeat(11));
    fs.writeFileSync(path.join(a.root, 'ok.md'), 'fine');
    const r = await small.push(a, 'mixed');
    expect(r.pushed).toBe(true);
    expect(r.oversize).toEqual(['big.bin']);
    await h.cleanup();
  });

  it('a tracked file that grows past the cap is excluded ONCE, not re-appended every sync', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    const small = new GitTransport({ deviceName: 'T', maxFileBytes: 10 });
    fs.writeFileSync(path.join(a.root, 'log.txt'), 'tiny'); // under cap → gets tracked
    await small.push(a, 'small');
    fs.writeFileSync(path.join(a.root, 'log.txt'), 'x'.repeat(11)); // grows past cap
    const r1 = await small.push(a, 'grew');
    expect(r1.oversize).toEqual(['log.txt']);
    // info/exclude only silences UNTRACKED files, so `git add -A` re-stages the
    // tracked file's growth on EVERY sync — each cycle must not re-append its
    // exclude line (unbounded info/exclude growth at poll cadence).
    const r2 = await small.push(a, 'again');
    expect(r2.oversize).toEqual(['log.txt']);
    const exclude = fs.readFileSync(path.join(a.root, '.youcoded', 'sync.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('\n').filter(l => l === '/log.txt').length).toBe(1);
    await h.cleanup();
  });

  // Push must never send an oversize file, however it got committed: GitHub refuses >100 MiB
  // and every later upload would fail.
  describe('an oversize file already committed locally never leaves the device', () => {
    const gitIn = (space: SyncSpace, args: string[]) => execFileSync('git', args, {
      cwd: space.root, encoding: 'utf8',
      env: { ...process.env, GIT_DIR: path.join(space.root, '.youcoded', 'sync.git'), GIT_WORK_TREE: space.root },
    });
    // Bypasses the transport's own add/unstage — the shape a lost race leaves behind.
    const commitRaw = (space: SyncSpace, msg: string) => { gitIn(space, ['add', '-A']); gitIn(space, ['commit', '-qm', msg]); };
    const remoteBlobSizes = (bare: string) => execFileSync('sh', ['-c',
      `git --git-dir="${bare}" rev-list --objects --no-object-names --all | git --git-dir="${bare}" cat-file --batch-check='%(objecttype) %(objectsize)' | awk '$1=="blob"{print $2}'`,
    ], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
    // Largest blob GitHub holds. Throws on an empty remote so a broken probe
    // can never pass as "nothing too big" (Math.max() of nothing is -Infinity).
    const largestRemoteBlob = (bare: string) => {
      const sizes = remoteBlobSizes(bare);
      if (!sizes.length) throw new Error('remote has no blobs — probe is broken');
      return Math.max(...sizes);
    };
    const bareOf = (space: SyncSpace) => gitIn(space, ['remote', 'get-url', 'origin']).trim();

    it('drops the oversize version, still pushes the rest, keeps the file on disk and reports it', async () => {
      const h = await makeHarness();
      const a = await h.makeDeviceSpace();
      const small = new GitTransport({ deviceName: 'T', maxFileBytes: 10 });
      fs.writeFileSync(path.join(a.root, 'chat.jsonl'), 'tiny');
      await small.push(a, 'base'); // published at a legal size
      fs.writeFileSync(path.join(a.root, 'chat.jsonl'), 'x'.repeat(11));
      fs.writeFileSync(path.join(a.root, 'note.md'), 'hello');
      commitRaw(a, 'leaked');
      const r = await small.push(a, 'next');
      expect(r.pushed).toBe(true);
      expect(r.oversize).toEqual(['chat.jsonl']);
      expect(largestRemoteBlob(bareOf(a))).toBeLessThanOrEqual(10);
      // A second device receives note.md, and the last LEGAL chat.jsonl.
      const b = await h.makeDeviceSpace();
      await h.transport.pull(b);
      expect(fs.readFileSync(path.join(b.root, 'note.md'), 'utf8')).toBe('hello');
      expect(fs.readFileSync(path.join(b.root, 'chat.jsonl'), 'utf8')).toBe('tiny');
      // Nothing on this device was touched.
      expect(fs.readFileSync(path.join(a.root, 'chat.jsonl'), 'utf8')).toBe('x'.repeat(11));
      await h.cleanup();
    });

    it('drops an oversize blob that only exists in an intermediate unpublished commit', async () => {
      const h = await makeHarness();
      const a = await h.makeDeviceSpace();
      const small = new GitTransport({ deviceName: 'T', maxFileBytes: 10 });
      fs.writeFileSync(path.join(a.root, 'ok.md'), 'fine');
      await small.push(a, 'base');
      fs.writeFileSync(path.join(a.root, 'dump.bin'), 'x'.repeat(11));
      commitRaw(a, 'leaked');
      fs.rmSync(path.join(a.root, 'dump.bin'));
      fs.writeFileSync(path.join(a.root, 'ok.md'), 'fine again');
      commitRaw(a, 'deleted it later');
      const r = await small.push(a, 'next');
      expect(r.pushed).toBe(true);
      expect(largestRemoteBlob(bareOf(a))).toBeLessThanOrEqual(10);
      await h.cleanup();
    });

    // An over-cap file as the only unpublished change is not a "Sync failed".
    it('an over-cap file that is the only unpublished change ends quietly with nothing pushed', async () => {
      const h = await makeHarness();
      const a = await h.makeDeviceSpace();
      const small = new GitTransport({ deviceName: 'T', maxFileBytes: 10 });
      fs.writeFileSync(path.join(a.root, 'chat.jsonl'), 'tiny');
      await small.push(a, 'base');
      const before = gitIn(a, ['ls-remote', bareOf(a), 'refs/heads/main']);
      fs.writeFileSync(path.join(a.root, 'chat.jsonl'), 'x'.repeat(11));
      commitRaw(a, 'leaked');
      const r = await small.push(a, 'next');
      expect(r).toMatchObject({ pushed: false, oversize: ['chat.jsonl'] });
      expect(gitIn(a, ['ls-remote', bareOf(a), 'refs/heads/main'])).toBe(before);
      await h.cleanup();
    });

    // Review F3: a name git would read as pathspec magic must still be held back.
    it('holds back a file whose name starts with a colon, and leaves a look-alike name alone', async () => {
      const h = await makeHarness();
      const a = await h.makeDeviceSpace();
      const small = new GitTransport({ deviceName: 'T', maxFileBytes: 10 });
      fs.writeFileSync(path.join(a.root, 'f1.md'), 'v1');
      await small.push(a, 'base');
      // Windows forbids ":" in file names, so the colon case is POSIX-only;
      // the glob look-alike runs everywhere.
      const colon = process.platform !== 'win32';
      if (colon) fs.writeFileSync(path.join(a.root, ':big'), 'x'.repeat(11));
      fs.writeFileSync(path.join(a.root, 'f[1].md'), 'x'.repeat(11));
      fs.writeFileSync(path.join(a.root, 'f1.md'), 'v2');
      commitRaw(a, 'leaked');
      const r = await small.push(a, 'next');
      expect(r.pushed).toBe(true);
      expect([...r.oversize].sort()).toEqual(colon ? [':big', 'f[1].md'] : ['f[1].md']);
      expect(largestRemoteBlob(bareOf(a))).toBeLessThanOrEqual(10);
      expect(gitIn(a, ['show', 'origin/main:f1.md'])).toBe('v2');
      await h.cleanup();
    });

    // Review F7: a big file already published and unchanged is not "held back".
    it('does not report a big file that is already published and unchanged', async () => {
      const h = await makeHarness();
      const a = await h.makeDeviceSpace();
      fs.writeFileSync(path.join(a.root, 'old.bin'), 'x'.repeat(11));
      await h.transport.push(a, 'published under the normal cap');
      const small = new GitTransport({ deviceName: 'T', maxFileBytes: 10 });
      fs.writeFileSync(path.join(a.root, 'new.bin'), 'y'.repeat(11));
      fs.writeFileSync(path.join(a.root, 'ok.md'), 'fine');
      commitRaw(a, 'leaked');
      const r = await small.push(a, 'next');
      expect(r.oversize).toEqual(['new.bin']);
      await h.cleanup();
    });
  });

  // Review F1: a NEW big file is excluded by pull() before push() looks, and
  // was never reported to the user.
  it('keeps reporting a new over-cap file after an earlier cycle excluded it', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    const small = new GitTransport({ deviceName: 'T', maxFileBytes: 10 });
    fs.writeFileSync(path.join(a.root, 'video [raw].bin'), 'x'.repeat(11));
    await small.pull(a);
    expect((await small.push(a, 'one')).oversize).toEqual(['video [raw].bin']);
    expect((await small.push(a, 'two')).oversize).toEqual(['video [raw].bin']);
    fs.rmSync(path.join(a.root, 'video [raw].bin'));
    expect((await small.push(a, 'three')).oversize).toEqual([]);
    await h.cleanup();
  });

  describe('first push guard', () => {
    const gitIn = (space: SyncSpace, args: string[]) => execFileSync('git', args, {
      cwd: space.root, encoding: 'utf8',
      env: { ...process.env, GIT_DIR: path.join(space.root, '.youcoded', 'sync.git'), GIT_WORK_TREE: space.root },
    });
    const commitRaw = (space: SyncSpace, msg: string) => { gitIn(space, ['add', '-A']); gitIn(space, ['commit', '-qm', msg]); };
    const largestRemoteBlob = (bare: string) => {
      const sizes = execFileSync('sh', ['-c',
        `git --git-dir="${bare}" rev-list --objects --no-object-names --all | git --git-dir="${bare}" cat-file --batch-check='%(objecttype) %(objectsize)' | awk '$1=="blob"{print $2}'`,
      ], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
      if (!sizes.length) throw new Error('remote has no blobs — probe is broken');
      return Math.max(...sizes);
    };
    const bareOf = (space: SyncSpace) => gitIn(space, ['remote', 'get-url', 'origin']).trim();

    it('an over-cap file that is the whole first commit is never pushed and throws nothing', async () => {
      const h = await makeHarness();
      const a = await h.makeDeviceSpace();
      const small = new GitTransport({ deviceName: 'T', maxFileBytes: 10 });
      fs.writeFileSync(path.join(a.root, 'big.bin'), 'x'.repeat(11));
      commitRaw(a, 'leaked before any push');
      const r = await small.push(a, 'first');
      expect(r).toMatchObject({ pushed: false, oversize: ['big.bin'] });
      expect(gitIn(a, ['ls-remote', bareOf(a)])).toBe('');
      await h.cleanup();
    });

    it('also holds on the very first push, before GitHub has any history', async () => {
      const h = await makeHarness();
      const a = await h.makeDeviceSpace();
      const small = new GitTransport({ deviceName: 'T', maxFileBytes: 10 });
      fs.writeFileSync(path.join(a.root, 'big.bin'), 'x'.repeat(11));
      fs.writeFileSync(path.join(a.root, 'ok.md'), 'fine');
      commitRaw(a, 'leaked before any push');
      const r = await small.push(a, 'first');
      expect(r.pushed).toBe(true);
      expect(r.oversize).toEqual(['big.bin']);
      expect(largestRemoteBlob(bareOf(a))).toBeLessThanOrEqual(10);
      expect(fs.existsSync(path.join(a.root, 'big.bin'))).toBe(true);
      await h.cleanup();
    });
  });

  it('a merge that cannot complete surfaces an error instead of silently reporting no update', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    const b = await h.makeDeviceSpace();
    const t = h.transport;
    // Divergent same-file edits → the conflict-resolution path runs on pull.
    fs.writeFileSync(path.join(a.root, 'plan.md'), 'base\n');
    await t.push(a, 'base');
    await t.pull(b);
    fs.writeFileSync(path.join(a.root, 'plan.md'), 'A version\n');
    await t.push(a, 'A edit');
    fs.writeFileSync(path.join(b.root, 'plan.md'), 'B version\n');
    // Force the merge-conclusion commit to fail (stands in for lock contention /
    // disk hiccups). Silent {updated:false} here left a non-converging space
    // LOOKING healthy — it must throw so the engine emits an error event.
    const origGit = (t as any).git.bind(t);
    (t as any).git = async (space: SyncSpace, args: string[]) => {
      if (args[0] === 'commit' && args.includes('--no-edit')) return { code: 1, stdout: '', stderr: 'simulated: cannot commit' };
      return origGit(space, args);
    };
    await expect(t.pull(b)).rejects.toThrow(/could not complete/i);
    // The abort left the repo un-wedged: with git healthy again, the next pull
    // converges normally (remote wins canonical + local kept as conflict copy).
    (t as any).git = origGit;
    const retry = await t.pull(b);
    expect(retry.updated).toBe(true);
    expect(retry.conflictCopies.length).toBe(1);
    expect(fs.readFileSync(path.join(b.root, 'plan.md'), 'utf8')).toBe('A version\n');
    await h.cleanup();
  });

  it('maybeGc advances the persisted counter and gc actually repacks on the Nth sync', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    // Force a gc every 2nd call so we don't need 50 iterations.
    const t = new GitTransport({ deviceName: 'T', gcInterval: 2, unsafeRepoForTests: true });
    const gitDir = path.join(a.root, '.youcoded', 'sync.git');
    const counterFile = path.join(a.root, '.youcoded', 'gc-counter');
    const packDir = path.join(gitDir, 'objects', 'pack');
    const gitEnv = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: a.root };
    const git = (...args: string[]) => execFileSync('git', args, { env: gitEnv });
    const packCount = () => { try { return fs.readdirSync(packDir).filter(f => f.endsWith('.pack')).length; } catch { return 0; } };

    // `git gc --auto`'s loose-object heuristic is unreliable on a tiny repo, so trigger it by
    // pack count (gc.autoPackLimit=1, two packs). git() and maybeGc swallow failures, so the
    // pack count is what proves gc ran.
    git('config', 'gc.autoPackLimit', '1');
    // gc.autoDetach would fork gc and the pack count races it (Linux/macOS). Set here only:
    // production wants background gc.
    git('config', 'gc.autoDetach', 'false');
    fs.writeFileSync(path.join(a.root, 'f.md'), 'v1');
    await t.push(a, 'c1');
    git('repack', '-d');                       // pack #1 (packs c1's loose objects)
    fs.writeFileSync(path.join(a.root, 'g.md'), 'v2');
    await t.push(a, 'c2');
    git('repack', '-d');                       // pack #2 (packs c2's loose objects)
    expect(packCount()).toBe(2);               // two packs now → over autoPackLimit

    await t.maybeGc(a);
    expect(fs.readFileSync(counterFile, 'utf8').trim()).toBe('1'); // 1 % 2 !== 0, no gc yet
    expect(packCount()).toBe(2);               // untouched — gc did NOT run
    await t.maybeGc(a);
    expect(fs.readFileSync(counterFile, 'utf8').trim()).toBe('2'); // 2 % 2 === 0, gc ran
    expect(packCount()).toBe(1);               // gc consolidated 2 packs → 1: real effect
    await t.maybeGc(a);
    expect(fs.readFileSync(counterFile, 'utf8').trim()).toBe('3');

    // Corrupt counter file → treated as 0, so next write is 1 (never throws).
    fs.writeFileSync(counterFile, 'not-a-number');
    await expect(t.maybeGc(a)).resolves.toBeUndefined();
    expect(fs.readFileSync(counterFile, 'utf8').trim()).toBe('1');
    await h.cleanup();
  });

  it('ignoredDirs names folders the project .gitignore and the default list skip, and no folder that still syncs', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    const mk = (rel: string) => { fs.mkdirSync(path.dirname(path.join(a.root, rel)), { recursive: true }); fs.writeFileSync(path.join(a.root, rel), 'x'); };
    fs.writeFileSync(path.join(a.root, '.gitignore'), '.venv-rocm/\ndata/cache/\nkept/\n');
    mk('.venv-rocm/lib/site.py');   // project .gitignore, a name the default list doesn't know
    mk('data/cache/1.bin');         // nested, project .gitignore
    mk('data/notes.md');            // a sibling that syncs
    mk('build/out.js');             // default list (info/exclude)
    mk('kept/tracked.md');
    // A folder ignored AFTER a file in it was synced still carries that file:
    // it must never be reported, or its edits would stop reaching the watcher.
    execFileSync('git', ['add', '-f', 'kept/tracked.md'], { cwd: a.root, env: { ...process.env, GIT_DIR: path.join(a.root, '.youcoded', 'sync.git'), GIT_WORK_TREE: a.root } });
    const dirs = await h.transport.ignoredDirs!(a);
    expect(dirs).toEqual(expect.arrayContaining(['.venv-rocm', 'data/cache', 'build']));
    expect(dirs).not.toContain('data');
    expect(dirs).not.toContain('kept');
    await h.cleanup();
  });

  it('gitDirSizeBytes returns >0 for a real repo and 0 for a missing dir', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    const t = new GitTransport({ deviceName: 'T' });
    fs.writeFileSync(path.join(a.root, 'f.md'), 'content');
    await t.push(a, 'commit');
    const size = await t.gitDirSizeBytes(a);
    expect(size).toBeGreaterThan(0);

    // A space whose .youcoded/sync.git doesn't exist reports 0.
    const empty: SyncSpace = { id: 'project:none', kind: 'project', root: path.join(a.root, 'nope') };
    fs.mkdirSync(empty.root, { recursive: true });
    expect(await t.gitDirSizeBytes(empty)).toBe(0);
    await h.cleanup();
  });

  // The async walk sums real files and never follows symlinks. A fake sync.git gives exact
  // byte counts. The entry cap is not exercised.
  it('gitDirSizeBytes sums files and skips symlinks', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gt-walk-'));
    try {
      const root = path.join(tmp, 'space');
      const gitDir = path.join(root, '.youcoded', 'sync.git');
      fs.mkdirSync(gitDir, { recursive: true });
      fs.writeFileSync(path.join(gitDir, 'a.bin'), 'x'.repeat(100));
      fs.writeFileSync(path.join(gitDir, 'b.bin'), 'x'.repeat(200));
      // A symlink to a real file must NOT be counted — skipped outright, never
      // followed (also the Windows-junction backstop's first line of defense).
      fs.symlinkSync(path.join(gitDir, 'a.bin'), path.join(gitDir, 'link-to-a.bin'));

      const t = new GitTransport({ deviceName: 'T' });
      const space: SyncSpace = { id: 'project:walk', kind: 'project', root };
      expect(await t.gitDirSizeBytes(space)).toBe(300); // 100 + 200, symlink excluded
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- A truncated loose object must not read as "nothing to push". ----

  /** Zero-byte-truncate the loose object HEAD points at — the exact artifact a
   *  power loss leaves (rename landed, content never flushed). */
  function corruptHeadObject(root: string): void {
    const gd = path.join(root, '.youcoded', 'sync.git');
    const env = { ...process.env, GIT_DIR: gd };
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { env }).toString().trim();
    const objectPath = path.join(gd, 'objects', head.slice(0, 2), head.slice(2));
    // Git writes loose objects read-only (mode 0444) — truncateSync needs
    // write permission first, or it fails EACCES before it can corrupt anything.
    fs.chmodSync(objectPath, 0o644);
    fs.truncateSync(objectPath, 0);
  }

  it('push() on a crash-corrupted repo throws coded repo-corrupt — never a silent {pushed:false}', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    fs.writeFileSync(path.join(a.root, 'one.md'), 'first');
    await h.transport.push(a, 'seed');           // HEAD + origin/main now exist
    corruptHeadObject(a.root);
    fs.writeFileSync(path.join(a.root, 'two.md'), 'second');
    await expect(h.transport.push(a, 'after crash')).rejects.toMatchObject({ syncErrorCode: 'repo-corrupt' });
    await h.cleanup();
  });

  it('pull() on a crash-corrupted repo throws coded repo-corrupt — never a silent {updated:false}', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    fs.writeFileSync(path.join(a.root, 'one.md'), 'first');
    await h.transport.push(a, 'seed');
    corruptHeadObject(a.root);
    fs.writeFileSync(path.join(a.root, 'two.md'), 'second'); // dirty → pull's snapshot commit must run
    await expect(h.transport.pull(a)).rejects.toMatchObject({ syncErrorCode: 'repo-corrupt' });
    await h.cleanup();
  });

  it('benign paths stay silent: first push against an empty remote still works end-to-end', async () => {
    // Guards the allowlist: unborn origin/main ("Invalid revision range"),
    // empty-remote fetch ("couldn't find remote ref") must NOT throw.
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    fs.writeFileSync(path.join(a.root, 'one.md'), 'first');
    const pulled = await h.transport.pull(a);          // empty remote — benign
    expect(pulled.updated).toBe(false);
    const r = await h.transport.push(a, 'first push'); // no origin/main yet — benign probe failure
    expect(r.pushed).toBe(true);
    await h.cleanup();
  });

  it('an unexplained local git failure surfaces the real stderr, not a guess', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    fs.writeFileSync(path.join(a.root, 'one.md'), 'first');
    await h.transport.push(a, 'seed');
    // A pre-commit hook gives a local git failure with stderr we author, matching no corruption
    // or benign pattern. Git runs `#!/bin/sh` hooks on every CI OS.
    const hooksDir = path.join(a.root, '.youcoded', 'sync.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookPath = path.join(hooksDir, 'pre-commit');
    fs.writeFileSync(hookPath, '#!/bin/sh\necho "simulated-disk-hiccup: pre-commit refused" >&2\nexit 1\n');
    fs.chmodSync(hookPath, 0o755);
    fs.writeFileSync(path.join(a.root, 'two.md'), 'second');
    // unsafeRepoForTests: this test PLANTS a hook, which the hardened transport deliberately ignores.
    const err = await new GitTransport({ deviceName: 'T', unsafeRepoForTests: true }).push(a, 'x').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    // NOT the coded corruption path — proves this is the generic branch.
    expect(err.syncErrorCode).toBeUndefined();
    // AND the real git/hook-emitted text reached the message, not a guess.
    expect(String(err.message)).toContain('simulated-disk-hiccup: pre-commit refused');
    await h.cleanup();
  });
});

// A killed git write leaves an orphaned `*.lock` that wedges every later write. The
// transport reaps locks past a stale age only, never a live writer's.
describe('GitTransport stale-lock recovery', () => {
  const gitDirOf = (space: SyncSpace) => path.join(space.root, '.youcoded', 'sync.git');
  // Backdate a file's mtime so the age gate treats it as stale. utimes takes seconds.
  const backdate = (file: string, ms: number) => {
    const t = (Date.now() - ms) / 1000;
    fs.utimesSync(file, t, t);
  };

  it('reaps a stale index.lock so a wedged push commits and pushes again', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    // Tiny stale threshold so the test never waits the real 5-minute default.
    const t = new GitTransport({ deviceName: 'T', lockStaleMs: 50 });
    fs.writeFileSync(path.join(a.root, 'note.md'), 'v1');
    await t.push(a, 'v1');
    // Simulate the crash: an empty, orphaned index.lock aged past the threshold.
    const lock = path.join(gitDirOf(a), 'index.lock');
    fs.writeFileSync(lock, '');
    backdate(lock, 10_000);
    fs.writeFileSync(path.join(a.root, 'note.md'), 'v2');
    const r = await t.push(a, 'v2');
    expect(r.pushed).toBe(true);
    expect(fs.existsSync(lock)).toBe(false);
    await h.cleanup();
  });

  it('reaps a stale index.lock so a wedged pull merge no longer throws', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    const t = new GitTransport({ deviceName: 'T', lockStaleMs: 50 });
    fs.writeFileSync(path.join(a.root, 'note.md'), 'v1');
    await t.push(a, 'v1');
    const lock = path.join(gitDirOf(a), 'index.lock');
    fs.writeFileSync(lock, '');
    backdate(lock, 10_000);
    // pull() snapshots local changes with a commit — that commit throws the
    // "Sync merge could not complete" error when the lock is present.
    fs.writeFileSync(path.join(a.root, 'note.md'), 'v2');
    await expect(t.pull(a)).resolves.toBeDefined();
    expect(fs.existsSync(lock)).toBe(false);
    await h.cleanup();
  });

  it('leaves a FRESH lock untouched (a live writer may still hold it)', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    // Real 5-minute threshold: a just-created lock is well under it.
    const t = new GitTransport({ deviceName: 'T', lockStaleMs: 5 * 60 * 1000 });
    fs.writeFileSync(path.join(a.root, 'note.md'), 'v1');
    await t.push(a, 'v1');
    const lock = path.join(gitDirOf(a), 'index.lock');
    fs.writeFileSync(lock, ''); // fresh — mtime is now
    fs.writeFileSync(path.join(a.root, 'note.md'), 'v2');
    const r = await t.push(a, 'v2');
    // The fresh lock must survive, and because it survived the push could not commit.
    expect(fs.existsSync(lock)).toBe(true);
    expect(r.pushed).toBe(false);
    await h.cleanup();
  });

  it('reaps a stale ref lock under refs/, not just index.lock', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    const t = new GitTransport({ deviceName: 'T', lockStaleMs: 50 });
    fs.writeFileSync(path.join(a.root, 'note.md'), 'v1');
    await t.push(a, 'v1');
    // A commit updates refs/heads/main, which needs main.lock — a stale one
    // from a crashed ref update wedges the space just like index.lock.
    const refLock = path.join(gitDirOf(a), 'refs', 'heads', 'main.lock');
    fs.mkdirSync(path.dirname(refLock), { recursive: true });
    fs.writeFileSync(refLock, '');
    backdate(refLock, 10_000);
    fs.writeFileSync(path.join(a.root, 'note.md'), 'v2');
    const r = await t.push(a, 'v2');
    expect(r.pushed).toBe(true);
    expect(fs.existsSync(refLock)).toBe(false);
    await h.cleanup();
  });
});

// ---------------------------------------------------------------------------
// App-token credentials and auth failures. The builder and classifier are pure; pull/push
// wiring is pinned by overriding the private git().
// ---------------------------------------------------------------------------

import {
  credentialedGitInvocation,
  classifyGitAuthFailure,
  GIT_CREDENTIAL_HELPER,
} from '../src/main/sync-spaces/git-transport';

const TOKEN = 'gho_supersecrettoken_should_never_leak';

describe('credentialedGitInvocation', () => {
  it('no token → untouched passthrough (system credential helpers keep working)', () => {
    const args = ['push', '-u', 'origin', 'main'];
    const env = { GIT_DIR: '/x/.youcoded/sync.git' } as NodeJS.ProcessEnv;
    const inv = credentialedGitInvocation(args, env, null);
    expect(inv.args).toBe(args);
    expect(inv.env).toBe(env);
  });

  it('HYGIENE PIN: with a token, the token rides ENV ONLY — never argv', () => {
    const inv = credentialedGitInvocation(['fetch', 'origin', 'main'], {}, TOKEN);
    // Helper list is RESET then replaced, so our token takes precedence over
    // any stale system helper.
    expect(inv.args.slice(0, 4)).toEqual([
      '-c', 'credential.helper=',
      // Scoped to github.com only (security hardening): no other host is ever offered the token.
      '-c', `credential.https://github.com.helper=${GIT_CREDENTIAL_HELPER}`,
    ]);
    expect(inv.args.join(' ')).not.toContain(TOKEN);
    expect(inv.env.YOUCODED_GIT_TOKEN).toBe(TOKEN);
    // Never hang on a TTY prompt we cannot answer.
    expect(inv.env.GIT_TERMINAL_PROMPT).toBe('0');
    // The helper reads the env var by NAME — it must appear in the helper
    // string or the credentials would silently be empty.
    expect(GIT_CREDENTIAL_HELPER).toContain('$YOUCODED_GIT_TOKEN');
  });
});

describe('classifyGitAuthFailure', () => {
  it('recognizes auth stderr shapes and picks the accurate message by token use', () => {
    for (const stderr of [
      "fatal: Authentication failed for 'https://github.com/u/r.git/'",
      'remote: Invalid credentials',
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      'fatal: unable to access …: The requested URL returned error: 403',
    ]) {
      expect(classifyGitAuthFailure(stderr, true)?.message).toContain('GitHub sign-in expired');
      expect(classifyGitAuthFailure(stderr, false)?.message).toContain('Not connected to GitHub');
      expect(classifyGitAuthFailure(stderr, true)?.code).toBe('github-auth');
    }
  });

  it('returns null for every non-auth failure (offline stays silent by contract)', () => {
    for (const stderr of [
      'fatal: unable to access …: Could not resolve host: github.com',
      'fatal: the remote end hung up unexpectedly',
      '',
    ]) {
      expect(classifyGitAuthFailure(stderr, true)).toBeNull();
    }
  });
});

describe('GitTransport auth-failure surfacing', () => {
  const space: SyncSpace = { id: 'personal', kind: 'personal', root: '/nowhere' };
  const AUTH_STDERR = "fatal: Authentication failed for 'https://github.com/u/r.git/'";

  /** Transport whose git() is scripted per leading arg — no real git runs. */
  function scripted(responses: Record<string, { code: number; stdout?: string; stderr?: string }>) {
    const t = new GitTransport({ deviceName: 'test', getAuthToken: async () => TOKEN });
    (t as any).git = vi.fn(async (_s: SyncSpace, args: string[]) => {
      const r = responses[args[0]] ?? { code: 0 };
      return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '', tokenUsed: true };
    });
    (t as any).reapStaleLocks = () => {};
    // Fetches run through their own quiet-aware runner; script them like git.
    (t as any).fetchOrigin = (sp: SyncSpace) => (t as any).git(sp, ['fetch', 'origin', 'main']);
    return t;
  }

  // A repo too damaged to open must not read as "no remote", or repair never runs offline.
  it('hasRemote(): a corrupt repo THROWS coded repo-corrupt instead of reading as "no remote"', async () => {
    const t = scripted({
      remote: { code: 128, stderr: 'fatal: not a git repository: /nowhere/.youcoded/sync.git' },
    });
    await expect(t.hasRemote(space)).rejects.toMatchObject({ syncErrorCode: 'repo-corrupt' });
  });

  it('hasRemote(): a healthy repo with no origin still answers false, quietly', async () => {
    const t = scripted({
      remote: { code: 2, stderr: "error: No such remote 'origin'" },
    });
    await expect(t.hasRemote(space)).resolves.toBe(false);
  });

  it('pull(): an auth-refused fetch THROWS the coded plain-language error (never mistaken for offline)', async () => {
    const t = scripted({
      remote: { code: 0, stdout: 'https://github.com/u/r.git' }, // hasRemote → true
      diff: { code: 0, stdout: '' },                             // nothing staged
      fetch: { code: 1, stderr: AUTH_STDERR },
    });
    const err = await t.pull(space).catch((e) => e);
    expect(String(err.message)).toContain('GitHub sign-in expired');
    expect(err.syncErrorCode).toBe('github-auth');
    expect(String(err.message)).not.toContain(TOKEN);
  });

  it('pull(): a NON-auth fetch failure keeps the silent offline contract', async () => {
    const t = scripted({
      remote: { code: 0, stdout: 'https://github.com/u/r.git' },
      diff: { code: 0, stdout: '' },
      fetch: { code: 1, stderr: 'fatal: Could not resolve host: github.com' },
    });
    // `contacted: false` is what stops an offline cycle from stamping
    // "Last synced just now" (engine → service.broadcast).
    await expect(t.pull(space)).resolves.toEqual({ updated: false, conflictCopies: [], contacted: false });
  });

  it('push(): an auth-refused push (after the recovery retry) THROWS the coded error', async () => {
    const t = scripted({
      remote: { code: 0, stdout: 'https://github.com/u/r.git' },
      add: { code: 0 },
      diff: { code: 0, stdout: '' },
      'rev-list': { code: 0, stdout: '1' },
      // fetch succeeds (token can read but not write — e.g. lost repo access),
      // so pull() completes and only the push retry hits the refusal.
      fetch: { code: 1, stderr: 'fatal: Could not resolve host: github.com' },
      push: { code: 1, stderr: AUTH_STDERR },
    });
    const err = await t.push(space, 'msg').catch((e) => e);
    expect(String(err.message)).toContain('GitHub sign-in expired');
    expect(err.syncErrorCode).toBe('github-auth');
    expect(String(err.message)).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// Benign-allowlist intent: LOCK_CONTENDED and NOTHING_TO_PUSH_YET are deliberate, and
// narrowing them must fail here. Scripted git(), no subprocess.
// ---------------------------------------------------------------------------
describe('GitTransport benign-allowlist intent', () => {
  const space: SyncSpace = { id: 'personal', kind: 'personal', root: '/nowhere' };
  const LOCK_STDERR = "Unable to create '/nowhere/.youcoded/sync.git/index.lock': File exists.";

  /** Transport whose git() is scripted per leading arg — no real git runs. */
  function scripted(responses: Record<string, { code: number; stdout?: string; stderr?: string }>) {
    const t = new GitTransport({ deviceName: 'test' });
    (t as any).git = vi.fn(async (_s: SyncSpace, args: string[]) => {
      const r = responses[args[0]] ?? { code: 0 };
      return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '', tokenUsed: false };
    });
    (t as any).reapStaleLocks = () => {};
    // Fetches run through their own quiet-aware runner; script them like git.
    (t as any).fetchOrigin = (sp: SyncSpace) => (t as any).git(sp, ['fetch', 'origin', 'main']);
    return t;
  }

  it('LOCK_CONTENDED: a still-held lock on `add` during push stays silent (transient, self-resolving)', async () => {
    const t = scripted({
      add: { code: 128, stderr: LOCK_STDERR },
      remote: { code: 0, stdout: 'https://example.com/r.git' },
      diff: { code: 0, stdout: '' },
      'rev-list': { code: 0, stdout: '0' },
    });
    await expect(t.push(space, 'msg')).resolves.toMatchObject({ pushed: false });
  });

  it('LOCK_CONTENDED now also covers `commit` (the same transient lock must not decide silent-vs-throw by which op loses the race)', async () => {
    const t = scripted({
      add: { code: 0 },
      diff: { code: 0, stdout: 'file.md' }, // something staged, so push() attempts a commit
      commit: { code: 128, stderr: LOCK_STDERR },
    });
    // A lock at commit is as benign as at add. Pin the exact shape: unscripted calls default
    // to success, so `toBeDefined()` would pass without the early return. contacted:false
    // because origin was never reached.
    await expect(t.push(space, 'msg')).resolves.toEqual({ pushed: false, contacted: false, oversize: [] });
  });

  it('LOCK_CONTENDED now also covers `checkout` (pull() adopting a fresh remote while a lock is still live) — but the checkout still did not happen, so it must not report updated:true', async () => {
    const t = scripted({
      add: { code: 0 },
      diff: { code: 0, stdout: '' },
      remote: { code: 0, stdout: 'https://example.com/r.git' },
      fetch: { code: 0 },
      'rev-parse': { code: 1 }, // no local `main` yet → pull() takes the adopt-remote/checkout branch
      checkout: { code: 128, stderr: LOCK_STDERR },
    });
    // Must resolve (not throw — the lock is transient), but the checkout never
    // ran, so `updated: true` here would be a success-shaped result for a
    // verifiably failed op.
    await expect(t.pull(space)).resolves.toMatchObject({ updated: false, conflictCopies: [] });
  });

  it('LOCK_CONTENDED on `add` in pull() resolves benignly and never falls through to merge (`add` is the FIRST lock-taking op, so losing the race there leaves the tree state unknown — proceeding to merge would risk running on a dirty tree)', async () => {
    const t = scripted({
      add: { code: 128, stderr: LOCK_STDERR },
      // Unscripted calls default to success, so without the early return after `add` this would
      // report a pull that never merged; hence the exact shape and the merge-not-called check.
    });
    // Lost the lock race BEFORE the fetch: origin was never reached, so this
    // cycle must not stamp "Last synced" either.
    await expect(t.pull(space)).resolves.toEqual({ updated: false, conflictCopies: [], contacted: false });
    const calledMerge = (t as any).git.mock.calls.some((c: any[]) => c[1][0] === 'merge');
    expect(calledMerge).toBe(false);
  });

  it('NOTHING_TO_PUSH_YET: a fresh space with zero local commits ever stays silent, not a throw', async () => {
    const t = scripted({
      add: { code: 0 },
      diff: { code: 0, stdout: '' },
      remote: { code: 0, stdout: 'https://example.com/r.git' },
      fetch: { code: 0 },
      'rev-list': { code: 1, stderr: 'fatal: Invalid revision range' }, // origin/main doesn't exist yet
      push: { code: 1, stderr: 'error: src refspec main does not match any known revisions' },
    });
    // Exact shape, not `pushed: false` alone, which passes with a leaked `commit`.
    // contacted:true: the recovery pull's fetch did reach origin.
    await expect(t.push(space, 'msg')).resolves.toEqual({
      pushed: false, contacted: true, commit: undefined, oversize: [], updated: false, conflictCopies: [],
    });
  });

  it('corruption evidence wins over a co-occurring lock line: a stderr carrying BOTH lock contention AND corruption evidence throws repo-corrupt, never gets swallowed as benign', async () => {
    // A fresh index.lock beside a truncated object in one stderr: corruption must win over the
    // benign allowlist.
    const t = scripted({
      add: {
        code: 128,
        stderr: `${LOCK_STDERR}\nerror: object file .youcoded/sync.git/objects/ab/cdef is empty`,
      },
    });
    const err = await t.push(space, 'msg').catch((e) => e);
    expect(err.syncErrorCode).toBe('repo-corrupt');
  });
});

// Real git accepts the credential -c flags and env (incl. Git for Windows' sh running the
// `!` helper), and no token lands in any config.
describe('GitTransport credentialed against real git', () => {
  it('full sync cycle succeeds with a token provider; token never reaches any git config', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gtc-'));
    try {
      const bare = path.join(tmp, 'remote.git');
      fs.mkdirSync(bare);
      execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
      const t = new GitTransport({ deviceName: 'TestDevice', getAuthToken: async () => TOKEN });
      const root = path.join(tmp, 'device');
      fs.mkdirSync(root);
      const space: SyncSpace = { id: 'project:cred', kind: 'project', root };
      await t.init(space);
      await t.setRemote(space, bare);
      fs.writeFileSync(path.join(root, 'note.md'), 'hello');
      const push = await t.push(space, 'first');
      expect(push.pushed).toBe(true);
      await expect(t.pull(space)).resolves.toEqual({ updated: false, conflictCopies: [], contacted: true });
      // HYGIENE: the token must not appear in the hidden repo's config (the
      // helper is per-invocation argv config, and even that carries only the
      // env var NAME).
      const config = fs.readFileSync(path.join(root, '.youcoded', 'sync.git', 'config'), 'utf8');
      expect(config).not.toContain(TOKEN);
      expect(config).not.toContain('credential');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

// Secrets are never uploaded, and a pull never silently replaces a local file.
describe('GitTransport never-sync files and unmanaged local files', () => {
  const rawGit = (s: SyncSpace, args: string[]) => execFileSync('git', args, {
    cwd: s.root, encoding: 'utf8',
    env: { ...process.env, GIT_DIR: path.join(s.root, '.youcoded', 'sync.git'), GIT_WORK_TREE: s.root },
  });
  const remoteTree = (s: SyncSpace) => rawGit(s, ['ls-tree', '-r', '--name-only', 'origin/main']).split('\n').filter(Boolean);
  const remoteShow = (s: SyncSpace, rel: string) => rawGit(s, ['show', `origin/main:${rel}`]);
  // Models an OLDER app version (or a hand-made commit) publishing a secret.
  const forcePublish = (s: SyncSpace, rel: string, bytes: string) => {
    fs.writeFileSync(path.join(s.root, rel), bytes);
    rawGit(s, ['add', '-f', '--', rel]);
    rawGit(s, ['commit', '-q', '-m', 'old-version publish']);
    rawGit(s, ['push', '-q', 'origin', 'main']);
  };
  const read = (s: SyncSpace, rel: string) => fs.readFileSync(path.join(s.root, rel), 'utf8');

  it("a project's .gitignore cannot re-include a secret (!.env) into the upload", async () => {
    const h = await makeHarness();
    try {
      const a = await h.makeDeviceSpace();
      fs.writeFileSync(path.join(a.root, '.gitignore'), '!.env\n!*.pem\n');
      fs.writeFileSync(path.join(a.root, '.env'), 'FAKE=1\n');
      fs.writeFileSync(path.join(a.root, 'deploy.pem'), 'FAKE PEM\n');
      // A conflict copy of a secret is still that secret.
      fs.writeFileSync(path.join(a.root, '.env (from Laptop, 2026-09-01)'), 'FAKE=2\n');
      fs.writeFileSync(path.join(a.root, 'notes.md'), 'hello');
      expect((await h.transport.push(a, 'x')).pushed).toBe(true);
      expect(remoteTree(a).sort()).toEqual(['.gitignore', 'notes.md']);
      // Held back, never deleted: the local files are untouched.
      expect(read(a, '.env')).toBe('FAKE=1\n');
      expect(read(a, 'deploy.pem')).toBe('FAKE PEM\n');
    } finally { await h.cleanup(); }
  });

  it('a secret published before this fix: new edits stay local, and it is NOT deleted for other devices', async () => {
    const h = await makeHarness();
    try {
      const a = await h.makeDeviceSpace();
      fs.writeFileSync(path.join(a.root, 'notes.md'), 'hello');
      await h.transport.push(a, 'seed');
      forcePublish(a, '.env', 'OLD=1\n');
      fs.writeFileSync(path.join(a.root, '.env'), 'ROTATED=2\n');
      fs.writeFileSync(path.join(a.root, 'notes.md'), 'hello again');
      await h.transport.push(a, 'edit');
      expect(remoteShow(a, '.env')).toBe('OLD=1\n');
      expect(remoteShow(a, 'notes.md')).toBe('hello again');
      expect(read(a, '.env')).toBe('ROTATED=2\n');
      // Deleting it locally does not propagate a deletion either.
      fs.rmSync(path.join(a.root, '.env'));
      await h.transport.push(a, 'rm');
      expect(remoteTree(a)).toContain('.env');
    } finally { await h.cleanup(); }
  });

  it("first sync on a fresh device keeps the device's own ignored secret", async () => {
    const h = await makeHarness();
    try {
      const a = await h.makeDeviceSpace();
      fs.writeFileSync(path.join(a.root, 'notes.md'), 'hello');
      await h.transport.push(a, 'seed');
      forcePublish(a, '.env', 'REMOTE=1\n');
      const b = await h.makeDeviceSpace();
      fs.writeFileSync(path.join(b.root, '.env'), 'LOCAL=1\n');
      const r = await h.transport.pull(b);
      expect(r.updated).toBe(true);
      expect(read(b, 'notes.md')).toBe('hello');
      expect(read(b, '.env')).toBe('LOCAL=1\n');
      // And it never uploads, or rides a conflict copy out.
      await h.transport.push(b, 'after');
      expect(remoteShow(b, '.env')).toBe('REMOTE=1\n');
      expect(remoteTree(b).some((n) => n.includes('(from '))).toBe(false);
    } finally { await h.cleanup(); }
  });

  it('first sync keeps an ignored non-secret local file as a "(from …)" copy', async () => {
    const h = await makeHarness();
    try {
      const a = await h.makeDeviceSpace();
      fs.mkdirSync(path.join(a.root, 'build'));
      forcePublish(a, 'build/out.txt', 'remote build');
      const b = await h.makeDeviceSpace();
      fs.mkdirSync(path.join(b.root, 'build'));
      fs.writeFileSync(path.join(b.root, 'build', 'out.txt'), 'local build');
      const r = await h.transport.pull(b);
      expect(read(b, 'build/out.txt')).toBe('remote build'); // remote wins the name
      expect(r.conflictCopies).toHaveLength(1);
      expect(read(b, r.conflictCopies[0])).toBe('local build');
    } finally { await h.cleanup(); }
  });

  it("a merge keeps a file this device's .gitignore hides but the remote tracks", async () => {
    const h = await makeHarness();
    try {
      const a = await h.makeDeviceSpace();
      fs.writeFileSync(path.join(a.root, 'data.log'), 'remote log');
      await h.transport.push(a, 'a');
      const b = await h.makeDeviceSpace();
      fs.writeFileSync(path.join(b.root, '.gitignore'), '*.log\n');
      fs.writeFileSync(path.join(b.root, 'data.log'), 'local log');
      const r = await h.transport.pull(b);
      expect(r.updated).toBe(true);
      expect(read(b, 'data.log')).toBe('remote log');
      expect(r.conflictCopies).toHaveLength(1);
      expect(read(b, r.conflictCopies[0])).toBe('local log');
    } finally { await h.cleanup(); }
  });

  it('a secret in a real two-sided conflict never becomes an uploaded "(from …)" copy', async () => {
    const h = await makeHarness();
    try {
      const a = await h.makeDeviceSpace();
      fs.writeFileSync(path.join(a.root, 'notes.md'), 'hello');
      await h.transport.push(a, 'seed');
      forcePublish(a, '.env', 'BASE=1\n');
      const b = await h.makeDeviceSpace();
      await h.transport.pull(b);
      forcePublish(a, '.env', 'REMOTE=1\n');
      // An older version on B committed its own value (never pushed).
      fs.writeFileSync(path.join(b.root, '.env'), 'B_ONLY=1\n');
      rawGit(b, ['add', '-f', '--', '.env']);
      rawGit(b, ['commit', '-q', '-m', 'old-version local commit']);
      const r = await h.transport.pull(b);
      expect(r.conflictCopies).toEqual([]);
      expect(read(b, '.env')).toBe('B_ONLY=1\n'); // this device keeps its bytes
      await h.transport.push(b, 'after');
      expect(remoteTree(b).some((n) => n.startsWith('.env ('))).toBe(false);
      expect(remoteShow(b, '.env')).toBe('REMOTE=1\n');
    } finally { await h.cleanup(); }
  });

  it('a held-back secret edit does not wedge sync when an older device changes it', async () => {
    const h = await makeHarness();
    try {
      const a = await h.makeDeviceSpace();
      fs.writeFileSync(path.join(a.root, 'notes.md'), 'hello');
      await h.transport.push(a, 'seed');
      forcePublish(a, '.env', 'V1=1\n');
      const b = await h.makeDeviceSpace();
      await h.transport.pull(b);
      fs.writeFileSync(path.join(b.root, '.env'), 'B_LOCAL=1\n');
      await h.transport.push(b, 'b');
      await h.transport.pull(a);
      forcePublish(a, '.env', 'V2=1\n');
      fs.writeFileSync(path.join(a.root, 'notes.md'), 'from a');
      await h.transport.push(a, 'a2');
      const r = await h.transport.pull(b);
      expect(r.updated).toBe(true);
      expect(read(b, 'notes.md')).toBe('from a');
      expect(read(b, '.env')).toBe('B_LOCAL=1\n');
      await h.transport.push(b, 'b2');
      expect(remoteShow(b, '.env')).toBe('V2=1\n');
    } finally { await h.cleanup(); }
  });
});

// A failed git read inside conflict resolution must stop the merge and leave
// every file as it was — never read as "that side has no version".
describe('GitTransport conflict resolution never guesses on a failed read', () => {
  async function conflicted() {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    fs.writeFileSync(path.join(a.root, 'notes.md'), 'base');
    await h.transport.push(a, 'base');
    const b = await h.makeDeviceSpace();
    await h.transport.pull(b);
    fs.writeFileSync(path.join(a.root, 'notes.md'), 'from a');
    await h.transport.push(a, 'a');
    fs.writeFileSync(path.join(b.root, 'notes.md'), 'from b');
    return { h, a, b };
  }
  const proto = GitTransport.prototype as any;

  it("a failed read of this device's version aborts, then the retry keeps it as a copy", async () => {
    const { h, b } = await conflicted();
    try {
      const spy = vi.spyOn(proto, 'showStage').mockRejectedValueOnce(new Error('injected: git show timed out'));
      await expect(h.transport.pull(b)).rejects.toThrow();
      spy.mockRestore();
      expect(fs.readFileSync(path.join(b.root, 'notes.md'), 'utf8')).toBe('from b');
      const r = await h.transport.pull(b);
      expect(fs.readFileSync(path.join(b.root, 'notes.md'), 'utf8')).toBe('from a');
      expect(r.conflictCopies).toHaveLength(1);
      expect(fs.readFileSync(path.join(b.root, r.conflictCopies[0]), 'utf8')).toBe('from b');
    } finally { vi.restoreAllMocks(); await h.cleanup(); }
  });

  it('a failed stage listing never becomes a pushed deletion', async () => {
    const { h, a, b } = await conflicted();
    try {
      const git = proto.git;
      vi.spyOn(proto, 'git').mockImplementation(function (this: unknown, ...call: unknown[]) {
        const [space, args] = call as [SyncSpace, string[]];
        const stageRead = (args[0] === 'ls-files' && args.includes('-u')) || (args[0] === 'cat-file' && String(args[2]).startsWith(':3:'));
        if (stageRead) return Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: injected read failure', tokenUsed: false });
        return git.call(this, space, args);
      });
      await expect(h.transport.pull(b)).rejects.toThrow();
      vi.restoreAllMocks();
      expect(fs.readFileSync(path.join(b.root, 'notes.md'), 'utf8')).toBe('from b');
      await h.transport.pull(b);
      await h.transport.push(b, 'b');
      await h.transport.pull(a);
      expect(fs.readFileSync(path.join(a.root, 'notes.md'), 'utf8')).toBe('from a');
    } finally { vi.restoreAllMocks(); await h.cleanup(); }
  });
});

describe('GitTransport downloads', () => {
  // A remote whose upload-pack says nothing for 30s: stands in for a download
  // that has stalled. A short idle limit must stop it long before that.
  const STALL = ['config', 'remote.origin.uploadpack', 'sleep 30;'];
  const gitIn = (s: SyncSpace, args: string[]) =>
    execFileSync('git', args, { env: { ...process.env, GIT_DIR: path.join(s.root, '.youcoded', 'sync.git') } });

  it('a fetch that goes quiet is stopped by the idle limit and reads as offline', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    gitIn(a, STALL);
    const t = new GitTransport({ deviceName: 'T', fetchIdleMs: 300, unsafeRepoForTests: true });
    const r = await (t as any).fetchOrigin(a);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/fetch stopped: no data/);
    await expect(t.pull(a)).resolves.toEqual({ updated: false, conflictCopies: [], contacted: false });
    await h.cleanup();
  });

  it('pull removes partial downloads a dead fetch left behind, but not a fresh one', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    const pack = path.join(a.root, '.youcoded', 'sync.git', 'objects', 'pack');
    fs.mkdirSync(pack, { recursive: true });
    const old = path.join(pack, 'tmp_pack_dead');
    const fresh = path.join(pack, 'tmp_pack_live');
    fs.writeFileSync(old, 'x');
    fs.writeFileSync(fresh, 'x');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(old, twoHoursAgo, twoHoursAgo);
    await h.transport.pull(a);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    await h.cleanup();
  });

  it('a push refused because the download behind it never finished stays quiet, then lands once it can', async () => {
    const h = await makeHarness();
    const a = await h.makeDeviceSpace();
    const b = await h.makeDeviceSpace();
    fs.writeFileSync(path.join(a.root, 'a.md'), 'from a');
    await h.transport.push(a, 'seed');
    await h.transport.pull(b);
    fs.writeFileSync(path.join(b.root, 'b.md'), 'from b');
    await h.transport.push(b, 'b moves on');                 // remote is now ahead of a
    fs.writeFileSync(path.join(a.root, 'a2.md'), 'more from a');
    gitIn(a, STALL);
    const t = new GitTransport({ deviceName: 'T', fetchIdleMs: 300, unsafeRepoForTests: true });
    await expect(t.push(a, 'while stalled')).resolves.toMatchObject({ pushed: false, contacted: false });
    gitIn(a, ['config', '--unset', 'remote.origin.uploadpack']);
    // WHY use the normal transport after removing the fault: a healthy Windows fetch
    // can exceed the injected 300ms stall budget under CI load. Recovery is not a speed test.
    await expect(h.transport.push(a, 'recovered')).resolves.toMatchObject({ pushed: true });
    await h.cleanup();
  });
});

// THE GITHUB BACKUP AFTER THE SWITCH TO THE MESH (DECISIONS section 8): the device only PUSHES its own branch `mesh-backup/<id>`. It never pulls, never merges, never writes `main`
// (devices that have not updated yet still sync two-way on `main`), and a refused push is loud. Real git; a local bare repository stands in for GitHub; a temp folder for everything.
describe('GitTransport push-only backup', () => {
  const BRANCH = `mesh-backup/${'a1'.repeat(16)}`;
  const chat = (n: string) => `{"type":"user","message":"${n}"}\n`;
  async function world() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gt-backup-'));
    const bare = path.join(tmp, 'remote.git');
    execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
    const mk = async (name: string, t: GitTransport): Promise<SyncSpace> => {
      const root = path.join(tmp, name); fs.mkdirSync(root, { recursive: true });
      const space: SyncSpace = { id: 'project:backup', kind: 'project', root };
      await t.init(space); await t.setRemote(space, bare); return space;
    };
    const put = (space: SyncSpace, rel: string, body: string) => { fs.mkdirSync(path.dirname(path.join(space.root, rel)), { recursive: true }); fs.writeFileSync(path.join(space.root, rel), body); };
    const remoteRef = (ref: string): string => { try { return execFileSync('git', ['--git-dir', bare, 'rev-parse', '--verify', '--quiet', ref], { encoding: 'utf8' }).trim(); } catch { return ''; } };
    const remoteFile = (ref: string, rel: string): string => { try { return execFileSync('git', ['--git-dir', bare, 'show', `${ref}:${rel}`], { encoding: 'utf8' }); } catch { return ''; } };
    return { tmp, bare, mk, put, remoteRef, remoteFile, done: () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) };
  }

  // WHY (switch-over: old and new never share files): the Mesh keeps a project's history in `.youcoded/sync.git`. A backup that committed there would move the Mesh's own `main`. It keeps to `backup.git`.
  it('a backup keeps to its own repository and never touches the one the Mesh keeps in sync.git', async () => {
    const w = await world();
    try {
      const a = new GitTransport({ deviceName: 'A', gitDirName: 'backup.git' });
      const A = await w.mk('a', a);
      // the Mesh's repository, standing in with one commit on main
      const sg = path.join(A.root, '.youcoded', 'sync.git'); fs.mkdirSync(path.dirname(sg), { recursive: true });
      execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', sg]);
      const tree = execFileSync('git', ['--git-dir', sg, 'hash-object', '-t', 'tree', '-w', '--stdin'], { input: '', encoding: 'utf8' }).trim();
      const mc = execFileSync('git', ['--git-dir', sg, '-c', 'user.name=M', '-c', 'user.email=m@m', 'commit-tree', tree, '-m', 'mesh'], { encoding: 'utf8' }).trim();
      execFileSync('git', ['--git-dir', sg, 'update-ref', 'refs/heads/main', mc]);
      const snapshot = (): string => execFileSync('git', ['--git-dir', sg, 'for-each-ref', '--format=%(refname) %(objectname)'], { encoding: 'utf8' }) + fs.readFileSync(path.join(sg, 'config'), 'utf8');
      const before = snapshot();
      w.put(A, 'notes/a.txt', 'one');
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      w.put(A, 'notes/a.txt', 'two');
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      expect(snapshot()).toBe(before);                                    // the Mesh's repository: same refs, same settings
      expect(fs.existsSync(path.join(A.root, '.youcoded', 'backup.git', 'HEAD'))).toBe(true);
      expect(w.remoteFile(BRANCH, 'notes/a.txt')).toBe('two');            // and the backup still reached the remote
    } finally { w.done(); }
  });

  it('uploads to its own branch, never pulls, and leaves main exactly as another device left it', async () => {
    const w = await world();
    try {
      const a = new GitTransport({ deviceName: 'A' }); const s = new GitTransport({ deviceName: 'Straggler' });
      const A = await w.mk('a', a); const S = await w.mk('s', s);
      w.put(A, 'Conversations/claude/transcripts/p/old.jsonl', chat('old'));
      expect((await a.push(A, 'two-way')).pushed).toBe(true);           // the last two-way sync before the update
      await s.pull(S);
      const pull = vi.spyOn(a, 'pull');
      // an old-version device keeps syncing two-way on main
      w.put(S, 'Conversations/claude/transcripts/p/straggler.jsonl', chat('straggler'));
      expect((await s.push(S, 'two-way')).pushed).toBe(true);
      const mainBefore = w.remoteRef('refs/heads/main');
      // the updated device writes a new chat and backs it up
      w.put(A, 'Conversations/claude/transcripts/p/new.jsonl', chat('new'));
      const r = await a.push(A, 'backup', { pushOnly: { branch: BRANCH } });
      expect(r.pushed).toBe(true);
      expect(w.remoteFile(BRANCH, 'Conversations/claude/transcripts/p/new.jsonl')).toBe(chat('new'));
      expect(w.remoteFile(BRANCH, 'Conversations/claude/transcripts/p/old.jsonl')).toBe(chat('old'));
      expect(w.remoteRef('refs/heads/main')).toBe(mainBefore);          // main untouched
      expect(w.remoteFile('main', 'Conversations/claude/transcripts/p/straggler.jsonl')).toBe(chat('straggler'));
      expect(pull).not.toHaveBeenCalled();                                // never pulled
      expect(fs.existsSync(path.join(A.root, 'Conversations/claude/transcripts/p/straggler.jsonl'))).toBe(false);   // and nothing was merged in
      // a second upload only adds to the branch (a fast-forward, not a rewrite)
      const tip = w.remoteRef(`refs/heads/${BRANCH}`);
      w.put(A, 'Conversations/claude/transcripts/p/new2.jsonl', chat('new2'));
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      expect(execFileSync('git', ['--git-dir', w.bare, 'merge-base', '--is-ancestor', tip, `refs/heads/${BRANCH}`]).toString()).toBe('');
      expect(w.remoteRef('refs/heads/main')).toBe(mainBefore);
    } finally { w.done(); }
  });

  it('a refused push is loud and coded, never merged around or forced', async () => {
    const w = await world();
    try {
      const a = new GitTransport({ deviceName: 'A' });
      const A = await w.mk('a', a);
      w.put(A, 'Conversations/claude/transcripts/p/one.jsonl', chat('one'));
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      // someone else writes the same branch (a second copy of this device's repository): GitHub will refuse a plain push
      const other = path.join(w.tmp, 'other'); execFileSync('git', ['clone', '-q', w.bare, other]);
      execFileSync('git', ['-C', other, 'checkout', '-q', '-b', 'x', `origin/${BRANCH}`]);
      fs.writeFileSync(path.join(other, 'intruder.txt'), 'x');
      execFileSync('git', ['-C', other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A']);
      execFileSync('git', ['-C', other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'other']);
      execFileSync('git', ['-C', other, 'push', '-q', 'origin', `x:refs/heads/${BRANCH}`]);
      const theirs = w.remoteRef(`refs/heads/${BRANCH}`);
      const mainBefore = w.remoteRef('refs/heads/main');
      const pull = vi.spyOn(a, 'pull');
      w.put(A, 'Conversations/claude/transcripts/p/two.jsonl', chat('two'));
      await expect(a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).rejects.toMatchObject({ syncErrorCode: 'backup-push-rejected' });
      expect(w.remoteRef(`refs/heads/${BRANCH}`)).toBe(theirs);          // not forced over
      expect(w.remoteRef('refs/heads/main')).toBe(mainBefore);
      expect(pull).not.toHaveBeenCalled();                                // and no recovery merge
      expect(fs.existsSync(path.join(A.root, 'intruder.txt'))).toBe(false);
    } finally { w.done(); }
  });

  it('a repository that is not confirmed private receives nothing, and only a well-formed backup branch is accepted', async () => {
    const w = await world();
    try {
      const a = new GitTransport({ deviceName: 'A' });
      const A = await w.mk('a', a);
      w.put(A, 'Conversations/claude/transcripts/p/one.jsonl', chat('one'));
      const calls: string[] = [];
      const verifyBeforePush = async (sp: SyncSpace) => { calls.push(sp.id); throw new Error('public'); };
      await expect(a.push(A, 'backup', { pushOnly: { branch: BRANCH, verifyBeforePush } })).rejects.toThrow('public');
      expect(calls).toEqual(['project:backup']);
      expect(w.remoteRef(`refs/heads/${BRANCH}`)).toBe('');
      expect(w.remoteRef('refs/heads/main')).toBe('');
      // asked again on EVERY push
      await expect(a.push(A, 'backup', { pushOnly: { branch: BRANCH, verifyBeforePush } })).rejects.toThrow('public');
      expect(calls.length).toBe(2);
      for (const bad of ['main', 'mesh-backup/short', `mesh-backup/${'A1'.repeat(16)}`, '../main']) {
        await expect(a.push(A, 'backup', { pushOnly: { branch: bad } })).rejects.toThrow(/not a backup branch/);
      }
      expect(w.remoteRef('refs/heads/main')).toBe('');
    } finally { w.done(); }
  });

  it('after a repair rebuilt the local history, its own backup branch is healed once (lease-protected, logged); main is never touched', async () => {
    const w = await world();
    try {
      const logs: string[] = [];
      const a = new GitTransport({ deviceName: 'A', log: (m) => logs.push(m) });
      const A = await w.mk('a', a);
      w.put(A, 'Conversations/claude/transcripts/p/one.jsonl', chat('one'));
      expect((await a.push(A, 'two-way')).pushed).toBe(true);
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      const mainBefore = w.remoteRef('refs/heads/main');
      // what a tier-2 repair does: the hidden repository is thrown away and started again, so its history no longer descends from what GitHub holds
      fs.rmSync((a as any).gitDir(A), { recursive: true, force: true });
      await a.init(A); await a.setRemote(A, w.bare);
      w.put(A, 'Conversations/claude/transcripts/p/two.jsonl', chat('two'));
      const r = await a.push(A, 'backup', { pushOnly: { branch: BRANCH } });
      expect(r.pushed).toBe(true);
      expect(w.remoteFile(BRANCH, 'Conversations/claude/transcripts/p/two.jsonl')).toBe(chat('two'));
      expect(w.remoteRef('refs/heads/main')).toBe(mainBefore);
      expect(logs.some((l) => l.includes('backup heal'))).toBe(true);
      // and it keeps working as a plain push afterwards
      w.put(A, 'Conversations/claude/transcripts/p/three.jsonl', chat('three'));
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
    } finally { w.done(); }
  });

  it('an idle device whose branch already equals its tip reports contact (so its last-upload time moves on); a different branch is not mistaken for current', async () => {
    const w = await world();
    try {
      const a = new GitTransport({ deviceName: 'A' });
      const A = await w.mk('a', a);
      w.put(A, 'Conversations/claude/transcripts/p/one.jsonl', chat('one'));
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      expect(await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).toMatchObject({ pushed: false, contacted: true });
      // GitHub's copy of the branch goes missing: nothing new locally, but the backup is NOT current, so it is sent again
      execFileSync('git', ['--git-dir', w.bare, 'update-ref', '-d', `refs/heads/${BRANCH}`]);
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      expect(w.remoteRef(`refs/heads/${BRANCH}`)).not.toBe('');
    } finally { w.done(); }
  });
});
