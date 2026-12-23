// Large files stay out of history as notes (files/large.ts): the note's safety rules. Nothing is fetched here (as on a phone), so a waiting device stays waiting. The limit is tiny.
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { takeBackFromMesh } from '../../../src/main/mesh/files/mesh-roots';
import { FilesWorld, listFiles } from './world';

const LIMIT = 4000;
const world = async (): Promise<FilesWorld> => { const w = new FilesWorld(['A', 'B'], { autoLarge: false, extra: { largeFileBytes: LIMIT } }); await w.all(); w.write('A', 'seed.txt', 's\n'); await w.quiesce(); return w; };
const file = (w: FilesWorld, n: string, rel: string): string => path.join(w.devs.get(n)!.root, rel);
const bytes = (w: FilesWorld, n: string, rel: string): Buffer | null => { try { return fs.readFileSync(file(w, n, rel)); } catch { return null; } };
const big = (): Buffer => randomBytes(20_000);
const tracked = (w: FilesWorld, n: string): string[] => w.git(n, ['ls-tree', '-r', '--name-only', 'main']).split('\n').sort();
/** Is the content of this file anywhere in the device's history store? */
const inHistory = (w: FilesWorld, n: string, content: Buffer): boolean => {
  const probe = path.join(w.devs.get(n)!.root, '.youcoded', 'probe'); fs.writeFileSync(probe, content);
  const oid = w.git(n, ['hash-object', '--no-filters', probe]); fs.rmSync(probe);
  try { w.git(n, ['cat-file', '-e', oid]); return true; } catch { return false; }
};
const noNotesInFolder = (w: FilesWorld): void => { for (const n of w.names) for (const f of listFiles(w.devs.get(n)!.root)) expect(fs.readFileSync(file(w, n, f)).subarray(0, 8).toString()).not.toBe('\0youcode'); };
const round = async (w: FilesWorld, times = 3): Promise<void> => { for (let i = 0; i < times; i++) await w.quiesce(); };

