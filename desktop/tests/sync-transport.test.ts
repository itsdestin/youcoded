// Folder sync over a hidden git repo (GitTransport), driven through real git against a bare repo that stands in for
// GitHub. Scenarios read as what a person's devices go through; the "scripted" section covers the error paths a real
// git cannot produce on demand (auth refusals, lock races) by answering git's calls from a table.
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { GitTransport, credentialedGitInvocation, classifyGitAuthFailure, GIT_CREDENTIAL_HELPER } from '../src/main/sync-spaces/git-transport';
import { PERSONAL_KEPT_HERE } from '../src/main/sync-spaces/guards';
import type { SyncSpace } from '../src/main/sync-spaces/types';
import { makeGitRemote, gitIn, commitRaw, bareOf, largestRemoteBlob, type GitRemote } from './helpers/sync-git';
import { describeTransportContract } from './sync-transport-contract';

// Every case spawns real git, so wall-clock scales with machine load; the ceiling only bounds the failure case.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const made: GitRemote[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const h of made.splice(0)) await h.cleanup(); });
const remote = () => { const h = makeGitRemote(); made.push(h); return h; };
const put = (s: SyncSpace, rel: string, body: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(s.root, rel)), { recursive: true });
  fs.writeFileSync(path.join(s.root, rel), body);
};
const read = (s: SyncSpace, rel: string) => fs.readFileSync(path.join(s.root, rel), 'utf8');
const small = (maxFileBytes = 10) => new GitTransport({ deviceName: 'T', maxFileBytes });
const BIG = 'x'.repeat(11);
// Built from pieces so secret scanners never see a token-shaped literal.
const TOKEN = ['gho', 'faketoken', 'never', 'leak'].join('_');

// WHY: the contract is the compatibility boundary any future transport must pass unchanged (round trip, ignores, history,
// divergent text/binary/big conflicts, unrelated histories, push-race recovery); the git-only behaviour follows below.
describeTransportContract('GitTransport', async () => remote());

describe('devices sharing a folder through git', () => {
  it('an empty remote is not an error: first pull is quiet and the first push goes through', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    put(a, 'one.md', 'first');
    expect((await h.transport.pull(a)).updated).toBe(false);
    expect((await h.transport.push(a, 'first push')).pushed).toBe(true);
  });
});

