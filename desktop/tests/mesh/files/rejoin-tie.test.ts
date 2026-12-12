// Devices that lost their history and rebuilt it (re-setup) must still end on one joined history: two devices that both rebuilt wait on each other unless one goes first,
// and a merge that failed must not let a rebuilt device send its unrelated history.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';
const hidden = (w: FilesWorld, n: string): string => path.join(w.devs.get(n)!.root, '.youcoded');
const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 600 })).not.toBeNull(); };
/** The device's hidden history is lost; it comes back, makes a new one from its folder and joins by the re-setup rules. */
async function loseAndRebuild(w: FilesWorld, n: string): Promise<void> {
  fs.rmSync(path.join(hidden(w, n), 'sync.git'), { recursive: true, force: true });
  await w.device(n, { tidyMinBytes: 0 }); await w.devs.get(n)!.project.rejoinWithoutBase();
}
const noDiverged = (w: FilesWorld, names: string[]): void => { for (const n of names) expect(w.events(n).filter((e) => e.type === 'diverged'), n).toEqual([]); };

describe('devices that rebuilt their history', () => {
  it('two devices that BOTH lost their history and rebuilt it end on one joined history with every file', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'shared.txt', 's\n'); await settle(w);
    await loseAndRebuild(w, 'A'); await loseAndRebuild(w, 'B');
    w.write('A', 'onlyA.txt', 'a\n'); w.write('B', 'onlyB.txt', 'b\n');
    await settle(w);
    for (const n of ['A', 'B']) { expect(w.read(n, 'onlyA.txt')).toBe('a\n'); expect(w.read(n, 'onlyB.txt')).toBe('b\n'); expect(w.read(n, 'shared.txt')).toBe('s\n'); }
    noDiverged(w, ['A', 'B']);
    for (const n of ['A', 'B']) expect((await w.devs.get(n)!.project.status()).attention.map((a) => a.reason)).not.toContain('history-rebuilt');
    expect((await w.heads())[0]).toBe((await w.heads())[1]);
  }, 300_000);

  it('three devices, two of them rebuilt: all three end on one history with every file', async () => {
    const w = new FilesWorld(['A', 'B', 'C']); await w.all();
    w.write('C', 'shared.txt', 's\n'); await settle(w);
    await loseAndRebuild(w, 'A'); await loseAndRebuild(w, 'B');
    w.write('A', 'onlyA.txt', 'a\n'); w.write('B', 'onlyB.txt', 'b\n'); w.write('C', 'onlyC.txt', 'c\n');
    await settle(w);
    for (const n of ['A', 'B', 'C']) for (const [f, t] of [['onlyA.txt', 'a\n'], ['onlyB.txt', 'b\n'], ['onlyC.txt', 'c\n'], ['shared.txt', 's\n']]) expect(w.read(n, f), `${n} ${f}`).toBe(t);
    noDiverged(w, ['A', 'B', 'C']);
    const h = await w.heads(); expect(new Set(h).size).toBe(1);
  }, 300_000);

  it('a merge that failed does not let the rebuilt device send its unrelated history; the next try joins it', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'shared.txt', 's\n'); await settle(w);
    await loseAndRebuild(w, 'B'); w.write('B', 'onlyB.txt', 'b\n');
    const B = w.devs.get('B')!.project as unknown as { apply: (...a: unknown[]) => Promise<string[]> };
    const real = B.apply.bind(B); let failures = 0;
    B.apply = async (...a: unknown[]) => { if (failing) { failures++; throw new Error('a failed merge (a test)'); } return real(...a); };
    let failing = true;
    for (let i = 0; i < 6; i++) await w.step({}).catch(() => undefined /* benign: the merge was made to fail */);
    expect(failures).toBeGreaterThanOrEqual(1);
    noDiverged(w, ['A']);                                                       // A was never sent B's unrelated root while B's merge failed
    failing = false;
    await settle(w);
    for (const n of ['A', 'B']) { expect(w.read(n, 'onlyB.txt')).toBe('b\n'); expect(w.read(n, 'shared.txt')).toBe('s\n'); }
    noDiverged(w, ['A', 'B']);
  }, 300_000);

  it('a peer that said it is rebuilding stops counting when it goes offline, is unpaired or stays quiet for ten minutes; a tip waited for that long is called a divergence', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'x.txt', 'x\n'); await settle(w);
    const A = w.devs.get('A')!.project as unknown as { activeRejoiningPeers(): string[]; waitsForRebuild(s: string, t: string): boolean; onTip(s: string, b: unknown): Promise<void> };
    const B = w.hexOf('B'); const tip = '1'.repeat(40);
    await A.onTip(B, { project: 'p1', tip, count: 1, ack: false, rejoin: true });
    expect(A.activeRejoiningPeers()).toEqual([B]);
    expect(A.waitsForRebuild(B, tip)).toBe(true);                                      // waited for: not a divergence yet
    (w as unknown as { offline: Set<string> }).offline.add('B');
    expect(A.activeRejoiningPeers()).toEqual([]);                                      // gone: not waited for
    (w as unknown as { offline: Set<string> }).offline.delete('B');
    expect(A.activeRejoiningPeers()).toEqual([B]);
    (w as unknown as { tick: number }).tick += 400;                                   // 800 s of world time (the clock is 2 s a tick): past the ten minutes
    expect(A.waitsForRebuild(B, tip)).toBe(false);                                     // now it is what it is
    expect(A.activeRejoiningPeers()).toEqual([]);
    // a placeholder (an all-zero head written when the peer only asked for something) does not make a tip look stale, and does not hide it for ever either: waited for ten minutes, then a divergence
    await A.onTip(B, { project: 'p1', tip: '0'.repeat(40), count: 0, ack: true });
    const other = '2'.repeat(40);
    expect(A.waitsForRebuild(B, other)).toBe(true);
    (w as unknown as { tick: number }).tick += 400;
    expect(A.waitsForRebuild(B, other)).toBe(false);
  }, 120_000);

  it('time a peer spends offline does not count towards the ten minutes: a slow rebuild on a device that was away is waited for until it has been online that long', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'x.txt', 'x\n'); await settle(w);
    const A = w.devs.get('A')!.project as unknown as { waitsForRebuild(s: string, t: string): boolean; onTip(s: string, b: unknown): Promise<void> };
    const W = w as unknown as { offline: Set<string>; tick: number };
    const B = w.hexOf('B'); const tip = '3'.repeat(40);
    await A.onTip(B, { project: 'p1', tip: '0'.repeat(40), count: 0, ack: true });   // nothing known yet: an unrelated tip is waited for
    expect(A.waitsForRebuild(B, tip)).toBe(true);
    W.offline.add('B');
    for (let i = 0; i < 6; i++) { W.tick += 200; expect(A.waitsForRebuild(B, tip), 'offline time is not counted').toBe(true); }   // 40 minutes away
    W.offline.delete('B');
    expect(A.waitsForRebuild(B, tip)).toBe(true);
    W.tick += 100; expect(A.waitsForRebuild(B, tip)).toBe(true);                         // 200 s online
    W.tick += 100; expect(A.waitsForRebuild(B, tip)).toBe(true);                         // 400 s online
    W.tick += 200; expect(A.waitsForRebuild(B, tip)).toBe(false);                        // past ten minutes online: a divergence
  }, 120_000);
});
