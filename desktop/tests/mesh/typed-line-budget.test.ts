// A line typed in a chat this device already has arrives at once, also while a first copy has used up this device's share of the relay's message allowance.
import { describe, expect, it } from 'vitest';
import { lineSet, repWorld, wireId } from './replicator-world';

describe('a typed line while the allowance is used up', () => {
  it('is fetched at once', async () => {
    const w = await repWorld(['A', 'B']); const V = wireId('typed');
    await w.create('A', V); await w.append('A', V, lineSet(3)); await w.elapse(15_000, 5_000);
    const budget = w.devs.B.link.budget;
    while (budget.tryMessage()) { /* a first copy has spent the share */ }
    await w.append('A', V, lineSet(1, 'typed', 3));
    await w.settle();                                   // no virtual time passes: the share does not free up
    expect((await w.heads('B', V)).lines).toBe(4);
    await w.stopAll(); w.cleanup();
  }, 120_000);
});