describe('the file size limit', () => {
  it('an over-limit file is held back and reported every cycle until it is gone; the rest still syncs', async () => {
    const h = remote(); const a = await h.makeDeviceSpace(); const t = small();
    put(a, 'ok.md', 'fine'); put(a, 'big.bin', BIG);
    const r = await t.push(a, 'mixed');
    expect(r).toMatchObject({ pushed: true, oversize: ['big.bin'] });
    // A tracked file that grows past the cap: reported again, and its exclude line is written ONCE.
    put(a, 'log.txt', 'tiny'); await t.push(a, 'small');
    put(a, 'log.txt', BIG);
    expect((await t.push(a, 'grew')).oversize.sort()).toEqual(['big.bin', 'log.txt']);
    expect((await t.push(a, 'again')).oversize.sort()).toEqual(['big.bin', 'log.txt']);
    const exclude = fs.readFileSync(path.join(a.root, '.youcoded', 'sync.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('\n').filter((l) => l === '/log.txt')).toHaveLength(1);
    // Excluded by an earlier pull, a new big file is still shown to the user; deleting it clears the report.
    put(a, 'video [raw].bin', BIG);
    await t.pull(a);
    expect((await t.push(a, 'x')).oversize).toContain('video [raw].bin');
    fs.rmSync(path.join(a.root, 'video [raw].bin'));
    expect((await t.push(a, 'y')).oversize).not.toContain('video [raw].bin');
  });

  it('an over-limit file already committed locally never reaches GitHub, and nothing on this device is touched', async () => {
    const h = remote(); const a = await h.makeDeviceSpace(); const t = small();
    put(a, 'chat.jsonl', 'tiny'); await t.push(a, 'base');
    put(a, 'chat.jsonl', BIG); put(a, 'note.md', 'hello');
    commitRaw(a, 'leaked');
    const r = await t.push(a, 'next');
    expect(r).toMatchObject({ pushed: true, oversize: ['chat.jsonl'] });
    expect(largestRemoteBlob(bareOf(a))).toBeLessThanOrEqual(10);
    const b = await h.makeDeviceSpace();
    await h.transport.pull(b);
    expect(read(b, 'note.md')).toBe('hello');
    expect(read(b, 'chat.jsonl')).toBe('tiny');   // the last LEGAL version
    expect(read(a, 'chat.jsonl')).toBe(BIG);
    // Only the over-limit file left to send: ends quietly, remote tip unchanged.
    put(a, 'chat.jsonl', 'y'.repeat(12));
    commitRaw(a, 'leaked again');
    const before = gitIn(a, ['ls-remote', bareOf(a), 'refs/heads/main']);
    expect(await t.push(a, 'only big')).toMatchObject({ pushed: false, oversize: ['chat.jsonl'] });
    expect(gitIn(a, ['ls-remote', bareOf(a), 'refs/heads/main'])).toBe(before);
  });

  it('a blob that only lives in an intermediate unpublished commit is dropped; published big files are not re-reported', async () => {
    const h = remote(); const a = await h.makeDeviceSpace(); const t = small();
    // A big file published while the cap was the normal one stays published and unreported.
    put(a, 'old.bin', BIG); await h.transport.push(a, 'published under the normal cap');
    put(a, 'ok.md', 'fine'); await t.push(a, 'base');
    put(a, 'dump.bin', BIG); commitRaw(a, 'leaked');
    fs.rmSync(path.join(a.root, 'dump.bin')); put(a, 'ok.md', 'fine again'); commitRaw(a, 'deleted it later');
    put(a, 'new.bin', 'y'.repeat(12)); commitRaw(a, 'another');
    const r = await t.push(a, 'next');
    expect(r.pushed).toBe(true);
    expect(r.oversize).toContain('new.bin');
    expect(r.oversize).not.toContain('old.bin');
    // old.bin (11 bytes, published) is the largest allowed blob already on the remote.
    expect(largestRemoteBlob(bareOf(a))).toBeLessThanOrEqual(11);
  });

  it('names git would read as patterns are still held back, and look-alikes are left alone', async () => {
    const h = remote(); const a = await h.makeDeviceSpace(); const t = small();
    put(a, 'f1.md', 'v1'); await t.push(a, 'base');
    // Windows forbids ":" in names, so the colon case is POSIX-only.
    const colon = process.platform !== 'win32';
    if (colon) put(a, ':big', BIG);
    put(a, 'f[1].md', BIG); put(a, 'f1.md', 'v2');
    commitRaw(a, 'leaked');
    const r = await t.push(a, 'next');
    expect([...r.oversize].sort()).toEqual(colon ? [':big', 'f[1].md'] : ['f[1].md']);
    expect(gitIn(a, ['show', 'origin/main:f1.md'])).toBe('v2');
    expect(largestRemoteBlob(bareOf(a))).toBeLessThanOrEqual(10);
  });

  it('on the very first push, an over-limit file is held back; if it is the whole commit nothing is sent', async () => {
    const h = remote(); const a = await h.makeDeviceSpace(); const t = small();
    put(a, 'big.bin', BIG); commitRaw(a, 'leaked before any push');
    expect(await t.push(a, 'first')).toMatchObject({ pushed: false, oversize: ['big.bin'] });
    expect(gitIn(a, ['ls-remote', bareOf(a)])).toBe('');
    put(a, 'ok.md', 'fine'); commitRaw(a, 'more');
    const r = await t.push(a, 'second');
    expect(r).toMatchObject({ pushed: true, oversize: ['big.bin'] });
    expect(largestRemoteBlob(bareOf(a))).toBeLessThanOrEqual(10);
    expect(fs.existsSync(path.join(a.root, 'big.bin'))).toBe(true);
  });
});

// Secrets are enforced at staging and on pull; fake bytes only.
describe('secrets and files this device keeps for itself', () => {
  const remoteTree = (s: SyncSpace) => gitIn(s, ['ls-tree', '-r', '--name-only', 'origin/main']).split('\n').filter(Boolean);
  const remoteShow = (s: SyncSpace, rel: string) => gitIn(s, ['show', `origin/main:${rel}`]);
  // Models an OLDER app version (or a hand-made commit) publishing a secret.
  const forcePublish = (s: SyncSpace, rel: string, bytes: string) => {
    put(s, rel, bytes);
    gitIn(s, ['add', '-f', '--', rel]); gitIn(s, ['commit', '-q', '-m', 'old-version publish']); gitIn(s, ['push', '-q', 'origin', 'main']);
  };

  it('a project .gitignore cannot re-include a secret into the upload; local files are never deleted', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    put(a, '.gitignore', '!.env\n!*.pem\n'); put(a, '.env', 'FAKE=1\n'); put(a, 'deploy.pem', 'FAKE PEM\n');
    put(a, '.env (from Laptop, 2026-09-01)', 'FAKE=2\n'); put(a, 'notes.md', 'hello');
    expect((await h.transport.push(a, 'x')).pushed).toBe(true);
    expect(remoteTree(a).sort()).toEqual(['.gitignore', 'notes.md']);
    expect(read(a, '.env')).toBe('FAKE=1\n');
    expect(read(a, 'deploy.pem')).toBe('FAKE PEM\n');
  });

  it('a secret an older version published: new edits and local deletion never go out', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    put(a, 'notes.md', 'hello'); await h.transport.push(a, 'seed');
    forcePublish(a, '.env', 'OLD=1\n');
    put(a, '.env', 'ROTATED=2\n'); put(a, 'notes.md', 'hello again');
    await h.transport.push(a, 'edit');
    expect(remoteShow(a, '.env')).toBe('OLD=1\n');
    expect(remoteShow(a, 'notes.md')).toBe('hello again');
    expect(read(a, '.env')).toBe('ROTATED=2\n');
    fs.rmSync(path.join(a.root, '.env'));
    await h.transport.push(a, 'rm');
    expect(remoteTree(a)).toContain('.env');
  });

  it('a fresh device keeps its own ignored secret on first sync and never uploads it', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    put(a, 'notes.md', 'hello'); await h.transport.push(a, 'seed');
    forcePublish(a, '.env', 'REMOTE=1\n');
    const b = await h.makeDeviceSpace();
    put(b, '.env', 'LOCAL=1\n');
    expect((await h.transport.pull(b)).updated).toBe(true);
    expect(read(b, 'notes.md')).toBe('hello');
    expect(read(b, '.env')).toBe('LOCAL=1\n');
    await h.transport.push(b, 'after');
    expect(remoteShow(b, '.env')).toBe('REMOTE=1\n');
    expect(remoteTree(b).some((n) => n.includes('(from '))).toBe(false);
  });

  it('ignored non-secret files the remote also has are kept as copies, never overwritten', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    put(a, 'data.log', 'remote log'); forcePublish(a, 'build/out.txt', 'remote build');
    const b = await h.makeDeviceSpace();
    put(b, '.gitignore', '*.log\n'); put(b, 'data.log', 'local log'); put(b, 'build/out.txt', 'local build');
    await h.transport.push(a, 'a');
    const r = await h.transport.pull(b);
    expect(r.conflictCopies).toHaveLength(2);
    expect(read(b, 'data.log')).toBe('remote log');
    expect(read(b, 'build/out.txt')).toBe('remote build');
    const copies = r.conflictCopies.map((c) => read(b, c)).sort();
    expect(copies).toEqual(['local build', 'local log']);
  });

  it('a secret in a two-sided conflict never becomes an uploaded copy and keeps this device\'s bytes', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    put(a, 'notes.md', 'hello'); await h.transport.push(a, 'seed');
    forcePublish(a, '.env', 'BASE=1\n');
    const b = await h.makeDeviceSpace(); await h.transport.pull(b);
    forcePublish(a, '.env', 'REMOTE=1\n');
    put(b, '.env', 'B_ONLY=1\n'); gitIn(b, ['add', '-f', '--', '.env']); gitIn(b, ['commit', '-q', '-m', 'old-version local commit']);
    const r = await h.transport.pull(b);
    expect(r.conflictCopies).toEqual([]);
    expect(read(b, '.env')).toBe('B_ONLY=1\n');
    await h.transport.push(b, 'after');
    expect(remoteTree(b).some((n) => n.startsWith('.env ('))).toBe(false);
    expect(remoteShow(b, '.env')).toBe('REMOTE=1\n');
  });

  it('a held-back secret edit does not wedge sync when another device changes the same secret', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    put(a, 'notes.md', 'hello'); await h.transport.push(a, 'seed');
    forcePublish(a, '.env', 'V1=1\n');
    const b = await h.makeDeviceSpace(); await h.transport.pull(b);
    put(b, '.env', 'B_LOCAL=1\n'); await h.transport.push(b, 'b');
    await h.transport.pull(a);
    forcePublish(a, '.env', 'V2=1\n'); put(a, 'notes.md', 'from a'); await h.transport.push(a, 'a2');
    expect((await h.transport.pull(b)).updated).toBe(true);
    expect(read(b, 'notes.md')).toBe('from a');
    expect(read(b, '.env')).toBe('B_LOCAL=1\n');
    await h.transport.push(b, 'b2');
    expect(remoteShow(b, '.env')).toBe('V2=1\n');
  });
});

