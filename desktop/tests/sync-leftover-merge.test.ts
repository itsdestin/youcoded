// A sync merge left half done (crash, failed abort) is undone without losing anything a person typed since.
// Every row runs real git: two devices, a shared base, B's merge of A's push stopped half way.
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { GitTransport } from '../src/main/sync-spaces/git-transport';
import type { SyncSpace } from '../src/main/sync-spaces/types';

vi.setConfig({ testTimeout: 120_000 });
let tmp = '';
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const at = (s: SyncSpace, rel: string) => path.join(s.root, rel);
const put = (s: SyncSpace, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(at(s, rel)), { recursive: true });
  fs.writeFileSync(at(s, rel), text);
};
const read = (s: SyncSpace, rel: string) => fs.readFileSync(at(s, rel), 'utf8');
const rm = (s: SyncSpace, rel: string) => fs.rmSync(at(s, rel), { recursive: true, force: true });
const link = (s: SyncSpace, rel: string, target: string) => { rm(s, rel); fs.symlinkSync(target, at(s, rel)); };
/** Every synced path: a file's text, a link's target. Nested projects are not compared. */
const tree = (dir: string, base = dir): Record<string, string> => Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(dir, e.name);
  const rel = path.relative(base, full);
  if (['.youcoded', '.env', 'proj'].includes(e.name)) return [];
  if (e.isSymbolicLink()) return [[rel, `-> ${fs.readlinkSync(full)}`]];
  return e.isDirectory() ? Object.entries(tree(full, base)) : [[rel, fs.readFileSync(full, 'latin1')]];
}));
const lines = (first: string, last: string) => [first, ...Array.from({ length: 10 }, (_, i) => `line ${i}`), last, ''].join('\n');
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
/** Commits a file the way an older version of the app could: even a secret. */
const commitAnyway = (s: SyncSpace, rel: string, text: string) => {
  put(s, rel, text);
  const env = { ...process.env, GIT_DIR: path.join(s.root, '.youcoded', 'sync.git'), GIT_WORK_TREE: s.root };
  for (const args of [['add', '-f', rel], ['commit', '-qm', 'old']]) execFileSync('git', [...ID, ...args], { cwd: s.root, env, stdio: 'pipe' });
};
const repoCommit = (s: SyncSpace, name: string) => {
  const cwd = at(s, 'proj');
  if (!fs.existsSync(path.join(cwd, '.git'))) { fs.mkdirSync(cwd, { recursive: true }); execFileSync('git', ['init', '-q'], { cwd }); }
  fs.writeFileSync(path.join(cwd, name), name);
  execFileSync('git', ['add', '-A'], { cwd });
  execFileSync('git', [...ID, 'commit', '-qm', name], { cwd });
};
const repoHead = (s: SyncSpace) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: at(s, 'proj') }).toString().trim();

type Step = (s: SyncSpace) => void;
interface Setup { base?: Step; a?: Step; b?: Step; maxFileBytes?: number }

