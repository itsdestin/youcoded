// The keeper path's acknowledgement is signed because the relay that forwards it is assumed hostile: a forged, replayed or misdirected "stored" must never make a sender forget a frame.
import { describe, expect, it, vi } from 'vitest';
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { KeeperPath, MAX_QUEUED_OFFERS, OFFER_GROUP } from '../../src/main/mesh/keeper-path';
import type { Carrier } from '../../src/main/mesh/link';
import { sealedFrame } from './keeper-path-frames';

const hex = (b: Buffer): string => b.toString('hex');
/** A relay stand-in that lets the test see, alter or invent every live-lane frame. */
function wire() {
  const a = generateIdentity(); const b = generateIdentity(); const c = generateIdentity();
  const passes: Array<{ from: string; to: string; group: string; payload: Buffer }> = [];
  const cbs = new Map<string, Array<(g: string, from: string, f: Buffer) => void>>();
  const carrier = (me: string): Carrier => ({ connected: true, hold: async () => 'stored', fetchAfter: async () => ({ frames: [], more: false }), received: async () => undefined, ring: () => undefined, onRing: () => undefined, onConnected: () => undefined,
    pass: (group, to, frame) => { passes.push({ from: me, to, group, payload: Buffer.from(frame) }); return true; }, onPass: (cb) => { cbs.set(me, [...(cbs.get(me) ?? []), cb]); } });
  const keys = new Map([[hex(a.deviceId), a.signKey], [hex(b.deviceId), b.signKey], [hex(c.deviceId), c.signKey]]);
  const mk = (id: ReturnType<typeof generateIdentity>) => new KeeperPath({ relay: carrier(hex(id.deviceId)), identity: id, signKeyFor: (h) => keys.get(h), ackMs: 300 });
  const deliver = (p: { from: string; to: string; group: string; payload: Buffer }, as?: string): void => { for (const cb of cbs.get(p.to) ?? []) cb(p.group, as ?? p.from, p.payload); };
  return { a, b, c, mk, passes, deliver };
}