describe('a merge that cannot finish', () => {
  async function conflicted() {
    const h = remote(); const a = await h.makeDeviceSpace(); const b = await h.makeDeviceSpace();
    put(a, 'notes.md', 'base'); await h.transport.push(a, 'base'); await h.transport.pull(b);
    put(a, 'notes.md', 'from a'); await h.transport.push(a, 'a');
    put(b, 'notes.md', 'from b');
    return { h, a, b };
  }
  const proto = GitTransport.prototype as any;

  it('a failed commit of the merge throws, leaves the repo usable, and the next pull converges', async () => {
    const { h, b } = await conflicted();
    const t = h.transport as any;
    const origGit = t.git.bind(t);
    t.git = async (s: SyncSpace, args: string[]) =>
      args[0] === 'commit' && args.includes('--no-edit') ? { code: 1, stdout: '', stderr: 'simulated', tokenUsed: false } : origGit(s, args);
    await expect(t.pull(b)).rejects.toThrow();
    t.git = origGit;
    const retry = await t.pull(b);
    expect(retry.updated).toBe(true);
    expect(retry.conflictCopies).toHaveLength(1);
    expect(read(b, 'notes.md')).toBe('from a');
  });

  it('a failed read of this device\'s version aborts untouched; the retry keeps it as a copy', async () => {
    const { h, b } = await conflicted();
    const spy = vi.spyOn(proto, 'showStage').mockRejectedValueOnce(new Error('injected'));
    await expect(h.transport.pull(b)).rejects.toThrow();
    spy.mockRestore();
    expect(read(b, 'notes.md')).toBe('from b');
    const r = await h.transport.pull(b);
    expect(read(b, 'notes.md')).toBe('from a');
    expect(read(b, r.conflictCopies[0])).toBe('from b');
  });

  it('a failed listing of conflict stages never turns into a pushed deletion', async () => {
    const { h, a, b } = await conflicted();
    const git = proto.git;
    vi.spyOn(proto, 'git').mockImplementation(function (this: unknown, ...call: unknown[]) {
      const [space, args] = call as [SyncSpace, string[]];
      if (args[0] === 'ls-files' && args.includes('-u')) return Promise.resolve({ code: 128, stdout: '', stderr: 'injected', tokenUsed: false });
      return git.call(this, space, args);
    });
    await expect(h.transport.pull(b)).rejects.toThrow();
    vi.restoreAllMocks();
    expect(read(b, 'notes.md')).toBe('from b');
    await h.transport.pull(b); await h.transport.push(b, 'b'); await h.transport.pull(a);
    expect(read(a, 'notes.md')).toBe('from a');
  });
});