/** Two devices and the second one's hidden repo. */
async function devices(maxFileBytes?: number) {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-leftover-'));
  const bare = path.join(tmp, 'remote.git');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
  const transport = new GitTransport({ deviceName: 'B', maxFileBytes });
  const device = async (name: string) => {
    const s: SyncSpace = { id: 'personal', kind: 'personal', root: path.join(tmp, name) };
    fs.mkdirSync(s.root);
    await transport.init(s); await transport.setRemote(s, bare);
    return s;
  };
  const a = await device('a'); const b = await device('b');
  const gitDir = path.join(b.root, '.youcoded', 'sync.git');
  const env = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: b.root };
  const git = (...args: string[]) => execFileSync('git', [...ID, ...args], { cwd: b.root, env, stdio: 'pipe' }).toString();
  const age = (name: string, ms = -3 * 24 * 60 * 60_000) => {
    const when = new Date(Date.now() + ms);
    fs.utimesSync(path.join(gitDir, name), when, when);
  };
  const marker = path.join(gitDir, 'youcoded-merging');
  /** What the app writes before it runs `git merge`. */
  const mark = () => { fs.writeFileSync(marker, git('rev-parse', 'origin/main')); age('youcoded-merging'); };
  const leftover = () => fs.existsSync(path.join(gitDir, 'MERGE_HEAD')) || fs.existsSync(marker) || git('ls-files', '-u') !== '';
  /** The next cycles on both devices: nothing half done remains, both hold the same, no markers under a real name. */
  const settle = async () => {
    await transport.pull(b); await transport.push(b, 'B again'); await transport.pull(a);
    expect(leftover()).toBe(false);
    expect(tree(a.root)).toEqual(tree(b.root));
    const all = tree(b.root);
    for (const [name, text] of Object.entries(all)) if (!name.includes('(from ')) expect(text).not.toMatch(/^(<<<<<<<|>>>>>>>)/m);
    return all;
  };
  const snapshots = () => git('for-each-ref', '--format=%(refname)', 'refs/youcoded').split('\n').filter(Boolean);
  return { a, b, bare, git, gitDir, env, age, mark, marker, transport, settle, leftover, snapshots };
}

