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
const noDiverged = (w: FilesWorld, names: string[]): void => { for (const n of names) { const d = w.events(n).filter((e) => e.type === 'diverged'); if (d.length) fs.appendFileSync('/tmp/claude-1000/s/257294018769/scratchpad/dbg.txt', n + ' ' + JSON.stringify(d) + '\n'); expect(d, n).toEqual([]); } };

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
});