describe('crashes, locks and stalled downloads', () => {
  const gdOf = (s: SyncSpace) => path.join(s.root, '.youcoded', 'sync.git');
  const backdate = (file: string) => { const t = (Date.now() - 10_000) / 1000; fs.utimesSync(file, t, t); };
  const mkLock = (file: string, old: boolean) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ''); if (old) backdate(file); };

  it.each([
    { what: 'index.lock before a push', lock: 'index.lock', op: 'push' },
    { what: 'index.lock before a pull', lock: 'index.lock', op: 'pull' },
    { what: 'a ref lock under refs/', lock: 'refs/heads/main.lock', op: 'push' },
  ])('a stale $what is cleared so a wedged space recovers', async ({ lock, op }) => {
    const h = remote(); const a = await h.makeDeviceSpace();
    const t = new GitTransport({ deviceName: 'T', lockStaleMs: 50 });
    put(a, 'note.md', 'v1'); await t.push(a, 'v1');
    const file = path.join(gdOf(a), lock); mkLock(file, true);
    put(a, 'note.md', 'v2');
    if (op === 'push') expect((await t.push(a, 'v2')).pushed).toBe(true);
    else await expect(t.pull(a)).resolves.toBeDefined();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a fresh lock is left alone (a live writer may hold it), so the push cannot commit', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    const t = new GitTransport({ deviceName: 'T', lockStaleMs: 5 * 60 * 1000 });
    put(a, 'note.md', 'v1'); await t.push(a, 'v1');
    const lock = path.join(gdOf(a), 'index.lock'); mkLock(lock, false);
    put(a, 'note.md', 'v2');
    expect((await t.push(a, 'v2')).pushed).toBe(false);
    expect(fs.existsSync(lock)).toBe(true);
  });

  // The 2026-07 crash shape: a power cut leaves a zero-byte loose object.
  function corruptHead(s: SyncSpace) {
    const env = { ...process.env, GIT_DIR: gdOf(s) };
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { env }).toString().trim();
    const obj = path.join(gdOf(s), 'objects', head.slice(0, 2), head.slice(2));
    fs.chmodSync(obj, 0o644); fs.truncateSync(obj, 0);
  }

  it.each(['push', 'pull'] as const)('%s on a crash-corrupted repo throws coded repo-corrupt, never a silent "nothing to do"', async (op) => {
    const h = remote(); const a = await h.makeDeviceSpace();
    put(a, 'one.md', 'first'); await h.transport.push(a, 'seed');
    corruptHead(a);
    put(a, 'two.md', 'second');
    const call = op === 'push' ? h.transport.push(a, 'after crash') : h.transport.pull(a);
    await expect(call).rejects.toMatchObject({ syncErrorCode: 'repo-corrupt' });
  });

  it('an unexplained local git failure surfaces the real stderr and carries no corruption code', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    put(a, 'one.md', 'first'); await h.transport.push(a, 'seed');
    const hook = path.join(gdOf(a), 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\necho "simulated-disk-hiccup" >&2\nexit 1\n'); fs.chmodSync(hook, 0o755);
    put(a, 'two.md', 'second');
    // unsafeRepoForTests: this test PLANTS a hook, which the hardened transport deliberately ignores.
    const err = await new GitTransport({ deviceName: 'T', unsafeRepoForTests: true }).push(a, 'x').catch((e: any) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.syncErrorCode).toBeUndefined();
    expect(String(err.message)).toContain('simulated-disk-hiccup');
  });

  const STALL = ['config', 'remote.origin.uploadpack', 'sleep 30;'];
  it('a download that goes quiet is stopped and reads as offline; a refused push stays quiet, then lands once it can', async () => {
    const h = remote(); const a = await h.makeDeviceSpace(); const b = await h.makeDeviceSpace();
    put(a, 'a.md', 'from a'); await h.transport.push(a, 'seed'); await h.transport.pull(b);
    put(b, 'b.md', 'from b'); await h.transport.push(b, 'b moves on');   // remote is now ahead of a
    put(a, 'a2.md', 'more');
    gitIn(a, STALL);
    const t = new GitTransport({ deviceName: 'T', fetchIdleMs: 300, unsafeRepoForTests: true });
    expect(await t.pull(a)).toEqual({ updated: false, conflictCopies: [], contacted: false });
    expect(await t.push(a, 'while stalled')).toMatchObject({ pushed: false, contacted: false });
    gitIn(a, ['config', '--unset', 'remote.origin.uploadpack']);
    // WHY the normal transport: a healthy Windows fetch can exceed the injected 300ms budget under load.
    expect(await h.transport.push(a, 'recovered')).toMatchObject({ pushed: true });
  });

  it('pull removes partial downloads a dead fetch left behind, but not a fresh one', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    const pack = path.join(gdOf(a), 'objects', 'pack'); fs.mkdirSync(pack, { recursive: true });
    const old = path.join(pack, 'tmp_pack_dead'); const fresh = path.join(pack, 'tmp_pack_live');
    fs.writeFileSync(old, 'x'); fs.writeFileSync(fresh, 'x');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000); fs.utimesSync(old, twoHoursAgo, twoHoursAgo);
    await h.transport.pull(a);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });
});

