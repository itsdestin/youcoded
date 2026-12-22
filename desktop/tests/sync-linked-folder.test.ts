// How sync treats a folder or file that was replaced by a link: the link itself is what syncs.
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { GitTransport } from '../src/main/sync-spaces/git-transport';
import type { SyncSpace } from '../src/main/sync-spaces/types';

vi.setConfig({ testTimeout: 120_000 });
let tmp = '';
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const at = (s: SyncSpace, rel: string) => path.join(s.root, rel);
const put = (s: SyncSpace, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(at(s, rel)), { recursive: true });
  fs.writeFileSync(at(s, rel), text);
};
/** Every synced path: a file's text, a link's target. */
const tree = (dir: string, base = dir): Record<string, string> => Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(dir, e.name);
  const rel = path.relative(base, full);
  if (e.name === '.youcoded') return [];
  if (e.isSymbolicLink()) return [[rel, `-> ${fs.readlinkSync(full)}`]];
  return e.isDirectory() ? Object.entries(tree(full, base)) : [[rel, fs.readFileSync(full, 'utf8')]];
}));
const OUTSIDE = { 'f.md': 'OUTSIDE-f\n', 'new.md': 'OUTSIDE-new\n' };

async function devices() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-linked-'));
  const bare = path.join(tmp, 'remote.git');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(outside);
  for (const [n, t] of Object.entries(OUTSIDE)) fs.writeFileSync(path.join(outside, n), t);
  const transports = new Map<SyncSpace, GitTransport>();
  const device = async (name: string) => {
    const s: SyncSpace = { id: 'personal', kind: 'personal', root: path.join(tmp, name.toLowerCase()) };
    fs.mkdirSync(s.root);
    const t = new GitTransport({ deviceName: name });
    await t.init(s); await t.setRemote(s, bare);
    transports.set(s, t);
    return s;
  };
  const a = await device('A'); const b = await device('B');
  const sync = async (s: SyncSpace) => { const t = transports.get(s)!; await t.pull(s); await t.push(s, 'sync'); };
  put(a, 'd/f.md', 'base\n');
  await sync(a); await sync(b);
  const swap = (s: SyncSpace, rel: string, target: string) => { fs.rmSync(at(s, rel), { recursive: true, force: true }); fs.symlinkSync(target, at(s, rel)); };
  /** Both devices sync until quiet; then nothing outside was touched or sent. */
  const settle = async (first: SyncSpace, second: SyncSpace) => {
    for (let i = 0; i < 2; i++) { await sync(first); await sync(second); }
    await sync(first);
    expect(tree(outside)).toEqual(OUTSIDE);
    expect(execFileSync('git', ['--git-dir', bare, 'log', '-p', '--all']).toString()).not.toContain('OUTSIDE-');
    return { a: tree(a.root), b: tree(b.root) };
  };
  return { a, b, bare, outside, sync, swap, settle, transports };
}

describe('a linked folder', () => {
  it.each([['changes a file in it', 'd/f.md'], ['adds a file to it', 'd/new.md']])(
    'linked here while the other device %s', async (_name, rel) => {
      const h = await devices();
      h.swap(h.b, 'd', h.outside);
      put(h.a, rel, 'from A\n');
      await h.sync(h.a);
      const end = await h.settle(h.b, h.a);
      expect(end.a).toEqual(end.b);
      expect(end.a[rel]).toBe('from A\n');
      const kept = Object.entries(end.a).filter(([n]) => n.startsWith('d (from B, ')).map(([, t]) => t);
      expect(kept).toEqual([`-> ${h.outside}`]); // still a link, under a readable name
    });

  it.each([['changed a file in it', 'd/f.md'], ['added a file to it', 'd/new.md'], ['did nothing', null]])(
    'linked on the other device while this one %s', async (_name, rel) => {
      const h = await devices();
      h.swap(h.a, 'd', h.outside);
      await h.sync(h.a);
      if (rel) put(h.b, rel, 'from B\n');
      const end = await h.settle(h.b, h.a);
      expect(end.a).toEqual(end.b);
      if (rel) expect(Object.values(end.a)).toContain('from B\n');
      // The link is carried too: under its own name, or a copy name when this device's folder keeps that name.
      const links = Object.entries(end.a).filter(([, t]) => t === `-> ${h.outside}`).map(([n]) => n);
      expect(links).toHaveLength(1);
      expect(links[0]).toMatch(rel === 'd/new.md' ? /^d \(from A, [\d-]+\)$/ : rel ? /^d \(from A, [\d-]+\)$/ : /^d$/);
    });

  // A person's own name may end the way git's renames do: it is never cut.
  it.each(['notes~HEAD', 'notes~origin_main'])('a clash in a file really called %s keeps the whole name on the copy', async (name) => {
    const h = await devices();
    put(h.a, 'notes', 'n\n'); put(h.a, name, 'base\n');
    await h.sync(h.a); await h.sync(h.b);
    put(h.a, name, 'from A\n'); put(h.b, name, 'from B\n');
    await h.sync(h.a); await h.sync(h.b);
    const end = tree(h.b.root);
    expect(end[name]).toBe('from A\n');
    expect(Object.entries(end).filter(([n]) => n.startsWith(`${name} (from B, `)).map(([, t]) => t)).toEqual(['from B\n']);
  });

  it.each([['its own text', 'from B\n'], ['the same text as what the link points at', OUTSIDE['f.md']]])(
    'a link arriving where this device keeps an unsynced file with %s: the file is kept beside it', async (_name, mine) => {
    const h = await devices();
    const target = path.join(h.outside, 'f.md');
    fs.appendFileSync(at(h.b, '.youcoded/sync.git/info/exclude'), '/kept\n');
    put(h.b, 'kept', mine);
    fs.symlinkSync(target, at(h.a, 'kept'));
    await h.sync(h.a);
    await h.sync(h.b);
    const end = tree(h.b.root);
    expect(end.kept).toBe(`-> ${target}`);
    expect(Object.entries(end).filter(([n]) => n.startsWith('kept (from ')).map(([, t]) => t)).toEqual([mine]);
    expect(tree(h.outside)).toEqual(OUTSIDE);
  });

  it('a link arriving at a private file\'s name: nothing is written through it', async () => {
    const h = await devices();
    const target = path.join(h.outside, 'f.md');
    put(h.b, '.env', 'B=1\n');
    fs.symlinkSync(target, at(h.a, '.env'));
    const env = { ...process.env, GIT_DIR: at(h.a, '.youcoded/sync.git'), GIT_WORK_TREE: h.a.root };
    for (const args of [['add', '-f', '.env'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'old']]) execFileSync('git', args, { cwd: h.a.root, env });
    await h.sync(h.a);
    await h.sync(h.b);
    expect(tree(h.outside)).toEqual(OUTSIDE);
    expect(tree(h.b.root)['.env']).toBe('B=1\n');
  });

  it('after a repair, keeps the link and reads nothing behind it', async () => {
    const h = await devices();
    h.swap(h.b, 'd', h.outside);
    put(h.b, 'x.md', 'x\n');
    const t = h.transports.get(h.b)!;
    expect(await (t as any).adoptTreeKeepingLocal(h.b)).toEqual([]);
    expect(tree(h.b.root).d).toBe(`-> ${h.outside}`);
    fs.rmSync(at(h.b, 'd'));
    fs.mkdirSync(at(h.b, 'd'));
    h.swap(h.b, 'd/f.md', path.join(h.outside, 'f.md'));
    expect(await (t as any).adoptTreeKeepingLocal(h.b)).toEqual([]);
    expect(tree(h.outside)).toEqual(OUTSIDE);
  });
});