/** `x.md` always clashes, so there is always a half-finished merge to undo. */
async function halfMerged(setup: Setup = {}) {
  const h = await devices(setup.maxFileBytes);
  const { a, b, git, transport, gitDir, age } = h;
  put(a, 'x.md', 'base\n'); setup.base?.(a);
  await transport.push(a, 'base'); await transport.pull(b);
  put(a, 'x.md', 'from A\n'); setup.a?.(a);
  await transport.push(a, 'A');
  put(b, 'x.md', 'from B\n'); setup.b?.(b);
  git('add', '-A'); git('commit', '-qm', 'B'); git('fetch', '-q', 'origin');
  try { git('merge', '--no-commit', '--no-edit', 'origin/main'); } catch { /* the clash */ }
  expect(fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))).toBe(true);
  age('MERGE_HEAD');
  return h;
}
type H = Awaited<ReturnType<typeof halfMerged>>;
/** The texts kept as copies of `stem`. */
const copies = (all: Record<string, string>, stem: string) => Object.entries(all).filter(([n]) => n.startsWith(`${stem} (from `)).map(([, t]) => t).sort();
const outside = (name: string, text: string) => {
  const file = path.join(tmp, 'outside', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

/** name, the shared setup, what happens after the crash, what the next sync must leave. */
const CASES: [string, Setup, (h: H) => void, (h: H, all: Record<string, string>) => void][] = [
  ['nothing typed since: one copy per clash, no other', { base: (s) => put(s, 'm.md', lines('top', 'bottom')), a: (s) => put(s, 'm.md', lines('A', 'bottom')), b: (s) => put(s, 'm.md', lines('top', 'B')) },
    () => {},
    (_h, all) => { expect(all['x.md']).toBe('from A\n'); expect(copies(all, 'x')).toEqual(['from B\n']); expect(all['m.md']).toBe(lines('A', 'B')); expect(copies(all, 'm')).toEqual([]); }],
  ['words typed into a clashed file, a merged one and one only the other side had', { base: (s) => put(s, 'm.md', 'base\n'), a: (s) => { put(s, 'm.md', 'from A\n'); put(s, 'new.md', 'A only\n'); } },
    ({ b }) => { put(b, 'x.md', 'typed in x\n'); put(b, 'm.md', 'typed in m\n'); put(b, 'new.md', 'typed in new\n'); },
    (_h, all) => { expect(copies(all, 'x')).toContain('typed in x\n'); expect(copies(all, 'm')).toEqual(['typed in m\n']); expect(copies(all, 'new')).toEqual(['typed in new\n']); expect(all['new.md']).toBe('A only\n'); }],
  ['a file typed over a folder', { base: (s) => put(s, 'd/f.md', 'base\n'), a: (s) => put(s, 'd/f.md', 'from A\n') },
    ({ b }) => { rm(b, 'd'); put(b, 'd', 'PRECIOUS typed\n'); },
    (_h, all) => { expect(all['d/f.md']).toBe('from A\n'); expect(copies(all, 'd')).toEqual(['PRECIOUS typed\n']); }],
  ['a file typed where only the other device has a folder', { a: (s) => put(s, 'sub/new.md', 'from A\n') },
    ({ b }) => { rm(b, 'sub'); put(b, 'sub', 'PRECIOUS typed\n'); },
    (_h, all) => { expect(all['sub/new.md']).toBe('from A\n'); expect(Object.values(all)).toContain('PRECIOUS typed\n'); }],
  ['a dangling link where a merged file was', { base: (s) => put(s, 'm.md', 'm\n'), a: (s) => put(s, 'm.md', 'from A\n') },
    ({ b }) => link(b, 'm.md', '/nonexistent/zz'),
    (_h, all) => { expect(all['m.md']).toBe('from A\n'); expect(copies(all, 'm')).toEqual([]); }],
  ['a dangling link arriving from the other device', { a: (s) => link(s, 'ln', 'missing-target') },
    () => {},
    (_h, all) => expect(all.ln).toBe('-> missing-target')],
  ['a folder swapped for a link to a folder outside', { base: (s) => put(s, 'd/f.md', 'base\n'), a: (s) => put(s, 'd/new.md', 'from A\n') },
    ({ b }) => { outside('new.md', 'from A\n'); outside('f.md', 'OUTSIDE\n'); link(b, 'd', path.join(tmp, 'outside')); },
    ({ bare }, all) => {
      expect(tree(path.join(tmp, 'outside'))).toEqual({ 'f.md': 'OUTSIDE\n', 'new.md': 'from A\n' });
      expect(all['d/new.md']).toBe('from A\n');
      expect(all['d/f.md']).toBe('base\n');
      expect(execFileSync('git', ['--git-dir', bare, 'log', '-p', '--all']).toString()).not.toContain('+OUTSIDE');
    }],
  ['a file swapped for a link to a file outside', { base: (s) => put(s, 'm.md', 'base\n'), a: (s) => put(s, 'm.md', 'from A\n') },
    ({ b }) => link(b, 'm.md', outside('secret', 'OUTSIDE-SECRET\n')),
    ({ bare }, all) => {
      expect(execFileSync('git', ['--git-dir', bare, 'log', '-p', '--all']).toString()).not.toContain('+OUTSIDE-SECRET');
      expect(fs.readFileSync(path.join(tmp, 'outside', 'secret'), 'utf8')).toBe('OUTSIDE-SECRET\n');
      expect(all['m.md']).toBe('from A\n');
    }],
  ['odd file names', { a: (s) => { for (const n of ['ta\tb.md', 'n\nl.md', 'q"u \'é.md', ':colon.md', 'f[1].md']) put(s, n, 'A\n'); } },
    ({ b }) => { put(b, 'ta\tb.md', 'typed\n'); put(b, ':colon.md', 'typed too\n'); },
    (_h, all) => { expect(copies(all, 'ta\tb')).toEqual(['typed\n']); expect(copies(all, ':colon')).toEqual(['typed too\n']); expect(all['n\nl.md']).toBe('A\n'); }],
  ['both sides renamed one file', { base: (s) => put(s, 'r.md', lines('r', 'r')), a: (s) => fs.renameSync(at(s, 'r.md'), at(s, 'ra.md')), b: (s) => fs.renameSync(at(s, 'r.md'), at(s, 'rb.md')) },
    () => {},
    (_h, all) => { expect(all['ra.md']).toBe(lines('r', 'r')); expect(copies(all, 'rb')).toEqual([lines('r', 'r')]); }],
  ['crash after the clash was resolved, before the commit', {},
    ({ b, git }) => { put(b, 'x (from B, 2026-01-01).md', 'from B\n'); git('checkout', '--theirs', '--', 'x.md'); git('add', '-A'); },
    (_h, all) => { expect(all['x (from B, 2026-01-01).md']).toBe('from B\n'); expect(Object.keys(all).filter((n) => n.split('(from').length > 2)).toEqual([]); }],
  ['killed before MERGE_HEAD was written', {},
    ({ b, gitDir, age }) => { put(b, 'x.md', 'typed\n'); fs.rmSync(path.join(gitDir, 'MERGE_HEAD')); age('index'); },
    (_h, all) => { expect(all['x.md']).toBe('from A\n'); expect(copies(all, 'x')).toContain('typed\n'); }],
  ['edits `git add`ed during the half merge', { base: (s) => put(s, 'v.md', 'base\n') },
    ({ b, git }) => { put(b, 'x.md', 'typed x\n'); put(b, 'v.md', 'typed v\n'); git('add', '--', 'x.md', 'v.md'); },
    (_h, all) => { expect(copies(all, 'x')).toContain('typed x\n'); expect(Object.values(all)).toContain('typed v\n'); }],
  ['an empty MERGE_HEAD after a power cut', {},
    ({ gitDir, age }) => { fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), ''); age('MERGE_HEAD'); },
    (_h, all) => { expect(all['x.md']).toBe('from A\n'); expect(copies(all, 'x')).toEqual(['from B\n']); }],
  ['no AUTO_MERGE (older git)', {},
    ({ b, gitDir }) => { fs.rmSync(path.join(gitDir, 'AUTO_MERGE'), { force: true }); put(b, 'x.md', 'typed\n'); },
    (_h, all) => { expect(all['x.md']).toBe('from A\n'); expect(copies(all, 'x')).toContain('typed\n'); }],
  ['a clock set back since the crash', {},
    ({ age }) => age('MERGE_HEAD', 30 * 24 * 60 * 60_000),
    (_h, all) => expect(all['x.md']).toBe('from A\n')],
  ['unrelated edits, deletions and secrets are left as they are', { base: (s) => { put(s, 'u.md', 'base\n'); put(s, 'gone.md', 'base\n'); commitAnyway(s, '.env', 'base\n'); }, a: (s) => commitAnyway(s, '.env', 'A=1\n') },
    ({ b }) => { put(b, 'u.md', 'days of work\n'); rm(b, 'gone.md'); put(b, '.env', 'B=2\n'); },
    ({ b }, all) => { expect(all['u.md']).toBe('days of work\n'); expect(all['gone.md']).toBeUndefined(); expect(read(b, '.env')).toBe('B=2\n'); expect(Object.keys(all).filter((n) => n.includes('env (from'))).toEqual([]); }],
];

