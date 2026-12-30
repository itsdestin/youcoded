// What cannot be read or replaced here waits on its own: everything else travels, nothing is taken for deleted, and each waiting path is in the saved "not syncing" list with a reason until it clears.
// Also the two protections the older sync has: a file kept only on this computer is never replaced, and names that differ only in capitals are one file.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';

// Windows has no permission bits a test can set (and the administrator ignores them), so nothing here becomes unreadable there
const canBlock = process.platform !== 'win32' && process.getuid?.() !== 0;

async function pair(opts: ConstructorParameters<typeof FilesWorld>[1] = {}): Promise<FilesWorld> {
  const w = new FilesWorld(['A', 'B'], opts); await w.device('A'); await w.device('B');
  w.write('A', 'start.txt', 's\n'); await settle(w);
  return w;
}
const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 40 })).not.toBeNull(); };
const at = (w: FilesWorld, n: string, f: string): string => path.join(w.devs.get(n)!.root, f);
const left = async (w: FilesWorld, n: string): Promise<Array<{ path: string; why: string }>> => (await w.devs.get(n)!.project.status()).leftOut;
async function othersTravel(w: FilesWorld, tag: string): Promise<void> {
  w.write('A', `from-a-${tag}.txt`, 'a\n'); w.write('B', `from-b-${tag}.txt`, 'b\n'); await settle(w);
  expect(w.read('B', `from-a-${tag}.txt`)).toBe('a\n'); expect(w.read('A', `from-b-${tag}.txt`)).toBe('b\n');
}

describe('a file that cannot be read', () => {
  it.skipIf(!canBlock)('a changed file and a new one: the rest is sent, neither is taken for deleted, and both are listed until they can be read', async () => {
    const w = await pair();
    w.write('A', 'locked.txt', 'v1\n'); await settle(w);
    w.write('A', 'locked.txt', 'v2\n'); w.write('A', 'new.txt', 'new\n');
    fs.chmodSync(at(w, 'A', 'locked.txt'), 0); fs.chmodSync(at(w, 'A', 'new.txt'), 0);
    try {
      await othersTravel(w, '1');
      expect(w.read('B', 'locked.txt')).toBe('v1\n'); expect(w.read('B', 'new.txt')).toBeNull();
      expect(await left(w, 'A')).toEqual([{ path: 'locked.txt', why: 'unreadable' }, { path: 'new.txt', why: 'unreadable' }]);
    } finally { fs.chmodSync(at(w, 'A', 'locked.txt'), 0o644); fs.chmodSync(at(w, 'A', 'new.txt'), 0o644); }
    await settle(w);
    expect(w.read('B', 'locked.txt')).toBe('v2\n'); expect(w.read('B', 'new.txt')).toBe('new\n'); expect(await left(w, 'A')).toEqual([]);
  }, 300_000);

  it.skipIf(!canBlock)('the other device changes and deletes a file that cannot be read here: it is left as it is, and the rest arrives', async () => {
    const w = await pair();
    w.write('A', 'changed.txt', 'v1\n'); w.write('A', 'gone.txt', 'v1\n'); await settle(w);
    fs.chmodSync(at(w, 'A', 'changed.txt'), 0); fs.chmodSync(at(w, 'A', 'gone.txt'), 0);
    try {
      w.write('B', 'changed.txt', 'from B\n'); w.rm('B', 'gone.txt'); await settle(w);
      await othersTravel(w, '2');
      expect(await left(w, 'A')).toContainEqual({ path: 'changed.txt', why: 'unreadable' });
      expect(fs.existsSync(at(w, 'A', 'gone.txt'))).toBe(true);
    } finally { fs.chmodSync(at(w, 'A', 'changed.txt'), 0o644); if (fs.existsSync(at(w, 'A', 'gone.txt'))) fs.chmodSync(at(w, 'A', 'gone.txt'), 0o644); }
    await settle(w);
    expect(w.read('A', 'changed.txt')).toBe('from B\n');
  }, 300_000);

  it.skipIf(!canBlock)('a folder that cannot be opened, holding most of the project: nothing is deleted anywhere and the rest still travels', async () => {
    const w = await pair();
    for (let i = 0; i < 30; i++) w.write('A', `d/${i}.txt`, `${i}\n`); await settle(w);
    w.write('A', 'fresh/in.txt', 'x\n');
    fs.chmodSync(at(w, 'A', 'd'), 0); fs.chmodSync(at(w, 'A', 'fresh'), 0);
    try {
      await othersTravel(w, '3');
      expect(w.read('B', 'd/29.txt')).toBe('29\n');
      const listed = (await left(w, 'A')).filter((l) => l.why === 'unreadable').map((l) => l.path);
      expect(listed).toContain('fresh'); expect(listed.some((p) => p === 'd' || p.startsWith('d/'))).toBe(true);
    } finally { fs.chmodSync(at(w, 'A', 'd'), 0o755); fs.chmodSync(at(w, 'A', 'fresh'), 0o755); }
    await settle(w);
    expect(w.read('B', 'fresh/in.txt')).toBe('x\n'); expect(w.read('B', 'd/0.txt')).toBe('0\n'); expect(await left(w, 'A')).toEqual([]);
  }, 300_000);
});

