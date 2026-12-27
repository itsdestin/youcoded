// A chat line the relay refused (and the link gave up on after its bounded tries) is offered again by the writer's own retry, not only when a later heads/want cycle happens to find it missing.
import { afterEach, describe, expect, it } from 'vitest';
import { HoldRefused } from '../../src/main/mesh/link';
import { repWorld, wireId, lineSet, type World } from './replicator-world';

let w: World | null = null;
afterEach(async () => { await w?.stopAll(); w = null; });

describe('a refused chat push', () => {
  it('is pushed again after the refusals stop, and arrives once, without waiting for a want cycle', async () => {
    w = await repWorld(['A', 'B']);
    const V = wireId(11);
    await w.create('A', V); await w.settle();
    let refusals = 0;
    // the relay says "set full" to every hold of this chat's lines from A, until it has said so enough times for the link to give up on a whole push
    w.hub.refuseHold = (dev, group) => (dev === 'A' && group.startsWith('chat.') && refusals++ < 7 ? new HoldRefused('set') : null);
    // WHY B can say nothing to A (review S4): with B's wants and acks lost, a want cycle cannot repair the lines; only A's own retry can deliver them
    w.hub.members.get('B')!.passFilter = () => 'drop';
    const lines = lineSet(3, 'r');
    await w.append('A', V, lines);
    await w.elapse(45_000, 1_000);                                       // the link tries 6 times (about 30 s) and gives up
    w.hub.refuseHold = null;
    await w.elapse(30_000, 1_000);                                       // the writer's own retry (2 s, 4 s ... ) offers the lines again: far sooner than any want cycle
    expect(refusals).toBeGreaterThan(6);
    expect(await w.readAll('B', V)).toEqual(lines);                      // arrived, each line once
    expect((await w.heads('B', V)).lines).toBe(3);
  }, 300_000);
});
