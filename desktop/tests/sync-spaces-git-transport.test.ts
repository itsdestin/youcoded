// desktop/tests/sync-spaces-git-transport.test.ts
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { GitTransport } from '../src/main/sync-spaces/git-transport';
import type { SyncSpace } from '../src/main/sync-spaces/types';
import { describeTransportContract, TransportHarness } from './sync-transport-contract';

// INTEGRATION test, not a unit test: every case spawns real `git` subprocesses,
// so its wall-clock scales with machine load — and vitest's parallel pool
// guarantees load. The 5s default (and even 30s) is a fixed-budget bet that
// loses on a busy machine, which made this file time out nondeterministically
// and block release builds (`npm test` gates the Build step). A generous ceiling
// only bounds the FAILURE case; passing tests return as soon as they finish.
// Applies to the describeTransportContract() cases below too — verified.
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
    // Windows holds handles briefly after the git subprocesses exit, so a bare
    // rmSync here threw `EPERM: operation not permitted` under parallel load.
    // Node retries EPERM/EBUSY/ENOTEMPTY natively with linear backoff — same
    // pattern sync-spaces-project-discovery.test.ts already uses.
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

  // 2026-09-16 incident: a second app copy syncing the same folder raced the
  // unstage step, so 50–107 MB transcripts got COMMITTED locally. Every push
  // then carried a blob GitHub refuses (>100 MiB) and the device stopped
  // uploading for 9 days. Whatever let a file in, push must never send it.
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

    // Review 2026-09-16 F2/F11: when the over-cap file is the ONLY unpublished
    // change there is nothing to send — not a "Sync failed (git commit)".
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

    // The production command is `git gc --auto`, which decides to run via a
    // heuristic. `--auto`'s LOOSE-object sampler is unreliable on a tiny repo
    // (it samples a single fanout bucket), so instead drive the deterministic
    // TOO-MANY-PACKS trigger: set gc.autoPackLimit=1 and manufacture 2 packs,
    // so `git gc --auto` MUST run and consolidate them back to 1. That proves
    // the gc had a real EFFECT rather than the command silently no-op'ing/failing
    // (both git() and maybeGc swallow failures, so counter-advance alone wouldn't).
    git('config', 'gc.autoPackLimit', '1');
    // gc.autoDetach defaults to TRUE, so `git gc --auto` forks and returns
    // immediately wherever git can daemonize() — i.e. Linux/macOS but NOT
    // Windows. The packCount() assertion below then races the background gc and
    // reads the pre-gc value, which is why this test passed locally on Windows
    // and failed on every ubuntu/macos CI run from 2026-07-14 (ffd17fe5) on.
    // Verified on Linux: with autoDetach default the count is still 2 right
    // after gc and only drops to 1 ~2s later; with it false it's 1 immediately.
    // Pinned here rather than in maybeGc because BACKGROUND gc is the behavior
    // we want in production — a sync must never block on repacking.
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

  // New (Task 1C): the async walk must keep the SAME behavior as the sync one
  // it replaces — sums real files and skips symlinks outright (never
  // follows). Built directly under a fake .youcoded/sync.git (no real git
  // needed) so the byte counts are exact and controllable.
  // Renamed (review round 1): this case never writes anywhere near
  // SIZE_WALK_MAX_ENTRIES (200_000), so it does not exercise the entry cap —
  // the old name overclaimed. No test in this file currently reaches the cap.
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

  // ---- Honest failures (2026-07-30 spec §1). Pins the 2026-07-27 bug: a
  // crash-truncated loose object made every git op fail while push() returned
  // {pushed:false} ("nothing to push") — sync dead 3 days, panel green. ----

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
    // Corruption vs. unexplained-failure discrimination: the PRIOR technique
    // here — replacing objects/ with a plain file — was verified empirically
    // to make git print
    // `fatal: not a git repository: '<path>'`, which IS one of
    // CORRUPTION_PATTERNS in sync-error-classifier.ts. So this test was
    // silently exercising throwRepoCorrupt() while its assertion
    // (`/Sync failed for|needs repair/`) passed for EITHER branch — the "real
    // stderr, not a guess" half of the contract (the generic, non-coded throw)
    // was never actually pinned.
    //
    // A git pre-commit hook gives us a LOCAL git failure we fully author:
    // deterministic stderr, guaranteed not to match any CORRUPTION_PATTERNS or
    // benign predicate (LOCK_CONTENDED / "nothing to commit" / NOTHING_TO_PUSH_YET),
    // and portable — git invokes a hook with a `#!/bin/sh` shebang via its own
    // bundled shell on every CI OS this suite runs on (Git for Windows ships
    // one for exactly this reason).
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

