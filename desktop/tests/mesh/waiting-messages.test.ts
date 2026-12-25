// Messages that wait for room under the relay's message allowance are sealed once, when they go, not at every look.
import { describe, expect, it, vi } from 'vitest';
import { FrameSender } from '../../src/main/mesh/crypto/frames';
import { repWorld } from './replicator-world';

describe('messages waiting for room to be sent', () => {
  it('are not sealed until there is room', async () => {
    const w = await repWorld(['A', 'B']); await w.elapse(15_000, 5_000);
    const { link } = w.devs.A;
    while (link.budget.tryMessage()) { /* the share is used up */ }
    const seal = vi.spyOn(FrameSender.prototype, 'seal');
    const waiting = (): number => seal.mock.calls.filter(([r]) => r.kind === 'rep.test').length;
    for (let i = 0; i < 1000; i++) link.sendLive({ group: 'live', kind: 'rep.test', body: { i }, yields: true, keep: `test/${i}` });
    expect(waiting()).toBe(0);
    await w.elapse(100_000, 5_000);                     // the share frees up every ten seconds; they all go
    expect(waiting()).toBe(1000);                       // each sealed exactly once
    seal.mockRestore(); await w.stopAll(); w.cleanup();
  }, 120_000);
});
