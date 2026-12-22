// A sync merge left half done (crash, failed abort) is undone without losing anything a person typed since.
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

const put = (s: SyncSpace, rel: string, text: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(s.root, rel)), { recursive: true });
  fs.writeFileSync(path.join(s.root, rel), text);
};
const tree = (dir: string, base = dir): Record<string, string> => Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  if (e.name === '.youcoded') return [];
  const full = path.join(dir, e.name);
  return e.isDirectory() ? Object.entries(tree(full, base)) : [[path.relative(base, full), fs.readFileSync(full, 'latin1')]];
}));
const lines = (first: string, last: string) => [first, ...Array.from({ length: 10 }, (_, i) => `line ${i}`), last, ''].join('\n');
const transcript = 'transcripts/chat.jsonl';

/** Both devices share a base, then each changes it; B's merge of A's push stops half way, long ago. */
async function halfMerged() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-leftover-'));
  const bare = path.join(tmp, 'remote.git');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
  const transport = new GitTransport({ deviceName: 'B' });
  const device = async (name: string) => {
    const s: SyncSpace = { id: 'personal', kind: 'personal', root: path.join(tmp, name) };
    fs.mkdirSync(s.root);
    await transport.init(s); await transport.setRemote(s, bare);
    return s;
  };
  const a = await device('a'); const b = await device('b');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    { cwd: b.root, env: { ...process.env, GIT_DIR: path.join(b.root, '.youcoded', 'sync.git'), GIT_WORK_TREE: b.root }, stdio: 'pipe' }).toString();
  for (const [rel, text] of [['notes.md', 'base\n'], ['merged.md', lines('top', 'bottom')], ['del.md', 'base\n'], ['their-del.md', 'base\n'], ['old-name.md', lines('r', 'r')], ['run.sh', 'echo\n'], [transcript, 'start\n']]) put(a, rel, text);
  put(a, 'pic.bin', Buffer.from([0, 1, 2]));
  await transport.push(a, 'base'); await transport.pull(b);

  put(a, 'notes.md', 'from A\n'); put(a, 'merged.md', lines('top from A', 'bottom'));
  fs.rmSync(path.join(a.root, 'del.md')); fs.rmSync(path.join(a.root, 'their-del.md'));
  put(a, 'both.md', 'added by A\n'); put(a, 'only-a.md', 'A only\n');
  fs.renameSync(path.join(a.root, 'old-name.md'), path.join(a.root, 'new-name.md'));
  fs.chmodSync(path.join(a.root, 'run.sh'), 0o755);
  put(a, 'pic.bin', Buffer.from([0, 9, 9])); put(a, transcript, 'start\nturn from A\n');
  await transport.push(a, 'A');

  put(b, 'notes.md', 'from B\n'); put(b, 'merged.md', lines('top', 'bottom from B'));
  put(b, 'del.md', 'changed by B\n'); put(b, 'both.md', 'added by B\n');
  put(b, 'pic.bin', Buffer.from([0, 7, 7])); put(b, transcript, 'start\nturn from B\n');
  git('add', '-A'); git('commit', '-qm', 'B'); git('fetch', '-q', 'origin');
  expect(() => git('merge', '--no-edit', 'origin/main')).toThrow();
  const mergeHead = path.join(b.root, '.youcoded', 'sync.git', 'MERGE_HEAD');
  const old = new Date(Date.now() - 3 * 24 * 60 * 60_000);
  fs.utimesSync(mergeHead, old, old);

  /** The next sync cycles on both devices. */
  const settle = async () => {
    await transport.pull(b); await transport.push(b, 'B again'); await transport.pull(a);
    expect(fs.existsSync(mergeHead)).toBe(false);
    expect(tree(a.root)).toEqual(tree(b.root));
    const all = tree(a.root);
    // Conflict markers never reach a file under its own name; a kept copy may hold what the person saved.
    for (const [name, text] of Object.entries(all)) if (!name.includes('(from ')) expect(text).not.toMatch(/^(<<<<<<<|>>>>>>>)/m);
    return all;
  };
  return { a, b, git, transport, settle };
}
const copies = (all: Record<string, string>, stem: string) => Object.entries(all).filter(([n]) => n.startsWith(`${stem} (from `)).map(([, t]) => t).sort();

