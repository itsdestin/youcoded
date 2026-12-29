// A device leaves a folder alone while it is its own repository or a shortcut. What was deleted elsewhere meanwhile must still be deleted once the folder is ordinary again.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';

const KINDS = ['its own repository', 'a shortcut'] as const;

async function pair(kind: (typeof KINDS)[number]) {
  const trashed: string[] = [];
  const w = new FilesWorld(['A', 'B'], { extra: { trash: async (p: string) => { trashed.push(path.basename(p)); fs.rmSync(p); } } }); await w.all();
  const settle = async (): Promise<void> => { await w.quiesce({ cap: 40 }); await w.quiesce({ cap: 40 }); };
  w.write('A', 'a/gone.txt', 'one\n'); w.write('A', 'a/keep.txt', 'k\n'); await settle();
  const root = w.devs.get('B')!.root; const dir = path.join(root, 'a'); const aside = `${root}-aside`;
  if (kind === 'its own repository') execFileSync('git', ['init', '-q', dir]);
  else { fs.renameSync(dir, aside); fs.mkdirSync(`${aside}-empty`); fs.symlinkSync(`${aside}-empty`, dir, 'junction'); }
  const clear = async (): Promise<void> => {
    if (kind === 'its own repository') fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
    else { fs.unlinkSync(dir); fs.renameSync(aside, dir); }
    await settle();
  };
  const old = (): string => path.join(kind === 'a shortcut' ? aside : dir, 'gone.txt');
  return { w, settle, clear, old, trashed };
}

describe.each(KINDS)('deleted while the folder here was %s', (kind) => {
  it('stays deleted everywhere, and the old copy here goes to the trash', async () => {
    const t = await pair(kind);
    t.w.rm('A', 'a/gone.txt'); await t.settle();
    expect(t.w.read('A', 'a/gone.txt')).toBeNull();
    expect(fs.existsSync(t.old())).toBe(true);               // left alone for as long as the folder is
    await t.w.device('B'); await t.settle();                 // remembered through a restart
    await t.clear();
    expect([t.w.read('A', 'a/gone.txt'), t.w.read('B', 'a/gone.txt')]).toEqual([null, null]);
    expect(t.trashed).toEqual(['gone.txt']);
    expect([t.w.read('A', 'a/keep.txt'), t.w.read('B', 'a/keep.txt')]).toEqual(['k\n', 'k\n']);
  }, 300_000);

  it('a copy changed here meanwhile stays, and goes back to the others', async () => {
    const t = await pair(kind);
    t.w.rm('A', 'a/gone.txt'); await t.settle();
    fs.writeFileSync(t.old(), 'edited here\n');
    await t.clear();
    expect([t.w.read('A', 'a/gone.txt'), t.w.read('B', 'a/gone.txt')]).toEqual(['edited here\n', 'edited here\n']);
    expect(t.trashed).toEqual([]);
  }, 300_000);

  it('made again elsewhere meanwhile: the new one replaces the old copy here, with no second version', async () => {
    const t = await pair(kind);
    t.w.rm('A', 'a/gone.txt'); await t.settle();
    t.w.write('A', 'a/gone.txt', 'made again\n'); await t.settle();
    await t.clear();
    expect([t.w.read('A', 'a/gone.txt'), t.w.read('B', 'a/gone.txt')]).toEqual(['made again\n', 'made again\n']);
    expect(t.w.files('A')).toEqual(['a/gone.txt', 'a/keep.txt']);
    expect(t.w.files('B')).toEqual(t.w.files('A'));
  }, 300_000);
});

// The moments another program (an open document, a virus scanner) can hold the file just as the deletion arrives
it.each(['cannot be moved', 'cannot be opened', 'is locked between the look and the comparison'])('a file that %s when the deletion arrives is deleted once it is free, also after a restart', async (moment) => {
  const w = new FilesWorld(['A', 'B']); await w.all();
  const settle = async (): Promise<void> => { await w.quiesce({ cap: 40 }); await w.quiesce({ cap: 40 }); };
  w.write('A', 'gone.txt', 'one\n'); w.write('A', 'keep.txt', 'k\n'); await settle();
  const file = path.join(w.devs.get('B')!.root, 'gone.txt'); let locked = true; let hit = 0;
  const busy = (): never => { hit++; throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); };
  const rename = fs.promises.rename.bind(fs.promises); const open = fs.promises.open.bind(fs.promises);
  if (moment === 'cannot be moved') vi.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => (locked && a === file ? busy() : rename(a, b)));
  else if (moment === 'cannot be opened') vi.spyOn(fs.promises, 'open').mockImplementation(async (p, ...rest) => (locked && p === file ? busy() : open(p, ...rest)));
  else {
    const project = w.devs.get('B')!.project as unknown as { fileIs(rel: string, oid: string): Promise<boolean> }; const fileIs = project.fileIs.bind(project);
    vi.spyOn(project, 'fileIs').mockImplementation(async (rel, oid) => (locked && rel === 'gone.txt' ? busy() : fileIs(rel, oid)));
  }
  try {
    w.rm('A', 'gone.txt'); await settle();
    expect(hit).toBeGreaterThan(0);
    expect([w.read('A', 'gone.txt'), fs.existsSync(file)]).toEqual([null, true]);
    locked = false; vi.restoreAllMocks();
    await w.device('B'); await settle();
  } finally { vi.restoreAllMocks(); }
  expect([w.read('A', 'gone.txt'), w.read('B', 'gone.txt'), w.read('B', 'keep.txt')]).toEqual([null, null, 'k\n']);
}, 300_000);

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a file that could not be read here when it was deleted elsewhere goes once it can, also after a restart', async () => {
  const w = new FilesWorld(['A', 'B']); await w.all();
  const settle = async (): Promise<void> => { await w.quiesce({ cap: 40 }); await w.quiesce({ cap: 40 }); };
  w.write('A', 'gone.txt', 'one\n'); w.write('A', 'keep.txt', 'k\n'); await settle();
  const file = path.join(w.devs.get('B')!.root, 'gone.txt'); fs.chmodSync(file, 0);
  try {
    w.rm('A', 'gone.txt'); await settle();
    await w.device('B'); await settle();
  } finally { fs.chmodSync(file, 0o644); }
  await settle();
  expect([w.read('A', 'gone.txt'), w.read('B', 'gone.txt')]).toEqual([null, null]);
}, 300_000);
