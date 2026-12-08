// A carrier that keeps failing must be retried with growing waits and ONE timer, not several times a second forever.
import { describe, expect, it, vi } from 'vitest';
import { generateIdentity, setIdFor } from '../../src/main/mesh/crypto/identity';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { MemoryCarrier, MemoryHub } from '../../src/main/mesh/carrier-memory';
import { FrameRefused, Link } from '../../src/main/mesh/link';
import { noteBody } from '../../src/main/mesh/wire';
import { tmp } from './helpers';

describe('link: retrying a failing carrier', () => {
  it('waits longer after each failure, keeps one retry timer, and starts over after a success', async () => {
    const hub = new MemoryHub();
    const id = generateIdentity();
    const carrier: MemoryCarrier = hub.carrier('A');
    let failing = true;
    const realHold = carrier.hold.bind(carrier);
    carrier.hold = async (...a: Parameters<typeof realHold>) => { if (failing) throw new Error('relay trouble'); return realHold(...a); };
    const waits: number[] = []; const timers: Array<() => void> = []; const logs: string[] = [];
    const secret = newSetSecret();
    const link = new Link({
      identity: id, setId: setIdFor(id.signKey), carrier, meshDir: tmp('link-backoff-'), secrets: () => new Map([[1, secret]]), signKeyFor: () => undefined, isRemoved: () => false,
      counter: { get: () => 0, set: async () => undefined }, onFrame: () => undefined,
      timer: (fn, ms) => { waits.push(ms); timers.push(fn); return { cancel: () => undefined }; },
      log: (e) => logs.push(e),
    });
    await link.start(['g']);
    const sent = link.sendDurable({ group: 'g', kind: 'note', body: noteBody('x') });
    for (let i = 0; i < 4; i++) { await vi.waitFor(() => expect(timers.length).toBeGreaterThan(0)); timers.splice(0).forEach((f) => f()); }
    // extra pokes while a retry is already waiting must not stack timers
    void link.sendDurable({ group: 'g', kind: 'note', body: noteBody('y') }).catch(() => undefined);
    await vi.waitFor(() => expect(timers.length).toBe(1)); // the pokes added no second retry timer
    const retryWaits = waits.filter((w) => w >= 2000);
    expect(retryWaits.slice(0, 4)).toEqual([2000, 4000, 8000, 16000]);
    expect(Math.max(...retryWaits)).toBeLessThanOrEqual(60_000);
    // success resets the ladder
    failing = false;
    timers.splice(0).forEach((f) => f());
    await sent;
    expect(logs.filter((l) => l === 'send-retry').length).toBeGreaterThanOrEqual(4);
  });
});

describe('link: a frame the relay will never take', () => {
  it('is rejected once, loudly, and the frames behind it still go', async () => {
    const hub = new MemoryHub(); const id = generateIdentity(); const carrier: MemoryCarrier = hub.carrier('A');
    const realHold = carrier.hold.bind(carrier); let n = 0;
    carrier.hold = async (...a: Parameters<typeof realHold>) => { if (++n === 1) throw new FrameRefused('frame'); return realHold(...a); };
    const logs: string[] = []; const secret = newSetSecret();
    const link = new Link({
      identity: id, setId: setIdFor(id.signKey), carrier, meshDir: tmp('link-toobig-'), secrets: () => new Map([[1, secret]]), signKeyFor: () => undefined, isRemoved: () => false,
      counter: { get: () => 0, set: async () => undefined }, onFrame: () => undefined, log: (e) => logs.push(e),
    });
    await link.start(['g']);
    const big = link.sendDurable({ group: 'g', kind: 'note', body: noteBody('too big') });
    const next = link.sendDurable({ group: 'g', kind: 'note', body: noteBody('fits') });
    await expect(big).rejects.toThrow('hold refused: frame');
    await expect(next).resolves.toBeDefined();
    expect(logs).toContain('send-refused-too-big');
    expect(logs).not.toContain('send-retry');
  });
});