describe('the saved list of what is not syncing', () => {
  it.skipIf(!canBlock)('a file behind a shortcut and one in a folder that may not be written are listed with why, and leave when they clear', async () => {
    const w = await pair();
    w.write('A', 'ro/one.txt', '1\n'); await settle(w);
    const out = fs.mkdtempSync(path.join(path.dirname(w.devs.get('A')!.root), 'out-'));
    fs.symlinkSync(out, at(w, 'A', 'sh')); await settle(w);
    fs.chmodSync(at(w, 'A', 'ro'), 0o555);
    try {
      w.write('B', 'sh/in.txt', 'x\n'); w.write('B', 'ro/two.txt', '2\n'); await settle(w);
      const listed = await left(w, 'A');
      expect(listed).toContainEqual({ path: 'sh', why: 'link' });
      expect(listed).toContainEqual({ path: 'sh/in.txt', why: 'blocked' });
      expect(listed).toContainEqual({ path: 'ro/two.txt', why: 'unwritable' });
      const saved = JSON.parse(fs.readFileSync(at(w, 'A', '.youcoded/mesh-files/state.json'), 'utf8')).leftOut;
      expect(saved).toEqual(listed);
    } finally { fs.chmodSync(at(w, 'A', 'ro'), 0o755); }
    fs.rmSync(at(w, 'A', 'sh')); await settle(w);
    expect(await left(w, 'A')).toEqual([]);
  }, 300_000);
});

describe('a file kept only on this computer is never replaced', () => {
  it('a folder coming where an ignored file stands: it stays, what was to go in the folder waits and is listed', async () => {
    const w = await pair();
    w.write('B', 'notes/in.txt', 'from B\n'); w.write('A', '.gitignore', 'notes\n'); w.write('A', 'notes', 'only here\n');
    await settle(w);
    await othersTravel(w, '4');
    expect(w.read('A', 'notes')).toBe('only here\n'); expect(w.read('B', 'notes/in.txt')).toBe('from B\n');
    expect(await left(w, 'A')).toContainEqual({ path: 'notes/in.txt', why: 'blocked' });
  }, 300_000);

  it('a file coming at its name: it stays where it is', async () => {
    const w = await pair();
    w.write('B', 'keep.log', 'theirs\n'); w.write('A', '.gitignore', 'keep.log\n');
    w.write('A', 'keep.log', 'only here\n');
    await settle(w);
    await othersTravel(w, '5');
    expect(w.read('A', 'keep.log')).toBe('only here\n');
  }, 300_000);
});

describe('names that differ only in capitals are one file', () => {
  // A KNOWN LIMIT on a disk that takes the two spellings for one (Windows, Mac): git there keeps the old spelling when only the capitals change,
  // so the other device keeps it too. The text still arrives and there is one file on each.
  const DISK_FOLDS = process.platform === 'win32' || process.platform === 'darwin' || !!process.env.CF;
  it('the other device renames notes to Notes (capitals only): one file, newest words, no copy', async () => {
    const w = await pair({ foldsNames: true });
    const notes = (n: string): string[] => w.files(n).filter((f) => /notes/i.test(f));
    w.write('A', 'notes.txt', 'n\n'); await settle(w);
    // in two steps: a test disk on Linux ignores a rename that changes only the capitals
    fs.renameSync(at(w, 'B', 'notes.txt'), at(w, 'B', 'n.tmp')); fs.renameSync(at(w, 'B', 'n.tmp'), at(w, 'B', 'Notes.txt'));
    w.write('B', 'Notes.txt', 'n2\n'); await settle(w);
    const onA = DISK_FOLDS ? 'notes.txt' : 'Notes.txt';
    expect(notes('A')).toEqual([onA]); expect(w.read('A', onA)).toBe('n2\n');
    expect(notes('B')).toEqual(['Notes.txt']); expect(w.read('B', 'Notes.txt')).toBe('n2\n');
    w.write('A', onA, 'n3\n'); await settle(w);
    expect(notes('A')).toHaveLength(1); expect(notes('B')).toHaveLength(1); expect(w.read('B', notes('B')[0])).toBe('n3\n');
  }, 300_000);
});
