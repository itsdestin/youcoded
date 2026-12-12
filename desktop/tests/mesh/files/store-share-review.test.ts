// Review of the shared-history store (store-share.ts) against re-setup, repair and in-flight work. Real git, in-process devices.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
const reported: string[] = [];
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: (r: { what: string; cause?: unknown }) => { reported.push(r.cause instanceof Error ? r.cause.message : r.what); } }));
import { FilesWorld } from './world';
const hidden = (w: FilesWorld, n: string): string => path.join(w.devs.get(n)!.root, '.youcoded');
const mk = async (): Promise<FilesWorld> => { const w = new FilesWorld(['A', 'B'], { extra: { tidyMinBytes: 0 } } as never); await w.all(); return w; };
const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 400 })).not.toBeNull(); };
const seed = (w: FilesWorld): void => { for (let i = 0; i < 12; i++) w.write('A', `d/f${i}.txt`, `file ${i}\n`.repeat(200)); };

describe('re-setup while the quarantine borrowed from the OLD history', () => {
  it('the new history joins the peer: no stuck fetch over a reference whose objects went with the old history; nothing lost', async () => {
    const w = await mk(); seed(w); await settle(w);
    expect(fs.existsSync(path.join(hidden(w, 'B'), 'mesh-remote.git', 'objects', 'info', 'alternates'))).toBe(true);    // B really borrows
    // the peer moves on while B's history is lost
    fs.rmSync(path.join(hidden(w, 'B'), 'sync.git'), { recursive: true, force: true });
    w.write('A', 'newA.txt', 'a\n'); w.write('B', 'newB.txt', 'b\n');
    await w.device('B', { tidyMinBytes: 0 }); await w.devs.get('B')!.project.rejoinWithoutBase();
    await settle(w);
    for (const n of ['A', 'B']) { expect(w.read(n, 'newA.txt')).toBe('a\n'); expect(w.read(n, 'newB.txt')).toBe('b\n'); expect(w.files(n).length).toBe(14); }
    expect(w.events('B').filter((e) => e.type === 'diverged')).toEqual([]); expect(w.events('A').filter((e) => e.type === 'diverged')).toEqual([]);
    // and the shrink keeps working on the new history
    w.write('A', 'later.txt', 'x\n'); await settle(w); expect(w.read('B', 'later.txt')).toBe('x\n');
  }, 300_000);
});

describe('shrinking while work is in flight', () => {
  it('rounds, incoming bundles and merges on both devices at once, with the shrink on after every merge: both converge on every file', async () => {
    const w = await mk(); seed(w); await settle(w);
    for (let round = 0; round < 6; round++) {
      w.write('A', `a${round}.txt`, `a ${round}\n`.repeat(100)); w.write('B', `b${round}.txt`, `b ${round}\n`.repeat(100));
      w.write('A', 'd/f0.txt', `A edit ${round}\n`);
      // pumps of both devices started together: a shrink of one runs while the other's frames arrive
      await Promise.all([w.devs.get('A')!.project.pump(), w.devs.get('B')!.project.pump()]);
      await w.step({}); 
    }
    await settle(w);
    expect(w.files('A')).toEqual(w.files('B'));
    for (let round = 0; round < 6; round++) { expect(w.read('B', `a${round}.txt`)).toBe(`a ${round}\n`.repeat(100)); expect(w.read('A', `b${round}.txt`)).toBe(`b ${round}\n`.repeat(100)); }
    expect(reported.filter((r) => /store/.test(r))).toEqual([]);
  }, 300_000);
});

describe('repair that cannot restore the history from the carrier copy', () => {
  it('is joined with the peer by the re-setup rules (no permanent "diverged"), and says so in the problems list until joined', async () => {
    const w = await mk(); seed(w); await settle(w);
    const B = w.devs.get('B')!;
    fs.rmSync(path.join(hidden(w, 'B'), 'sync.git', 'objects'), { recursive: true, force: true }); fs.mkdirSync(path.join(hidden(w, 'B'), 'sync.git', 'objects'));   // the history is broken beyond the first repair tier
    await B.project.repair();
    expect((await B.project.status()).attention.map((a) => a.reason)).toContain('history-rebuilt');
    await settle(w);
    expect(w.files('A')).toEqual(w.files('B')); expect(w.events('A').filter((e) => e.type === 'diverged')).toEqual([]); expect(w.events('B').filter((e) => e.type === 'diverged')).toEqual([]);
    expect((await B.project.status()).attention.map((a) => a.reason)).not.toContain('history-rebuilt');
  }, 300_000);
});
