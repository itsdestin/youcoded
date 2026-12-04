// The relay's per-set holding switch, app side. (1) the client and carrier against the stand-in relay: a hold refused with `relay-off` is a calm
// "not held" (RelayOff), the client learns the switch from sign-in, pushes and its own change; (2) the link keeps the frame and offers it again, never
// dropping it, and a note sent while the relay is off arrives exactly once after it is on again; (3) the service shows `holding` in its status.
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateIdentity, setIdFor } from '../../src/main/mesh/crypto/identity';
import { RelayClient } from '../../src/main/mesh/relay-client';
import { relayCarrier } from '../../src/main/mesh/carrier-relay';
import { RelayOff } from '../../src/main/mesh/link';
import { FakeRelay } from './fake-relay';
import { serviceWorld } from './service-world';

const relays: FakeRelay[] = []; const clients: RelayClient[] = [];
let W: ReturnType<typeof serviceWorld> | undefined;
afterEach(async () => { while (clients.length) clients.pop()!.stop(); while (relays.length) await relays.pop()!.close(); await W?.stopAll(); W = undefined; });
const ready = (c: RelayClient): Promise<void> => new Promise((res) => { if (c.state === 'ready') return res(); c.on('state', (s) => { if (s === 'ready') res(); }); });

describe('relay holding switch: client and carrier', () => {
  it('a refused hold is RelayOff (not a failure); the client knows the switch; turning it on lets the same hold through', async () => {
    const r = await new FakeRelay().ready(); relays.push(r);
    const id = generateIdentity();
    const c = new RelayClient({ url: r.url, setId: setIdFor(id.signKey), identity: id, createSet: true, baseDelayMs: 10, maxDelayMs: 80, random: () => 0.5 });
    clients.push(c); c.start(); await ready(c);
    expect(c.holding).toBe(true);                                   // from the sign-in answer
    const carrier = relayCarrier(c);
    const told: boolean[] = []; c.on('holding-changed', (m: { on: boolean }) => told.push(m.on));
    expect(await c.setHolding(false)).toBe('ok');
    expect(c.holding).toBe(false);
    await expect(carrier.hold('g.test', 'aa'.repeat(8), 1, Buffer.from('x'))).rejects.toBeInstanceOf(RelayOff);
    expect(await c.setHolding(true)).toBe('ok');
    expect(await carrier.hold('g.test', 'aa'.repeat(8), 1, Buffer.from('x'))).toBe('stored'); // the SAME number is accepted: the refused hold left no trace
    expect(told).toEqual([false, true]);
  });

  it('another device flipping the switch is announced (holding-changed) and learned', async () => {
    const r = await new FakeRelay().ready(); relays.push(r);
    const a = generateIdentity();
    const setId = setIdFor(a.signKey);
    const ca = new RelayClient({ url: r.url, setId, identity: a, createSet: true, baseDelayMs: 10, maxDelayMs: 80, random: () => 0.5 });
    clients.push(ca); ca.start(); await ready(ca);
    const b = generateIdentity();
    const { putRoster } = await import('./fake-relay');
    expect(await putRoster(ca, a, setId, 'add', b)).toBe('ok');
    const cb = new RelayClient({ url: r.url, setId, identity: b, baseDelayMs: 10, maxDelayMs: 80, random: () => 0.5 });
    clients.push(cb); cb.start(); await ready(cb);
    await ca.setHolding(false);
    await vi.waitFor(() => expect(cb.holding).toBe(false));
  });
});

describe('relay holding switch: link and service', () => {
  it('a note sent while the relay is off is kept (never dropped), not delivered, and arrives exactly once after it is on again', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    W.hub.holdingOn = false;
    // WHY not awaited: the promise settles only when the relay has stored the frame, which is exactly what must not happen while it is off
    let settled = false; const sent = A.svc.sendNote('while off').then(() => { settled = true; });
    await W.elapse(40_000, 5_000);
    expect(B.svc.inbox.map((i) => i.text)).not.toContain('while off');
    expect(W.logs.some((l) => l.startsWith('A relay-off'))).toBe(true);         // named, not a generic failure
    expect(W.logs.filter((l) => l.startsWith('A send-retry')).length).toBe(0);
    expect(settled).toBe(false);
    W.hub.holdingOn = true;
    await W.until(() => B.svc.inbox.some((i) => i.text === 'while off'), 'the kept note arrives', 30_000, 1_000);
    await sent; expect(settled).toBe(true);
    expect(B.svc.inbox.filter((i) => i.text === 'while off').length).toBe(1);
  }, 120_000);

  it('status() reports holding as null with no relay told, and the service method refuses without a relay', async () => {
    W = serviceWorld(['A']);
    const A = await W.boot('A');
    expect(A.svc.status().holding).toBeNull();
    await expect(A.svc.setRelayHolding(false)).rejects.toThrow('no relay');
    expect(fs.existsSync(A.dir)).toBe(true);
  });
});