// Stale git-lock recovery: a git write killed mid-operation (5-min timeout
// SIGTERM, app quit, machine sleep, or a second instance racing the same
// sync.git) leaves an orphaned `*.lock` behind. Git then refuses EVERY
// subsequent write ("Unable to create index.lock: File exists"), wedging the
// space forever until the file is deleted by hand. The transport reaps locks
// older than its stale threshold before each sync so the space self-heals —
// age-gated so we never yank a lock a genuinely-live writer still holds.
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
// Phase 2 (2026-07-22): app-token credentials + auth-failure surfacing.
// The invocation builder and the classifier are PURE — pinned directly. The
// throw-wiring in pull()/push() is pinned by overriding the private git()
// (cast) so no test ever needs a real network/auth failure.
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

  // 2026-09-16 (sync.md): a repo too damaged for git to open answered the remote
  // probe with "no remote", so the engine went to provision one — which offline or
  // signed-out throws before any corruption-guarded op runs — and the network-free
  // repair never fired. The probe now classifies corruption where it first shows.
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
// Benign-allowlist intent pins.
// LOCK_CONTENDED and NOTHING_TO_PUSH_YET were previously covered only
// INCIDENTALLY, by tests written before the constants existed (pinning the
// OLD "swallow every failure" behavior, not the deliberate allowlist). Without
// a test that names the intent, anyone narrowing these regexes later gets a
// failure that reads as "stale-lock reaping broke" or "first-push broke",
// never "you narrowed the benign allowlist". These state the intent directly,
// via the same scripted-git() technique as the auth-failure block above (no
// real git subprocess, no real race needed to prove a policy decision).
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
    // Must resolve, not throw — the lock at commit is exactly as benign as at
    // add. Pin the EXACT shape, not just "resolves": a bare `.toBeDefined()`
    // passes identically whether the fix's early return runs (real result
    // {pushed:false, oversize:[]}) or the fix is missing entirely and every
    // downstream unscripted call falls through to its `{code:0}` default,
    // producing {pushed:true, commit:'', oversize:[]} — a silently wrong
    // result that still satisfies `toBeDefined()`.
    // `contacted: false`: the lock was lost before any push ran, so origin
    // was never reached and "Last synced" must not move.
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
      // Every other call is left unscripted, so it defaults to `{code:0}`.
      // If the early return after `add` were missing, execution would sail
      // straight through diff/hasRemote/fetch/rev-parse/rev-list all the way
      // to `merge`, which would ALSO default to success — silently reporting
      // `updated: true` for a pull that never actually ran a merge. The
      // exact-shape assertion below catches that value; the mock-calls check
      // proves `merge` specifically never ran.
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
    // Exact-shape pin, not a partial match: a bare `pushed: false` partial
    // match passes for ANY resolution shape, including a false positive where
    // `commit` ends up truthy (e.g. from a lock-contended commit leaking the
    // prior HEAD sha) — the field that actually decides whether the "nothing
    // was pushed" story is honest never gets checked. Pin the full result so
    // a future regression at any field surfaces here.
    // `contacted: true` — the recovery pull's fetch DID reach origin; only the
    // push itself had nothing to send.
    await expect(t.push(space, 'msg')).resolves.toEqual({
      pushed: false, contacted: true, commit: undefined, oversize: [], updated: false, conflictCopies: [],
    });
  });

  it('corruption evidence wins over a co-occurring lock line: a stderr carrying BOTH lock contention AND corruption evidence throws repo-corrupt, never gets swallowed as benign', async () => {
    // The 2026-07-27 incident shape: an orphaned index.lock not yet aged past
    // lockStaleMs, sitting alongside a truncated loose object in the same
    // stderr. Corruption must win — assertLocalOk checks corruption evidence
    // BEFORE the benign allowlist, so this case can't be misclassified as a
    // simple lock race.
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

// REAL-GIT PIN: the credentialed invocation must not disturb actual git ops.
// A file:// remote never consults credential helpers, so what this validates
// is that real git (all 3 CI OSes — incl. Git for Windows's sh, which executes
// the `!`-prefixed inline helper) ACCEPTS the prepended -c flags + env on the
// full init→push→pull cycle, and that no token ever lands in the repo config.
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

// Sync-safety 2026-09-23: files the app must never upload (secrets), and local
// files a pull must never silently replace. Real git; fake bytes only.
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
