// Something on THIS disk stands in the way of an incoming file (a shortcut, a folder or file of the wrong kind, a folder that may not be written): that one path waits, everything else travels both ways,
// nothing is written or removed through a shortcut, and no one's words are lost. Real GitTransport inside the real carrier, temp folders.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld, listFiles } from './world';
import { tmp } from '../helpers';
import type { ProjectOptions } from '../../../src/main/mesh/files/project';

afterEach(() => { vi.restoreAllMocks(); });

async function pair(a: Partial<ProjectOptions> = {}): Promise<FilesWorld> {
  const w = new FilesWorld(['A', 'B']); await w.device('A', a); await w.device('B');
  w.write('A', 'start.txt', 's\n'); await settle(w);
  return w;
}
const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 40 })).not.toBeNull(); };
const root = (w: FilesWorld, n: string): string => w.devs.get(n)!.root;
const isLink = (w: FilesWorld, n: string, f: string): boolean => { try { return fs.lstatSync(path.join(root(w, n), f)).isSymbolicLink(); } catch { return false; } };
const linkOut = (w: FilesWorld, n: string, f: string, files: Record<string, string> = {}): string => {
  const out = tmp('outside-'); for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(out, k), v);
  fs.symlinkSync(out, path.join(root(w, n), f)); return out;
};
/** Every text B (or A) keeps anywhere in the folder, the holding place included. */
const kept = (w: FilesWorld, n: string): string[] => {
  const held = path.join(root(w, n), '.youcoded', 'deleted');
  const all = [...listFiles(root(w, n)).map((f) => path.join(root(w, n), f)), ...(fs.existsSync(held) ? listFiles(held).map((f) => path.join(held, f)) : [])];
  return all.filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, 'utf8'));
};
/** The rest of the project still travels, both ways. */
async function othersTravel(w: FilesWorld, tag: string): Promise<void> {
  w.write('A', `from-a-${tag}.txt`, 'a\n'); w.write('B', `from-b-${tag}.txt`, 'b\n'); await settle(w);
  expect(w.read('B', `from-a-${tag}.txt`)).toBe('a\n'); expect(w.read('A', `from-b-${tag}.txt`)).toBe('b\n');
}
/** Run `then` on A at the moment between its save and writing the other device's files; `kill` also crashes it there. */
function between(w: FilesWorld, then: () => void, kill: boolean): () => Promise<void> {
  return async () => {
    let done = false;
    await w.device('A', { crash: (p) => { if (p !== 'apply:after-journal' || done) return; done = true; then(); if (kill) throw new Error('killed'); } });
  };
}