describe('the hidden repo\'s own housekeeping', () => {
  it('a phone whose git makes no info/ folder still initialises, and a repo made earlier heals', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gt-noinfo-'));
    const empty = path.join(tmp, 'empty-templates'); fs.mkdirSync(empty);
    const root = path.join(tmp, 'space'); fs.mkdirSync(root);
    const before = process.env.GIT_TEMPLATE_DIR;
    process.env.GIT_TEMPLATE_DIR = empty;
    try {
      const t = new GitTransport({ deviceName: 'Phone' });
      const space: SyncSpace = { id: 'project:noinfo', kind: 'project', root };
      await t.init(space);
      const gd = path.join(root, '.youcoded', 'sync.git');
      expect(fs.readFileSync(path.join(gd, 'info', 'attributes'), 'utf8')).toBe('* -text\n');
      fs.rmSync(path.join(gd, 'info'), { recursive: true });
      await t.init(space);
      expect(fs.existsSync(path.join(gd, 'info', 'exclude'))).toBe(true);
    } finally {
      if (before === undefined) delete process.env.GIT_TEMPLATE_DIR; else process.env.GIT_TEMPLATE_DIR = before;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('gc runs on every Nth sync and really repacks; the counter survives corruption; size counts files, never links', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    const t = new GitTransport({ deviceName: 'T', gcInterval: 2, unsafeRepoForTests: true });
    const gd = path.join(a.root, '.youcoded', 'sync.git');
    const counterFile = path.join(a.root, '.youcoded', 'gc-counter');
    const git = (...args: string[]) => execFileSync('git', args, { env: { ...process.env, GIT_DIR: gd, GIT_WORK_TREE: a.root } });
    const packs = () => { try { return fs.readdirSync(path.join(gd, 'objects', 'pack')).filter((f) => f.endsWith('.pack')).length; } catch { return 0; } };
    // Two packs over autoPackLimit=1 is the one deterministic "needs gc" signal on a tiny repo; autoDetach=false so gc
    // finishes before we count.
    git('config', 'gc.autoPackLimit', '1'); git('config', 'gc.autoDetach', 'false');
    put(a, 'f.md', 'v1'); await t.push(a, 'c1'); git('repack', '-d');
    put(a, 'g.md', 'v2'); await t.push(a, 'c2'); git('repack', '-d');
    expect(packs()).toBe(2);
    const counter = () => fs.readFileSync(counterFile, 'utf8').trim();
    await t.maybeGc(a); expect(counter()).toBe('1'); expect(packs()).toBe(2);
    await t.maybeGc(a); expect(counter()).toBe('2'); expect(packs()).toBe(1);
    fs.writeFileSync(counterFile, 'not-a-number');
    await expect(t.maybeGc(a)).resolves.toBeUndefined();
    expect(counter()).toBe('1');

    expect(await t.gitDirSizeBytes(a)).toBeGreaterThan(0);
    const walk = path.join(a.root, 'walk', '.youcoded', 'sync.git'); fs.mkdirSync(walk, { recursive: true });
    fs.writeFileSync(path.join(walk, 'a.bin'), 'x'.repeat(100)); fs.writeFileSync(path.join(walk, 'b.bin'), 'x'.repeat(200));
    fs.symlinkSync(path.join(walk, 'a.bin'), path.join(walk, 'link.bin'));
    expect(await t.gitDirSizeBytes({ id: 'project:w', kind: 'project', root: path.join(a.root, 'walk') })).toBe(300);
    expect(await t.gitDirSizeBytes({ id: 'project:none', kind: 'project', root: path.join(a.root, 'nope') })).toBe(0);
  });

  it('ignoredDirs names folders git skips and never a folder that still holds something that syncs', async () => {
    const h = remote(); const a = await h.makeDeviceSpace();
    put(a, '.gitignore', '.venv-rocm/\ndata/cache/\nkept/\n');
    for (const rel of ['.venv-rocm/lib/site.py', 'data/cache/1.bin', 'data/notes.md', 'build/out.js', 'kept/tracked.md']) put(a, rel, 'x');
    // A folder ignored AFTER a file in it was synced still carries that file: it must never be reported.
    gitIn(a, ['add', '-f', 'kept/tracked.md']);
    const dirs = await h.transport.ignoredDirs!(a);
    expect(dirs).toEqual(expect.arrayContaining(['.venv-rocm', 'data/cache', 'build']));
    expect(dirs).not.toContain('data');
    expect(dirs).not.toContain('kept');
  });
});

describe('sign-in tokens', () => {
  it('without a token git is untouched; with one it rides the environment only and is scoped to github.com', () => {
    const args = ['push', '-u', 'origin', 'main']; const env = { GIT_DIR: '/x' } as NodeJS.ProcessEnv;
    const plain = credentialedGitInvocation(args, env, null);
    expect(plain.args).toBe(args); expect(plain.env).toBe(env);

    const inv = credentialedGitInvocation(['fetch'], {}, TOKEN);
    expect(inv.args.slice(0, 4)).toEqual(['-c', 'credential.helper=', '-c', `credential.https://github.com.helper=${GIT_CREDENTIAL_HELPER}`]);
    expect(inv.args.join(' ')).not.toContain(TOKEN);
    expect(inv.env.YOUCODED_GIT_TOKEN).toBe(TOKEN);
    expect(inv.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(GIT_CREDENTIAL_HELPER).toContain('$YOUCODED_GIT_TOKEN');
  });

  it('auth refusals are recognised (message depends on whether a token was used); offline failures are not', () => {
    for (const stderr of [
      "fatal: Authentication failed for 'https://github.com/u/r.git/'", 'remote: Invalid credentials',
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'The requested URL returned error: 403',
    ]) {
      const withToken = classifyGitAuthFailure(stderr, true)!;
      expect(withToken.code).toBe('github-auth');
      const without = classifyGitAuthFailure(stderr, false)!;
      // Loose key idea only: a refused TOKEN means the sign-in expired; no token at all means never connected.
      expect(withToken.message).toMatch(/expired/i);
      expect(without.message).not.toMatch(/expired/i);
    }
    for (const stderr of ['Could not resolve host: github.com', 'the remote end hung up unexpectedly', '']) {
      expect(classifyGitAuthFailure(stderr, true)).toBeNull();
    }
  });

  it('a whole sync cycle works with a token provider and the token never reaches any git config', async () => {
    const h = remote();
    const t = new GitTransport({ deviceName: 'TestDevice', getAuthToken: async () => TOKEN });
    const space = await h.makeDeviceSpace();
    put(space, 'note.md', 'hello');
    expect((await t.push(space, 'first')).pushed).toBe(true);
    await expect(t.pull(space)).resolves.toEqual({ updated: false, conflictCopies: [], contacted: true });
    const config = fs.readFileSync(path.join(space.root, '.youcoded', 'sync.git', 'config'), 'utf8');
    expect(config).not.toContain(TOKEN);
    expect(config).not.toContain('credential');
  });
});

// git's answers come from a table, so no real network or damage is needed.
describe('how git failures are told apart (scripted git)', () => {
  const space: SyncSpace = { id: 'personal', kind: 'personal', root: '/nowhere' };
  const AUTH = "fatal: Authentication failed for 'https://github.com/u/r.git/'";
  const LOCK = "Unable to create '/nowhere/.youcoded/sync.git/index.lock': File exists.";
  type Reply = { code: number; stdout?: string; stderr?: string };
  function scripted(responses: Record<string, Reply>, withToken = false) {
    const t = new GitTransport({ deviceName: 'test', getAuthToken: withToken ? async () => TOKEN : undefined }) as any;
    t.git = vi.fn(async (_s: SyncSpace, args: string[]) => {
      const r = responses[args[0]] ?? { code: 0 };
      return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '', tokenUsed: withToken };
    });
    t.reapStaleLocks = () => {};
    t.fetchOrigin = (sp: SyncSpace) => t.git(sp, ['fetch', 'origin', 'main']);
    // WHY any: `git` is private on the class, so an intersection type collapses to never.
    return t;
  }
  const HAS_REMOTE = { remote: { code: 0, stdout: 'https://github.com/u/r.git' } };

  it('the remote probe throws on a damaged repo, but a healthy repo with no origin just answers false', async () => {
    await expect(scripted({ remote: { code: 128, stderr: 'fatal: not a git repository: /nowhere' } }).hasRemote(space))
      .rejects.toMatchObject({ syncErrorCode: 'repo-corrupt' });
    await expect(scripted({ remote: { code: 2, stderr: "error: No such remote 'origin'" } }).hasRemote(space)).resolves.toBe(false);
  });

  it('an auth-refused fetch or push throws the coded error without the token; other fetch failures read as offline', async () => {
    const pull = await scripted({ ...HAS_REMOTE, diff: { code: 0 }, fetch: { code: 1, stderr: AUTH } }, true).pull(space).catch((e: any) => e);
    expect(pull.syncErrorCode).toBe('github-auth');
    expect(String(pull.message)).not.toContain(TOKEN);

    const push = await scripted({ ...HAS_REMOTE, 'rev-list': { code: 0, stdout: '1' }, fetch: { code: 1, stderr: 'Could not resolve host' }, push: { code: 1, stderr: AUTH } }, true)
      .push(space, 'msg').catch((e: any) => e);
    expect(push.syncErrorCode).toBe('github-auth');
    expect(String(push.message)).not.toContain(TOKEN);

    // `contacted: false` stops an offline cycle from stamping "Last synced just now".
    const offline = scripted({ ...HAS_REMOTE, diff: { code: 0 }, fetch: { code: 1, stderr: 'fatal: Could not resolve host: github.com' } });
    expect(await offline.pull(space)).toEqual({ updated: false, conflictCopies: [], contacted: false });
  });

  it('a lock held by a live writer is silent at add, commit and checkout; add in pull never falls through to merge', async () => {
    const lock = { code: 128, stderr: LOCK };
    expect(await scripted({ add: lock, ...HAS_REMOTE, 'rev-list': { code: 0, stdout: '0' } }).push(space, 'm')).toMatchObject({ pushed: false });
    // Must be the EXACT shape: an unscripted fall-through also resolves {pushed:false}-ish.
    expect(await scripted({ diff: { code: 0, stdout: 'file.md' }, commit: lock }).push(space, 'm')).toEqual({ pushed: false, contacted: false, oversize: [] });
    // The checkout never happened, so it must not claim an update.
    expect(await scripted({ diff: { code: 0 }, ...HAS_REMOTE, 'rev-parse': { code: 1 }, checkout: lock }).pull(space))
      .toMatchObject({ updated: false, conflictCopies: [] });
    const addLocked = scripted({ add: lock });
    expect(await addLocked.pull(space)).toEqual({ updated: false, conflictCopies: [], contacted: false });
    expect(addLocked.git.mock.calls.some((c: any[]) => c[1][0] === 'merge')).toBe(false);
  });

  it('a fresh space with no commits ever stays silent, and corruption wins over a co-occurring lock line', async () => {
    const quiet = scripted({
      diff: { code: 0 }, ...HAS_REMOTE, fetch: { code: 0 },
      'rev-list': { code: 1, stderr: 'fatal: Invalid revision range' },
      push: { code: 1, stderr: 'error: src refspec main does not match any known revisions' },
    });
    expect(await quiet.push(space, 'msg')).toEqual({ pushed: false, contacted: true, commit: undefined, oversize: [], updated: false, conflictCopies: [] });

    const both = scripted({ add: { code: 128, stderr: `${LOCK}\nerror: object file .youcoded/sync.git/objects/ab/cdef is empty` } });
    expect((await both.push(space, 'msg').catch((e: any) => e)).syncErrorCode).toBe('repo-corrupt');
  });
});

describe('a name already taken, and chats that stay on their own computer', () => {
  const makeHarness = async () => remote();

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

  // Windows reports a file in a folder's place as "no such file", which must not read as "nothing to keep".
  it('a file in the way keeps its text where the system calls that ENOENT', async () => {
    const h = await makeHarness();
    const real = fs.promises.lstat.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: string) => {
      try { return await real(p); } catch (e: any) { if (e.code === 'ENOTDIR') e.code = 'ENOENT'; throw e; }
    }) as typeof fs.promises.lstat);
    try {
      const a = await h.makeDeviceSpace(); const b = await h.makeDeviceSpace();
      const put = (s: SyncSpace, name: string, text: string) => { fs.mkdirSync(path.dirname(path.join(s.root, name)), { recursive: true }); fs.writeFileSync(path.join(s.root, name), text); };
      put(a, 'other.md', 'other\n'); await h.transport.push(a, 'base'); await h.transport.pull(b);
      fs.appendFileSync(path.join(b.root, '.youcoded', 'sync.git', 'info', 'exclude'), '/z\n'); put(b, 'z', 'only here\n');
      put(a, 'z/in.md', 'from A\n'); await h.transport.push(a, 'folder');
      await expect(h.transport.pull(b)).rejects.toThrow('ENOTDIR');
      expect(fs.readFileSync(path.join(b.root, 'z'), 'utf8')).toBe('only here\n');
    } finally { spy.mockRestore(); await h.cleanup(); }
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
});
