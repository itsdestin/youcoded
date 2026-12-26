// A very large line arrives in parts. The parts are progress: the time another device's claim has to be delivered starts over.
import { describe, expect, it } from 'vitest';
import { receiveLines } from '../../src/main/mesh/replicator/receive';
import { wireId } from './replicator-world';

describe('a line that arrives in parts', () => {
  it('each part counts as the claim being delivered', async () => {
    const V = wireId('big'); const ctx = {
      directory: { describe: () => ({ writer: V }), wanted: () => true }, crypto: { knows: () => true, verify: () => true },
      reasm: new Map(), reassemblyBytes: { take: () => true, give: () => undefined }, clock: { now: () => 0, setTimeout: () => ({ cancel: () => undefined }) }, bump: () => undefined,
    } as never;
    const claimSince = new Map([[V.toString('hex'), 0]]);
    await receiveLines(ctx, { hex: 'b', claimSince } as never, { version: V, from: 0, lines: [Buffer.from('half')], head: { lines: 1, hash: V, sig: V }, part: { index: 0, of: 2, totalBytes: 8 } } as never);
    expect(claimSince.has(V.toString('hex'))).toBe(false);
  });
});