/** What an undisturbed sync of these changes ends with: the other side canonical, ours kept once per clash. */
function expectClean(all: Record<string, string>) {
  expect(all['notes.md']).toBe('from A\n');
  expect(all['merged.md']).toBe(lines('top from A', 'bottom from B'));
  expect(all['only-a.md']).toBe('A only\n');
  expect(all['their-del.md']).toBeUndefined();
  expect(all['old-name.md']).toBeUndefined();
  expect(all['new-name.md']).toBe(lines('r', 'r'));
  expect(all[transcript]).toBe('start\nturn from A\n');
  expect(copies(all, 'transcripts/chat')).toEqual(['start\nturn from B\n']);
  expect(copies(all, 'del')).toEqual(['changed by B\n']);
  expect(copies(all, 'only-a')).toEqual([]);
}

describe('a leftover merge', () => {
  it('with nothing edited since: no extra copy, and both devices end the same', async () => {
    const { b, settle } = await halfMerged();
    const all = await settle();
    expectClean(all);
    expect(copies(all, 'notes')).toEqual(['from B\n']);
    expect(copies(all, 'merged')).toEqual([]);
    expect(copies(all, 'pic')).toHaveLength(1);
    expect(fs.statSync(path.join(b.root, 'run.sh')).mode & 0o111).toBe(process.platform === 'win32' ? 0 : 0o111);
  });

  it('keeps words typed into a conflicted file, a merged one and a file only the other side had', async () => {
    const { b, settle } = await halfMerged();
    fs.appendFileSync(path.join(b.root, 'notes.md'), 'typed after the crash\n');
    fs.appendFileSync(path.join(b.root, 'merged.md'), 'also typed\n');
    fs.appendFileSync(path.join(b.root, 'only-a.md'), 'typed here too\n');
    put(b, 'pic.bin', Buffer.from([5, 5, 5]));
    put(b, 'unrelated.md', 'untouched by the merge\n');
    const all = await settle();
    expect(copies(all, 'notes').join('')).toContain('typed after the crash');
    expect(copies(all, 'merged').join('')).toContain('also typed');
    expect(copies(all, 'only-a')).toEqual(['A only\ntyped here too\n']);
    expect(copies(all, 'pic')).toContain(Buffer.from([5, 5, 5]).toString('latin1'));
    expect(all['unrelated.md']).toBe('untouched by the merge\n');
    expect(all['merged.md']).toBe(lines('top from A', 'bottom from B'));
  });

  it('does not bring back a file the other device removed afterwards', async () => {
    const { a, transport, settle } = await halfMerged();
    fs.rmSync(path.join(a.root, 'only-a.md')); put(a, 'merged.md', lines('top', 'bottom'));
    await transport.push(a, 'A changes its mind');
    const all = await settle();
    expect(all['only-a.md']).toBeUndefined();
    expect(all['merged.md']).toBe(lines('top', 'bottom from B'));
  });

  it('can be run again after stopping in the middle of the undo', async () => {
    const { b, transport, settle } = await halfMerged();
    fs.appendFileSync(path.join(b.root, 'notes.md'), 'typed after the crash\n');
    const real = (transport as any).git.bind(transport);
    for (const stopAt of ['checkout', 'reset']) {
      const spy = vi.spyOn(transport as any, 'git').mockImplementation(async (...args: any[]) => {
        if (args[1][0] === stopAt) throw new Error('power cut');
        return real(...args);
      });
      await expect(transport.pull(b)).rejects.toThrow('power cut');
      spy.mockRestore();
    }
    const all = await settle();
    expectClean(all);
    expect(copies(all, 'notes').join('')).toContain('typed after the crash');
  });

  it('with some paths already resolved by the interrupted sync', async () => {
    const { b, git, settle } = await halfMerged();
    put(b, 'notes (from B, 2026-01-01).md', 'from B\n');
    git('checkout', '--theirs', '--', 'notes.md'); git('add', '--', 'notes.md', 'notes (from B, 2026-01-01).md');
    const all = await settle();
    expectClean(all);
    expect(copies(all, 'notes')).toContain('from B\n');
  });
});