describe('a large file', () => {
  it('goes into history as a note only; the other device waits for it and never takes its absence for a deletion', async () => {
    const w = await world(); const v = big();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v); w.write('A', 'notes.txt', 'n\n');
    await round(w);
    expect(w.read('B', 'notes.txt')).toBe('n\n');
    expect(bytes(w, 'B', 'v.mp4')).toBeNull();
    expect(inHistory(w, 'A', v)).toBe(false); expect(inHistory(w, 'B', v)).toBe(false);
    expect(await w.devs.get('B')!.project.largeWanted()).toMatchObject([{ path: 'v.mp4', size: v.length }]);
    expect((await w.devs.get('B')!.project.status()).leftOut ?? []).toEqual([]);
    w.write('B', 'from-b.txt', 'b\n'); await round(w);
    for (const n of ['A', 'B']) expect(tracked(w, n)).toContain('v.mp4');
    expect(bytes(w, 'A', 'v.mp4')!.equals(v)).toBe(true);
    noNotesInFolder(w);
  }, 900_000);

  it('a synced file that grows past the size limit stays on the other devices', async () => {
    const w = new FilesWorld(['A', 'B'], { autoLarge: false, maxFileBytes: 100_000, extra: { largeFileBytes: LIMIT } }); await w.all();
    const small = randomBytes(2000); fs.writeFileSync(file(w, 'A', 'v.mp4'), small); await round(w);
    expect(bytes(w, 'B', 'v.mp4')!.equals(small)).toBe(true);
    const grown = randomBytes(150_000); fs.writeFileSync(file(w, 'A', 'v.mp4'), grown); await round(w);
    expect(bytes(w, 'A', 'v.mp4')!.equals(grown)).toBe(true); expect(bytes(w, 'B', 'v.mp4')!.equals(small)).toBe(true);
    for (const n of ['A', 'B']) expect(tracked(w, n)).toContain('v.mp4');
    expect(await w.devs.get('B')!.project.largeWanted()).toMatchObject([{ path: 'v.mp4', size: grown.length }]);
  }, 900_000);

  it('a folder holding nothing but files still on their way is not "emptied"', async () => {
    const w = new FilesWorld(['A', 'B'], { autoLarge: false, extra: { largeFileBytes: LIMIT } }); await w.all();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), big()); await round(w);
    await expect(w.devs.get('B')!.project.pump()).resolves.toBeTruthy();
    expect(bytes(w, 'B', 'v.mp4')).toBeNull();
  }, 900_000);

  it('is recognised when the same bytes are there already; a change keeps the old version in the trash; a deletion deletes', async () => {
    const w = await world(); const v = big();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v); await round(w);
    fs.writeFileSync(file(w, 'B', 'v.mp4'), v); await round(w);
    expect(await w.devs.get('B')!.project.largeWanted()).toEqual([]);
    // small again: it arrives as an ordinary file, and B's large old version is not simply overwritten
    w.write('A', 'v.mp4', 'short\n'); await round(w);
    expect(w.read('B', 'v.mp4')).toBe('short\n');
    const kept = listFiles(path.join(w.devs.get('B')!.root, '.youcoded', 'deleted'));
    expect(kept.some((f) => f.endsWith('v.mp4'))).toBe(true);
    const v2 = big(); fs.writeFileSync(file(w, 'A', 'w.mp4'), v2); await round(w);
    fs.writeFileSync(file(w, 'B', 'w.mp4'), v2); await round(w);
    w.rm('A', 'w.mp4'); await round(w);
    expect(bytes(w, 'B', 'w.mp4')).toBeNull(); expect(tracked(w, 'B')).not.toContain('w.mp4');
  }, 900_000);

  it('changed on both: two notes under two names, never blended, and each device keeps its own bytes', async () => {
    const w = await world(); const v = big();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v); await round(w);
    fs.writeFileSync(file(w, 'B', 'v.mp4'), v); await round(w);
    const a = big(); const b = big();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), a); fs.writeFileSync(file(w, 'B', 'v.mp4'), b);
    await round(w);
    expect(tracked(w, 'A').filter((f) => f.startsWith('v'))).toHaveLength(2);
    expect(tracked(w, 'A')).toEqual(tracked(w, 'B'));
    for (const [n, mine] of [['A', a], ['B', b]] as const) expect(listFiles(w.devs.get(n)!.root).some((f) => bytes(w, n, f)!.equals(mine))).toBe(true);
    noNotesInFolder(w);
  }, 900_000);

  it.each(['large:after-cacheinfo', 'large:after-note'])('a stop at %s is simply done again, with the content still out of history', async (point) => {
    const w = await world(); const v = big();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v);
    await w.device('A', { crash: (p) => { if (p === point) throw new Error('stopped'); } });
    await expect(w.devs.get('A')!.project.pump()).rejects.toThrow('stopped');
    await w.device('A'); await round(w);
    expect(tracked(w, 'B')).toContain('v.mp4'); expect(inHistory(w, 'A', v)).toBe(false);
    expect(bytes(w, 'A', 'v.mp4')!.equals(v)).toBe(true);
  }, 900_000);

  it.each(['apply:after-journal', 'apply:after-files', 'apply:after-index', 'apply:after-ref'])('a stop at %s on the waiting device never turns the wait into a deletion', async (point) => {
    const w = await world(); const v = big();
    let armed = true;
    await w.device('B', { crash: (p) => { if (armed && p === point) { armed = false; throw new Error('stopped'); } } });
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v); w.write('A', 'more.txt', 'm\n');
    for (let i = 0; i < 40 && armed; i++) { try { await w.step(); } catch (e) { expect((e as Error).message).toBe('stopped'); } }
    expect(armed).toBe(false);
    await w.device('B'); await round(w);
    expect(w.read('B', 'more.txt')).toBe('m\n');
    for (const n of ['A', 'B']) expect(tracked(w, n)).toContain('v.mp4');
    expect(bytes(w, 'A', 'v.mp4')!.equals(v)).toBe(true); expect(bytes(w, 'B', 'v.mp4')).toBeNull();
    noNotesInFolder(w);
  }, 900_000);

  it('a history holding notes is never handed to the older GitHub sync', async () => {
    const w = await world(); fs.writeFileSync(file(w, 'A', 'v.mp4'), big()); await round(w);
    const root = w.devs.get('A')!.root;
    expect(await takeBackFromMesh(root)).toBe(true);
    expect(fs.existsSync(path.join(root, '.youcoded', 'sync.git'))).toBe(false);
    expect(await takeBackFromMesh(root)).toBe(false);
  }, 900_000);
});