describe('keeper path acknowledgement', () => {
  it('an honest exchange is acknowledged only after the receiver\'s acceptor said yes', async () => {
    const w = wire(); const A = w.mk(w.a); const B = w.mk(w.b);
    B.setAcceptor(async () => true);
    const done = A.offer(hex(w.b.deviceId), 'g', sealedFrame('g'));
    w.deliver(w.passes[0]); await vi.waitFor(() => expect(w.passes.length).toBe(2), { interval: 2 }); w.deliver(w.passes[1]);
    expect(await done).toBe(true);
    expect(w.passes[0].group).toBe(OFFER_GROUP);
  });
  it('a refusal by the acceptor, a forged ack, a replayed ack for another frame and an ack from the wrong device all count as NOT delivered', async () => {
    const w = wire(); const A = w.mk(w.a); const B = w.mk(w.b); w.mk(w.c);
    B.setAcceptor(async () => false);
    const refused = A.offer(hex(w.b.deviceId), 'g', sealedFrame('g'));
    w.deliver(w.passes[0]); await vi.waitFor(() => expect(w.passes.length).toBe(2), { interval: 2 }); w.deliver(w.passes[1]);
    expect(await refused).toBe(false);
    // forged: the relay invents an ack with a random signature
    const second = A.offer(hex(w.b.deviceId), 'g', sealedFrame('g'));
    const id = w.passes[2].payload.subarray(1, 9);
    w.deliver({ from: hex(w.b.deviceId), to: hex(w.a.deviceId), group: OFFER_GROUP, payload: Buffer.concat([Buffer.from([2]), id, Buffer.from([1]), Buffer.alloc(64, 7)]) });
    expect(await second).toBe(false);                                   // timed out: the forged ack was ignored
    // an honest ack for frame "three" replayed against frame "four"
    B.setAcceptor(async () => true);
    const three = A.offer(hex(w.b.deviceId), 'g', sealedFrame('g'));
    w.deliver(w.passes[3]); await vi.waitFor(() => expect(w.passes.length).toBe(5), { interval: 2 });
    const honestAck = w.passes[4]; w.deliver(honestAck); expect(await three).toBe(true);
    const four = A.offer(hex(w.b.deviceId), 'g', sealedFrame('g'));
    const id4 = w.passes[5].payload.subarray(1, 9);
    w.deliver({ ...honestAck, payload: Buffer.concat([Buffer.from([2]), id4, honestAck.payload.subarray(9)]) });
    expect(await four).toBe(false);
    // an honest-looking ack that arrives as if from a device the offer was not sent to
    const five = A.offer(hex(w.b.deviceId), 'g', sealedFrame('g'));
    w.deliver(w.passes[6]); await vi.waitFor(() => expect(w.passes.length).toBe(8), { interval: 2 });
    w.deliver(w.passes[7], hex(w.c.deviceId));
    expect(await five).toBe(false);
  });
  it('a relay that rewrites the group inside an offer gets a refusal, and the acceptor never sees the frame; the ack covers the group', async () => {
    const w = wire(); const A = w.mk(w.a); const B = w.mk(w.b);
    let called = 0; B.setAcceptor(async () => { called++; return true; });
    const frame = sealedFrame('g');
    const done = A.offer(hex(w.b.deviceId), 'g', frame);
    const p = w.passes[0]; const glen = p.payload[9];
    const rewritten = Buffer.concat([Buffer.from([1]), p.payload.subarray(1, 9), Buffer.from([1]), Buffer.from('h'), p.payload.subarray(10 + glen)]);
    w.deliver({ ...p, payload: rewritten });
    await vi.waitFor(() => expect(w.passes.length).toBe(2), { interval: 2 });
    w.deliver(w.passes[1]);
    expect(await done).toBe(false);
    expect(called).toBe(0);
    // an honest ack made for an offer under group 'g' does not vouch for the same frame offered under 'h' (the signed ack names the group)
    const w2 = wire(); const A2 = w2.mk(w2.a); const B2 = w2.mk(w2.b); B2.setAcceptor(async () => true);
    const f2 = sealedFrame('g');
    void A2.offer(hex(w2.b.deviceId), 'g', f2);
    w2.deliver(w2.passes[0]); await vi.waitFor(() => expect(w2.passes.length).toBe(2), { interval: 2 });
    const honestAck = w2.passes[1];
    const other = A2.offer(hex(w2.b.deviceId), 'h', f2);
    const id2 = w2.passes[2].payload.subarray(1, 9);
    w2.deliver({ ...honestAck, payload: Buffer.concat([Buffer.from([2]), id2, honestAck.payload.subarray(9)]) });
    expect(await other).toBe(false);
  });
  it('a frame too large to wrap is not offered', async () => {
    const w = wire(); const A = w.mk(w.a);
    expect(await A.offer(hex(w.b.deviceId), 'g', Buffer.alloc(1 << 20))).toBe(false);
    expect(w.passes.length).toBe(0);
  });
});

// WHY: every offer that arrived was queued with its whole frame, however many were already waiting, so a flood of them could take all the memory.
describe('offers waiting their turn', () => {
  it('only so many wait per sending device; the rest are dropped without an acknowledgement', async () => {
    const w = wire(); const A = w.mk(w.a); const B = w.mk(w.b);
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    let judged = 0; B.setAcceptor(async () => { await gate; judged++; return true; });
    void A.offer(hex(w.b.deviceId), 'g', sealedFrame('g'));
    for (let i = 0; i < 500; i++) w.deliver(w.passes[0]);
    release();
    await vi.waitFor(() => expect(judged).toBeGreaterThanOrEqual(MAX_QUEUED_OFFERS), { interval: 5 });
    // settle: what follows is that NOTHING more gets judged, and a dropped offer sends no signal to wait for
    await new Promise((r) => setTimeout(r, 100));
    expect(judged).toBe(MAX_QUEUED_OFFERS);
    // and the queue is free again afterwards
    w.deliver(w.passes[0]);
    await vi.waitFor(() => expect(judged).toBe(MAX_QUEUED_OFFERS + 1), { interval: 5 });
  });
});