describe('a leftover merge', () => {
  it.each(CASES)('%s', async (_name, setup, after, check) => {
    const h = await halfMerged(setup);
    after(h);
    check(h, await h.settle());
  });

  it('is left alone while recent, with or without MERGE_HEAD, and says so', async () => {
    const h = await halfMerged();
    h.age('MERGE_HEAD', 0);
    expect(await h.transport.pull(h.b)).toMatchObject({ waiting: true });
    expect(await h.transport.push(h.b, 'sync')).toMatchObject({ waiting: true, pushed: false });
    fs.rmSync(path.join(h.gitDir, 'MERGE_HEAD')); h.age('index', 0);
    expect(await h.transport.push(h.b, 'sync')).toMatchObject({ waiting: true });
    expect(read(h.b, 'x.md')).toContain('<<<<<<<');
  });

  it.each([
    ['a folder where a file has to be', (b: SyncSpace) => { rm(b, 'm.md'); put(b, 'm.md/inside.md', 'PRECIOUS\n'); }, 'm.md', 'm.md/inside.md'],
    ['an ignored file where a folder has to be', (b: SyncSpace) => { rm(b, 'd'); put(b, 'd', 'PRECIOUS\n'); fs.appendFileSync(at(b, '.youcoded/sync.git/info/exclude'), '/d\n'); }, 'd', 'd'],
    ['a folder where only the other device had a file', (b: SyncSpace) => { rm(b, 'new.md'); put(b, 'new.md/inside.md', 'PRECIOUS\n'); }, 'new.md', 'new.md/inside.md'],
  ])('%s: an error each time, nothing lost, clears once moved', async (_name, crash, named, kept) => {
    const h = await halfMerged({ base: (s) => { put(s, 'm.md', 'base\n'); put(s, 'd/f.md', 'base\n'); }, a: (s) => { put(s, 'm.md', 'from A\n'); put(s, 'd/f.md', 'from A\n'); put(s, 'new.md', 'A only\n'); } });
    crash(h.b);
    for (let i = 0; i < 2; i++) await expect(h.transport.pull(h.b)).rejects.toMatchObject({ message: expect.stringContaining(`move "${named}"`), syncErrorCode: 'merge-blocked' });
    expect(read(h.b, kept)).toBe('PRECIOUS\n');
    fs.renameSync(at(h.b, named), path.join(tmp, 'moved'));
    await h.settle();
  });

  it('without MERGE_HEAD, does not bring back a file the other device removed afterwards', async () => {
    const h = await halfMerged({ a: (s) => put(s, 'new.md', 'A only\n') });
    fs.rmSync(path.join(h.gitDir, 'MERGE_HEAD'));
    fs.rmSync(path.join(h.gitDir, 'AUTO_MERGE'), { force: true });
    h.age('index');
    rm(h.a, 'new.md');
    await h.transport.push(h.a, 'A changes its mind');
    expect((await h.settle())['new.md']).toBeUndefined();
  });

  // A real `git merge` is killed while it writes files: no MERGE_HEAD, no clashed entries, only the marker.
  it.runIf(process.platform === 'linux').each(['a1.md', 'm.md', 'z.md'])('git killed while writing %s: put back, then merged again', async (victim) => {
    const h = await devices();
    const files = ['a1.md', 'm.md', 'x.md', 'z.md'];
    for (const f of files) put(h.a, f, 'base\n');
    put(h.a, 'mine.md', 'base\n');
    await h.transport.push(h.a, 'base'); await h.transport.pull(h.b);
    for (const f of files) put(h.a, f, `A-${f}\n`);
    await h.transport.push(h.a, 'A');
    put(h.b, 'x.md', 'b\n'); put(h.b, 'mine.md', 'only B committed this\n');
    const killer = path.join(tmp, 'killer.sh');
    fs.writeFileSync(killer, '#!/bin/sh\np=$PPID; while [ "$(cat /proc/$p/comm)" != git ]; do p=$(awk \'{print $4}\' /proc/$p/stat); done; kill -9 $p\n', { mode: 0o755 });
    const attributes = path.join(h.gitDir, 'info', 'attributes');
    const real = (h.transport as any).git.bind(h.transport);
    const spy = vi.spyOn(h.transport as any, 'git').mockImplementation(async (...args: any[]) => {
      if (args[1][0] !== 'merge') return real(...args);
      const before = fs.readFileSync(attributes, 'utf8');
      fs.appendFileSync(attributes, `${victim} filter=k\n`);
      let signal: string | null = null;
      try { h.git('-c', `filter.k.smudge=${killer}`, '-c', 'filter.k.clean=cat', ...args[1]); } catch (e: any) { signal = e.signal; }
      fs.writeFileSync(attributes, before);
      expect(signal).toBe('SIGKILL');
      return { code: 1, stdout: '', stderr: 'killed', killed: true };
    });
    await expect(h.transport.pull(h.b)).rejects.toThrow('git was stopped');
    spy.mockRestore();
    expect(fs.existsSync(path.join(h.gitDir, 'MERGE_HEAD'))).toBe(false);
    expect(h.git('ls-files', '-u')).toBe('');
    expect(await h.transport.push(h.b, 'too soon')).toMatchObject({ waiting: true });
    put(h.b, 'mine.md', 'typed after the crash\n');
    for (const name of ['youcoded-merging', 'index']) h.age(name);
    if (fs.existsSync(path.join(h.gitDir, 'index.lock'))) h.age('index.lock');
    const all = await h.settle();
    for (const f of files) expect(all[f]).toBe(`A-${f}\n`);
    expect(all['mine.md']).toBe('typed after the crash\n');
    expect(copies(all, 'mine')).toEqual([]);
    expect(copies(all, 'x')).toContain('b\n');
  });

  it('with an empty MERGE_HEAD, the marker names the other side even after it has moved on', async () => {
    const h = await halfMerged({ a: (s) => put(s, 'new.md', 'A only\n') });
    h.mark();
    fs.writeFileSync(path.join(h.gitDir, 'MERGE_HEAD'), ''); h.age('MERGE_HEAD');
    fs.rmSync(path.join(h.gitDir, 'AUTO_MERGE'), { force: true });
    rm(h.a, 'new.md');
    await h.transport.push(h.a, 'A changes its mind');
    h.git('fetch', '-q', 'origin');
    expect((await h.settle())['new.md']).toBeUndefined();
  });

  it('leaves no marker after a merge that finishes or never starts', async () => {
    const h = await devices();
    put(h.a, 'x.md', 'base\n'); await h.transport.push(h.a, 'base'); await h.transport.pull(h.b);
    put(h.a, 'y.md', 'clean\n'); await h.transport.push(h.a, 'A');
    put(h.b, 'z.md', 'b\n'); await h.transport.pull(h.b);
    expect(fs.existsSync(h.marker)).toBe(false);
    put(h.a, 'x.md', 'from A\n'); await h.transport.push(h.a, 'A2');
    put(h.b, 'x.md', 'from B\n'); await h.transport.pull(h.b);
    expect(fs.existsSync(h.marker)).toBe(false);
    put(h.a, 'x.md', 'again\n'); await h.transport.push(h.a, 'A3');
    const real = (h.transport as any).git.bind(h.transport);
    vi.spyOn(h.transport as any, 'git').mockImplementation(async (...args: any[]) =>
      args[1][0] === 'merge' && args[1][1] === '--no-edit' ? { code: 2, stdout: '', stderr: 'refused' }
        : args[1][0] === 'commit' && args[1][1] === '--no-edit' ? { code: 1, stdout: 'nothing to commit', stderr: '' } : real(...args));
    await expect(h.transport.pull(h.b)).rejects.toThrow('could not complete');
    expect(fs.existsSync(h.marker)).toBe(false);
  });

  it('drops a snapshot older than thirty days', async () => {
    const h = await halfMerged();
    const old = 'refs/youcoded/leftover/1000000000000';
    h.git('update-ref', old, 'HEAD');
    await h.transport.pull(h.b);
    expect(h.snapshots()).toHaveLength(1);
    expect(h.snapshots()).not.toContain(old);
  });

  it('keeps the whole folder under a ref that is never sent, five at most', async () => {
    const h = await halfMerged({ base: (s) => put(s, 'm.md', 'base\n'), a: (s) => put(s, 'm.md', 'from A\n') });
    const real = (h.transport as any).git.bind(h.transport);
    const spy = vi.spyOn(h.transport as any, 'git').mockImplementation(async (...args: any[]) => {
      if (args[1][0] === 'restore') throw new Error('power cut');
      return real(...args);
    });
    for (let i = 0; i < 7; i++) {
      put(h.b, 'm.md', `try ${i}\n`);
      await expect(h.transport.pull(h.b)).rejects.toThrow('power cut');
    }
    expect(h.snapshots()).toHaveLength(5);
    expect(h.git('show', `${h.snapshots()[4]}:m.md`)).toBe('try 6\n');
    expect(h.git('show', `${h.snapshots()[0]}:m.md`)).toBe('try 2\n');
    // Retries with nothing new typed stop adding snapshots, so older ones are not pushed out.
    await expect(h.transport.pull(h.b)).rejects.toThrow('power cut');
    const settled = h.snapshots();
    await expect(h.transport.pull(h.b)).rejects.toThrow('power cut');
    expect(h.snapshots()).toEqual(settled);
    spy.mockRestore();
    await h.settle();
    expect(execFileSync('git', ['--git-dir', h.bare, 'for-each-ref', '--format=%(refname)']).toString()).toBe('refs/heads/main\n');
  });

  it('changes nothing when the snapshot cannot be made', async () => {
    const h = await halfMerged();
    const real = (h.transport as any).git.bind(h.transport);
    vi.spyOn(h.transport as any, 'git').mockImplementation(async (...args: any[]) =>
      args[1][0] === 'write-tree' ? { code: 1, stdout: '', stderr: 'disk full' } : real(...args));
    await expect(h.transport.pull(h.b)).rejects.toThrow('disk full');
    expect(read(h.b, 'x.md')).toContain('<<<<<<<');
    expect(h.leftover()).toBe(true);
  });

  it('can be run again after stopping at any step, without a second copy', async () => {
    const h = await halfMerged();
    put(h.b, 'x.md', 'typed\n');
    const real = (h.transport as any).git.bind(h.transport);
    for (const stopAt of ['checkout-index', 'restore', 'reset']) {
      const spy = vi.spyOn(h.transport as any, 'git').mockImplementation(async (...args: any[]) => {
        if (args[1][0] === stopAt) throw new Error('power cut');
        return real(...args);
      });
      await expect(h.transport.pull(h.b)).rejects.toThrow('power cut');
      spy.mockRestore();
    }
    expect(copies(await h.settle(), 'x').filter((t) => t === 'typed\n')).toEqual(['typed\n']);
  });

  it('a lock another git holds is an error that a retry clears', async () => {
    const h = await halfMerged();
    const lock = path.join(h.gitDir, 'index.lock');
    fs.writeFileSync(lock, '');
    await expect(h.transport.pull(h.b)).rejects.toThrow('index.lock');
    fs.rmSync(lock);
    expect(copies(await h.settle(), 'x')).toEqual(['from B\n']);
  });

  it('leaves an excluded over-size file out of the snapshot and on disk', async () => {
    const h = await halfMerged({ maxFileBytes: 1000 });
    put(h.b, 'big.bin', 'z'.repeat(5000));
    fs.appendFileSync(path.join(h.gitDir, 'info', 'exclude'), '/big.bin\n');
    await h.transport.pull(h.b);
    expect(h.git('ls-tree', '-r', '--name-only', h.snapshots()[0])).not.toContain('big.bin');
    expect(read(h.b, 'big.bin')).toHaveLength(5000);
  });

  it.each([
    ['both moved its pointer', (s: SyncSpace) => repoCommit(s, 'mine')],
    ['only the other device moved it', undefined],
  ])('a nested project, %s: never written to, and sync goes on', async (_name, onB) => {
    const h = await halfMerged({ base: (s) => repoCommit(s, 'one'), a: (s) => repoCommit(s, 'two'),
      b: (s) => { execFileSync('git', ['clone', '-q', path.join(tmp, 'a', 'proj'), at(s, 'proj')]); execFileSync('git', ['reset', '-q', '--hard', 'HEAD~1'], { cwd: at(s, 'proj') }); onB?.(s); } });
    const before = repoHead(h.b);
    await h.settle();
    expect(repoHead(h.b)).toBe(before);
    expect(h.git('ls-tree', 'HEAD', 'proj')).toContain(before);
  });
});