describe('something in the way of an incoming file', () => {
  it('a shortcut that becomes a plain file where the other device has a folder', async () => {
    const w = await pair();
    linkOut(w, 'A', 'd'); await settle(w);
    w.write('B', 'd/new.txt', 'from B\n'); await settle(w);
    fs.rmSync(path.join(root(w, 'A'), 'd')); w.write('A', 'd', 'A file now\n'); await settle(w);
    await othersTravel(w, '1');
    expect(w.read('A', 'd/new.txt')).toBe('from B\n'); expect(w.read('B', 'd/new.txt')).toBe('from B\n');
    for (const n of ['A', 'B']) expect(kept(w, n)).toContain('A file now\n');
  }, 120_000);

  it.each([['after a crash', true], ['between the save and the apply', false]] as const)('a shortcut that appears at an incoming name %s', async (_n, kill) => {
    const w = await pair(); let out = '';
    await between(w, () => { out = linkOut(w, 'A', 'd'); }, kill)();
    w.write('B', 'd/new.txt', 'from B\n');
    for (let i = 0; i < 6; i++) await w.step().catch(() => undefined);
    if (kill) await w.device('A');
    await settle(w);
    await othersTravel(w, '2');
    expect(isLink(w, 'A', 'd')).toBe(true); expect(fs.readdirSync(out)).toEqual([]); expect(w.read('B', 'd/new.txt')).toBe('from B\n');
  }, 120_000);

  it('a shortcut spelled in other letters on a disk that does not tell them apart', async () => {
    const w = await pair();
    linkOut(w, 'A', 'Notes'); await settle(w);
    // (this Linux disk keeps letter case: stand in for one that does not)
    const real = fs.promises.lstat.bind(fs.promises);
    vi.spyOn(fs.promises, 'lstat').mockImplementation(((p: string) => real(p.replace(`${root(w, 'A')}/notes`, `${root(w, 'A')}/Notes`))) as typeof fs.promises.lstat);
    w.write('B', 'notes/n.txt', 'from B\n'); await settle(w);
    await othersTravel(w, '3');
    expect(fs.readdirSync(root(w, 'A'))).not.toContain('notes');   // by its listed name: Windows finds 'Notes' under 'notes' too
    expect(w.read('B', 'notes/n.txt')).toBe('from B\n');
  }, 120_000);

  it('a folder made where an incoming file belongs', async () => {
    const w = await pair();
    await between(w, () => w.write('A', 'f/inside.txt', 'mine\n'), false)();
    w.write('B', 'f', 'from B\n'); await settle(w);
    await othersTravel(w, '4');
    expect(w.read('A', 'f/inside.txt')).toBe('mine\n'); expect(w.read('B', 'f/inside.txt')).toBe('mine\n');
    for (const n of ['A', 'B']) expect(kept(w, n)).toContain('from B\n');
  }, 120_000);

  it('a folder that may not be written', async () => {
    const w = await pair();
    w.write('A', 'd/one.txt', 'v1\n'); await settle(w);
    fs.chmodSync(path.join(root(w, 'A'), 'd'), 0o555);
    try {
      w.write('B', 'd/one.txt', 'v2\n'); w.write('B', 'd/two.txt', '2\n'); await settle(w);
      await othersTravel(w, '5');
      expect(w.read('B', 'd/one.txt')).toBe('v2\n'); expect(w.read('B', 'd/two.txt')).toBe('2\n');
    } finally { fs.chmodSync(path.join(root(w, 'A'), 'd'), 0o755); }
    await settle(w);
    expect(w.read('A', 'd/one.txt')).toBe('v2\n'); expect(w.read('A', 'd/two.txt')).toBe('2\n');
  }, 120_000);

  it('nothing is removed through a shortcut, not even a spare copy', async () => {
    const w = await pair();
    const copy = 'd/x (from C, 2026-01-02).txt';
    w.write('A', 'd/x.txt', 'one\n'); w.write('A', copy, 'two\n'); await settle(w);
    fs.rmSync(path.join(root(w, 'A'), 'd'), { recursive: true });
    const out = linkOut(w, 'A', 'd', { 'x.txt': 'one\n', 'x (from C, 2026-01-02).txt': 'two\n' });
    await settle(w);
    w.write('B', 'd/x.txt', 'two\n'); await settle(w);   // the copy is now a duplicate, which is hidden
    expect(fs.readdirSync(out).sort()).toEqual(['x (from C, 2026-01-02).txt', 'x.txt']);
  }, 120_000);

  it('what waited is not written under a name this device never writes', async () => {
    const w = await pair({ windowsNames: true });
    linkOut(w, 'A', 'd'); await settle(w);
    w.write('B', 'd/a:b.txt', 'colon\n'); w.write('B', 'd/ok.txt', 'ok\n'); await settle(w);
    fs.rmSync(path.join(root(w, 'A'), 'd')); await settle(w);
    expect(w.read('A', 'd/ok.txt')).toBe('ok\n'); expect(w.read('A', 'd/a:b.txt')).toBeNull(); expect(w.read('B', 'd/a:b.txt')).toBe('colon\n');
  }, 120_000);

  it('a folder that replaces a shortcut does not lose the other device\'s edit', async () => {
    const w = await pair();
    w.write('A', 'f', 'v1\n'); await settle(w);
    fs.rmSync(path.join(root(w, 'A'), 'f')); linkOut(w, 'A', 'f'); await settle(w);
    w.write('B', 'f', 'edited on B\n'); await settle(w);
    fs.rmSync(path.join(root(w, 'A'), 'f')); w.write('A', 'f/g.txt', 'g\n'); await settle(w);
    await othersTravel(w, '6');
    expect(w.read('B', 'f/g.txt')).toBe('g\n');
    for (const n of ['A', 'B']) expect(kept(w, n)).toContain('edited on B\n');
  }, 120_000);
});

describe('a shortcut put in place of files and later removed is an ordinary deletion, and the other device keeps the files', () => {
  it.each([['one file', 'report.txt', ['report.txt']], ['a whole folder', 'docs', ['docs/a.txt', 'docs/deep/b.txt']]] as const)('%s', async (_n, at, files) => {
    const w = await pair();
    for (const f of files) w.write('A', f, `text of ${f}\n`); await settle(w);
    fs.rmSync(path.join(root(w, 'A'), at), { recursive: true }); linkOut(w, 'A', at); await settle(w);
    for (const f of files) expect(w.read('B', f)).toBe(`text of ${f}\n`);   // while the shortcut stands, nothing happens
    fs.rmSync(path.join(root(w, 'A'), at)); await settle(w);
    for (const f of files) { expect(w.read('B', f)).toBeNull(); expect(kept(w, 'B')).toContain(`text of ${f}\n`); }
  }, 120_000);
});
