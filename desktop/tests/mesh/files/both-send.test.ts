// Two devices that both have project files to send at the same moment must not wait on each other (found by an independent reviewer:
// project-files sync stalled for good, silently, once two devices were both mid-send).
import { describe, expect, it } from 'vitest';
import { FilesWorld } from './world';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('two devices sending at the same time', () => {
  it('both finish sending, and both files arrive, when a send counts only once the other device has taken it', async () => {
    const w = new FilesWorld(['A', 'B']);
    await w.all();
    // a shared starting point first (two devices that each start their own history are "diverged" by design), over the ordinary link
    w.write('A', 'base.txt', 'base');
    expect(await w.quiesce()).not.toBeNull();
    expect(w.read('B', 'base.txt')).toBe('base');
    (w.opts as { gateDurable?: boolean }).gateDurable = true;
    w.write('A', 'a.txt', 'from A'); w.write('B', 'b.txt', 'from B');
    const pumps = [w.devs.get('A')!.project.pump(), w.devs.get('B')!.project.pump()];
    // keep handing frames over while both pumps are in flight; a stall shows as the pumps never finishing
    let stop = false;
    // (deliveries are started, not awaited: a receiver stuck behind its own sends must show up as a failed expectation, not hang the test)
    const driver = (async () => { while (!stop) { w.tick++; void w.deliverConcurrent(); await sleep(2); } })();
    const finished = await Promise.race([Promise.all(pumps).then(() => true), sleep(120_000).then(() => false)]);   // WHY so long: it only has to catch a stall that never ends; a busy machine once needed more than the old 4 s
    stop = true; await driver;
    expect(finished).toBe(true);
    // the settling rounds step one device at a time, so they use the ordinary link (a send that waits for a later delivery would wait on the test itself)
    (w.opts as { gateDurable?: boolean }).gateDurable = false;
    const settled = await w.quiesce();
    expect(settled).not.toBeNull();
    expect(w.read('B', 'a.txt')).toBe('from A');
    expect(w.read('A', 'b.txt')).toBe('from B');
  }, 300_000);   // WHY: real file and git work; a hang guard, not a speed limit
});
