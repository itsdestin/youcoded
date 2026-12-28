// Messages have two routes (same wifi, the server) and the order is not promised across a change of route: an update sent BEFORE a computer's history slipped back
// can arrive AFTER it has started again and said where it now is.
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';

const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 600 })).not.toBeNull(); };

describe('an update arrives after the computer that sent it slipped back and said hello again', () => {
  it('that computer still ends with its change, on the same history as the other', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'one.txt', '1\n'); await settle(w);
    const older = (await w.devs.get('A')!.project.head())!;
    w.write('A', 'two.txt', '2\n');
    const held: typeof w.queue = [];
    const hold = (): void => { const now = w.queue.filter((m) => m.from === w.hexOf('A')); held.push(...now); w.queue = w.queue.filter((m) => !now.includes(m)); };
    for (let i = 0; i < 100 && !held.some((m) => m.kind === 'files.bundle-chunk'); i++) { await w.step(); hold(); }
    expect(held.some((m) => m.kind === 'files.bundle-chunk')).toBe(true);
    // back to before the change, files and history alike; no other computer had confirmed it, so nothing here says it ever existed
    w.devs.get('A')!.transport.stop();
    w.git('A', ['reset', '--quiet', '--hard', older]);
    await w.device('A');
    for (let i = 0; i < 4; i++) await w.deliver();   // the hello of the new start arrives first
    w.queue.push(...held.map((m) => ({ ...m, ready: w.tick })));
    await settle(w);
    for (const n of ['A', 'B']) expect(w.read(n, 'two.txt')).toBe('2\n');
    const h = await w.heads(); expect(h[0]).toBe(h[1]);
  }, 300_000);
});

describe('a computer that has stated this version', () => {
  it('is not waited for because an older "got it" from it was noted afterwards', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'one.txt', '1\n'); await settle(w);
    const older = (await w.devs.get('A')!.project.head())!;
    w.write('A', 'two.txt', '2\n'); await settle(w);
    const a = w.devs.get('A')!.project;
    // what a late message leaves behind; the order of messages that leads here needs three computers and could not be forced
    (a as unknown as { tookIn: Map<string, string> }).tookIn.set(w.hexOf('B'), older);
    await settle(w);
    expect(a.behind).toEqual([]);
  }, 300_000);
});
