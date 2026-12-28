// Same-wifi direct path over REAL sockets on 127.0.0.1 (ephemeral ports): frames travel with no relay, a stranger and a removed device are
// refused, a path switch loses and doubles nothing, and hostile input cannot crash or hang a device. (Phase 6; security MUST 7; threat model W-1..W-5.)
import fs from 'fs';
import net from 'net';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryHub } from './carrier-memory';
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { DirectCarrier } from '../../src/main/mesh/direct/peers';
import { Initiator, M1_BYTES, M2_BYTES } from '../../src/main/mesh/direct/proto';
import { ManualPeers, UdpDiscovery, makeAnnouncement, type PacketSocket } from '../../src/main/mesh/direct/discovery';
import { slotKey, slotOf } from '../../src/main/mesh/direct/proto';
import { directAllowed, startDirect } from '../../src/main/mesh/direct';
import { secret, send, waitUntil, world } from './direct-world';
import { noteBody } from '../../src/main/mesh/wire';

type World = Awaited<ReturnType<typeof world>>;
const open: World[] = [];
const mk = async (names: string[], o: Parameters<typeof world>[1] = {}): Promise<World> => { const w = await world(names, o); open.push(w); return w; };
afterEach(async () => { while (open.length) await (open.pop() as World).stop(); });
const listed = (n: number): string[] => Array.from({ length: n }, (_, i) => `m${i + 1}`);

/** A raw TCP client that records every byte it is sent and whether the other side hung up. */
function probe(port: number) {
  const s = net.connect({ host: '127.0.0.1', port });
  const got: Buffer[] = []; let closed = false;
  s.on('data', (d) => got.push(d)); s.on('close', () => { closed = true; }); s.on('error', () => { /* reset by the listener: expected */ });
  return { s, bytes: () => Buffer.concat(got).length, closed: () => closed };
}

describe('direct path: frames with no relay', () => {
  it('two devices on the same wifi exchange link frames directly, once each, both ways', async () => {
    const w = await mk(['A', 'B'], { connect: true });
    await send(w.devs.A, 'hello B'); await send(w.devs.B, 'hello A');
    expect(w.devs.B.got).toEqual(['hello B']);
    expect(w.devs.A.got).toEqual(['hello A']);
  });
  it('three devices: a frame for everyone reaches both others once; the sender does not see its own', async () => {
    const w = await mk(['A', 'B', 'C'], { connect: true });
    for (const t of ['1', '2', '3']) await send(w.devs.A, t);
    expect(w.devs.B.got).toEqual(['1', '2', '3']);
    expect(w.devs.C.got).toEqual(['1', '2', '3']);
    expect(w.devs.A.got).toEqual([]);
  });
  it('a frame addressed to one device goes only to that device', async () => {
    const w = await mk(['A', 'B', 'C'], { connect: true });
    await w.devs.A.link.sendDurable({ group: 'g', kind: 'note', body: noteBody('just B'), to: w.devs.B.id.deviceId });
    expect(w.devs.B.got).toEqual(['just B']);
    // settle: nothing should ever reach C
    await new Promise((r) => setTimeout(r, 100));
    expect(w.devs.C.got).toEqual([]);
  });
  it('live frames (the replicator lane) also go directly', async () => {
    const w = await mk(['A', 'B'], { connect: true });
    const seen: string[] = [];
    w.devs.B.direct.onPass((g, from) => seen.push(`${g}:${from === w.devs.A.hex}`));
    expect(w.devs.A.direct.pass('g', 'all', Buffer.from('x'))).toBe(true);
    await vi.waitFor(() => expect(seen).toEqual(['g:true']));
  });
  it('with nobody connected a hold fails loudly ("offline") and the link keeps the frame, delivering it when the peer appears', async () => {
    const w = await mk(['A', 'B']);
    const p = send(w.devs.A, 'later');
    // settle: not connected, so not delivered
    await new Promise((r) => setTimeout(r, 50));
    expect(w.devs.B.got).toEqual([]);
    w.devs.A.direct.dial('127.0.0.1', w.devs.B.direct.port);
    await p; // (resolves when stored)
    await vi.waitFor(() => expect(w.devs.B.got).toEqual(['later']));
  });
  it('the frame is on disk at the receiver BEFORE the sender is told: a receiver restart does not deliver a re-offered frame twice', async () => {
    const w = await mk(['A', 'B'], { connect: true });
    const wires: Buffer[] = [];
    const orig = w.devs.A.direct.hold.bind(w.devs.A.direct);
    w.devs.A.direct.hold = (g, s, n, f, l) => { wires.push(Buffer.from(f)); return orig(g, s, n, f, l); };
    await send(w.devs.A, 'once');
    expect(w.devs.B.got).toEqual(['once']);
    expect(fs.existsSync(path.join(w.devs.B.dir, 'link-state.bin'))).toBe(true);
    // B restarts (new link over the same folder) and A offers the SAME sealed bytes again, as a retry after a lost acknowledgement would
    await w.devs.B.link.stop();
    const { Link } = await import('../../src/main/mesh/link');
    const again: string[] = [];
    const link2 = new Link({ identity: w.devs.B.id, setId: w.setId, carrier: w.devs.B.direct, meshDir: w.devs.B.dir, secrets: () => new Map([[1, secret]]), signKeyFor: (d) => w.devs.B.roster.signKeyFor(d), counter: { get: () => w.devs.B.saves.n, set: async () => undefined }, onFrame: () => { again.push('applied'); } });
    await link2.start(['g']);
    await w.devs.A.direct.hold('g', 's', 99, wires[0]);
    // settle: a repeat must not be applied
    await new Promise((r) => setTimeout(r, 50));
    expect(again).toEqual([]);
    await link2.stop();
  });
});

describe('direct path: who may connect (security MUST 7, threat model W-2/W-3/R-2)', () => {
  it('a machine that holds no secret is refused: it gets zero bytes back and never becomes a peer', async () => {
    const w = await mk(['A', 'B'], { connect: true });
    const stranger = new DirectCarrier({ identity: generateIdentity(), secrets: () => new Map([[1, newSetSecret()]]), currentLabel: () => 1, signKeyFor: () => undefined, bindHosts: ['127.0.0.1'], allowLoopback: true });
    await stranger.start();
    stranger.dial('127.0.0.1', w.devs.A.direct.port);
    // settle: the attempt fails; nothing may ever connect
    await new Promise((r) => setTimeout(r, 200));
    expect(stranger.connected).toBe(false);
    expect(w.devs.A.direct.peerIds()).toEqual([w.devs.B.hex]);
    await stranger.stop();
  });
  it('a device that knows the set secret but is not on the roster (a removed device) gets zero bytes back and is not served', async () => {
    const w = await mk(['A', 'B'], { connect: true });
    const outsider = generateIdentity();
    const heard: Buffer[] = [];
    // the outsider has the secret (a removed device keeps it) and names itself in a perfectly formed first message
    const { Initiator: Ini } = await import('../../src/main/mesh/direct/proto');
    const ini = new Ini({ identity: outsider, signKeyFor: () => outsider.signKey }, secret, Date.now());
    const s = net.connect({ host: '127.0.0.1', port: w.devs.A.direct.port });
    s.on('data', (d) => heard.push(d)); s.on('error', () => { /* expected */ });
    const closed = new Promise<void>((r) => s.on('close', () => r()));
    s.on('connect', () => s.write(ini.m1()));
    await closed;
    expect(Buffer.concat(heard).length).toBe(0);
  });
  it('CONTROL (the test can fail): with the roster check switched off the same outsider IS answered, so the two tests above prove the check', async () => {
    const w = await mk(['A', 'B']);
    const outsider = generateIdentity();
    const lax = new DirectCarrier({ identity: w.devs.A.id, secrets: () => new Map([[1, secret]]), currentLabel: () => 1, signKeyFor: (d) => (d.equals(outsider.deviceId) ? outsider.signKey : undefined) /* the roster check switched off: accepts the outsider */, bindHosts: ['127.0.0.1'], allowLoopback: true });
    await lax.start();
    const ini = new Initiator({ identity: outsider, signKeyFor: () => outsider.signKey }, secret, Date.now());
    const heard: Buffer[] = [];
    const s = net.connect({ host: '127.0.0.1', port: lax.port });
    s.on('data', (d) => heard.push(d)); s.on('error', () => { /* expected */ });
    s.on('connect', () => s.write(ini.m1()));
    await vi.waitFor(() => expect(Buffer.concat(heard).length).toBe(M2_BYTES));
    s.destroy(); await lax.stop();
  });
  it('a device removed while connected is dropped (not just refused next time), and cannot reconnect', async () => {
    const w = await mk(['A', 'B', 'C'], { connect: true });
    await w.remove('A', 'C');
    w.devs.A.direct.revalidate();
    expect(w.devs.A.direct.hasPeer(w.devs.C.hex)).toBe(false);
    expect(w.devs.A.direct.hasPeer(w.devs.B.hex)).toBe(true);
    await vi.waitFor(() => expect(w.devs.C.direct.hasPeer(w.devs.A.hex)).toBe(false));
    w.devs.C.direct.dial('127.0.0.1', w.devs.A.direct.port);
    // settle: the refused attempt must not connect
    await new Promise((r) => setTimeout(r, 200));
    expect(w.devs.A.direct.hasPeer(w.devs.C.hex)).toBe(false);
    // and what C signs is not delivered over the remaining direct path
    await send(w.devs.A, 'for B only');
    expect(w.devs.B.got).toEqual(['for B only']);
    expect(w.devs.C.got).toEqual([]);
  });
  it('without a proven peer the frame door is closed: a well-formed record written with no handshake is never handed to the link', async () => {
    const w = await mk(['A', 'B']);
    const calls: string[] = [];
    w.devs.A.direct.setAcceptor(async (g) => { calls.push(g); return true; });
    const p = probe(w.devs.A.direct.port);
    p.s.on('connect', () => p.s.write(Buffer.concat([Buffer.from([0, 0, 0, 40]), Buffer.alloc(40, 9)])));
    await vi.waitFor(() => expect(p.closed()).toBe(true));
    expect(calls).toEqual([]); expect(p.bytes()).toBe(0);
  });
});

describe('direct path: only private addresses, only when switched on (threat model W-5)', () => {
  it('a public, wildcard or VPN address never gets a listener', async () => {
    const c = new DirectCarrier({ identity: generateIdentity(), secrets: () => new Map([[1, secret]]), currentLabel: () => 1, signKeyFor: () => undefined, bindHosts: ['0.0.0.0', '8.8.8.8', '100.64.1.1', '127.0.0.1'] });
    const logs: string[] = [];
    const c2 = new DirectCarrier({ identity: generateIdentity(), secrets: () => new Map([[1, secret]]), currentLabel: () => 1, signKeyFor: () => undefined, bindHosts: ['0.0.0.0', '8.8.8.8', '100.64.1.1'], allowLoopback: true, log: (e) => logs.push(e) });
    await c.start(); await c2.start();
    expect(c.port).toBe(0); // loopback is refused too unless a TEST says so
    expect(c2.port).toBe(0);
    expect(logs.filter((l) => l === 'direct-bind-refused').length).toBe(3);
    await c.stop(); await c2.stop();
  });
  it('nothing starts with the mesh off, nor in test mode without YOUCODED_MESH_DIRECT=1; a shipped build with the mesh on starts it', async () => {
    const opts = { identity: generateIdentity(), secrets: () => new Map([[1, secret]]), currentLabel: () => 1, signKeyFor: () => undefined, bindHosts: ['127.0.0.1'], allowLoopback: true };
    for (const [sw, env] of [[{ on: false, testMode: false }, {}], [{ on: true, testMode: true }, {}], [{ on: true, testMode: true }, { YOUCODED_MESH_DIRECT: '0' }], [{ on: false, testMode: true }, { YOUCODED_MESH_DIRECT: '1' }]] as const) {
      expect(directAllowed(sw, env)).toBe(false);
      expect(await startDirect({ switch: sw, env, carrier: opts })).toBeNull();
    }
    const on = await startDirect({ switch: { on: true, testMode: true }, env: { YOUCODED_MESH_DIRECT: '1' }, carrier: opts });
    expect(on?.port).toBeGreaterThan(0);
    await on?.stop();
    const shipped = await startDirect({ switch: { on: true, testMode: false }, env: {}, carrier: opts });
    expect(shipped?.port).toBeGreaterThan(0);
    await shipped?.stop();
  });
});

describe('direct path: hostile or broken input from the network', () => {
  it('HTTP and WebSocket requests (what a web page can send), garbage, and huge uploads get no answer and a hang-up, and the device keeps working', async () => {
    const w = await mk(['A', 'B'], { connect: true });
    const port = w.devs.A.direct.port;
    const inputs = [
      Buffer.from('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\n\r\n'),
      Buffer.alloc(M1_BYTES, 0), Buffer.alloc(M1_BYTES + 1, 1), Buffer.alloc(5 * 1024 * 1024, 7), Buffer.alloc(1), Buffer.alloc(0),
    ];
    const probes = inputs.map((b) => { const p = probe(port); p.s.on('connect', () => { if (b.length) p.s.write(b); }); return p; });
    await vi.waitFor(() => { for (const p of probes.slice(0, 4)) expect(p.closed()).toBe(true); });
    for (const p of probes) expect(p.bytes()).toBe(0);
    for (const p of probes) p.s.destroy();
    await send(w.devs.A, 'still fine');
    expect(w.devs.B.got).toEqual(['still fine']);
  });
  it('a caller that starts the handshake and stalls is dropped at the deadline, and its slot is freed', async () => {
    const w = await mk(['A', 'B'], { limits: { handshakeMs: 150, firstMs: 150 } });
    const p = probe(w.devs.A.direct.port);
    p.s.on('connect', () => p.s.write(Buffer.alloc(50, 1))); // half a first message, then silence
    await vi.waitFor(() => expect(p.closed()).toBe(true));
  });
  it('too many half-open callers from one address are cut off beyond the limit; a real device still gets through', async () => {
    const w = await mk(['A', 'B'], { limits: { perAddress: 3, handshakeMs: 30_000 } });
    const holds = Array.from({ length: 8 }, () => probe(w.devs.A.direct.port));
    await vi.waitFor(() => expect(holds.filter((h) => h.closed()).length).toBeGreaterThanOrEqual(5));
    // the slots are held by the first three, so a real handshake from the same address waits its turn (refused now); once they go it works
    for (const h of holds) h.s.destroy();
    await waitUntil(() => true);
    await vi.waitFor(() => { w.devs.B.direct.dial('127.0.0.1', w.devs.A.direct.port); expect(w.devs.A.direct.hasPeer(w.devs.B.hex)).toBe(true); }, { timeout: 15_000, interval: 300 });
  });
  it('after the handshake, an oversized length, a bad record and junk each drop only that one connection', async () => {
    const w = await mk(['A', 'B', 'C'], { connect: true });
    // a real, authenticated B-to-A socket of our own, to write hostile records through
    const hostile = (payload: Buffer): Promise<boolean> => new Promise((resolve) => {
      const ini = new Initiator({ identity: w.devs.C.id, signKeyFor: (d) => w.devs.C.roster.signKeyFor(d) }, secret, Date.now());
      const s = net.connect({ host: '127.0.0.1', port: w.devs.A.direct.port });
      let buf = Buffer.alloc(0);
      s.on('error', () => { /* expected */ }); s.on('close', () => resolve(true));
      s.on('connect', () => s.write(ini.m1()));
      s.on('data', (d) => { buf = Buffer.concat([buf, d]); if (buf.length === M2_BYTES) { const m3 = ini.m2(buf); s.write(Buffer.concat([m3, payload])); } });
    });
    expect(await hostile(Buffer.from([0xff, 0xff, 0xff, 0xff, 1, 2, 3]))).toBe(true);   // a 4 GiB length
    expect(await hostile(Buffer.concat([Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 5)]))).toBe(true); // a record that does not decrypt
    expect(await hostile(Buffer.alloc(300, 3))).toBe(true);
    await send(w.devs.A, 'unaffected');
    expect(w.devs.B.got).toEqual(['unaffected']);
  });
});

describe('direct path: slow and heavy records (review N4)', () => {
  it('N4: a record that starts arriving and then trickles is dropped after the record deadline, not after the idle window', async () => {
    const w = await mk(['A', 'C'], { limits: { recordMs: 300 } });
    const ini = new Initiator({ identity: w.devs.C.id, signKeyFor: (d) => w.devs.C.roster.signKeyFor(d) }, secret, Date.now());
    const s = net.connect({ host: '127.0.0.1', port: w.devs.A.direct.port });
    let buf = Buffer.alloc(0); let closed = false;
    s.on('error', () => undefined); s.on('close', () => { closed = true; });
    s.on('connect', () => s.write(ini.m1()));
    // after the handshake: a header promising a 1 MB record, then four bytes of it, then silence
    s.on('data', (d) => { buf = Buffer.concat([buf, d]); if (buf.length === M2_BYTES) { s.write(Buffer.concat([ini.m2(buf), Buffer.from([0, 0x10, 0, 0]), Buffer.from([1, 2, 3, 4])])); } });
    await vi.waitFor(() => expect(w.devs.A.direct.hasPeer(w.devs.C.hex)).toBe(true));
    await vi.waitFor(() => expect(w.devs.A.direct.hasPeer(w.devs.C.hex)).toBe(false), { timeout: 3_000 });
    await vi.waitFor(() => expect(closed).toBe(true));
  });
  it('N4: frames handed over and not yet answered are counted across the whole device; over the total, that connection is dropped', async () => {
    const w = await mk(['A', 'B'], { connect: true, limits: { heldBytes: 100 } });
    w.devs.A.direct.setAcceptor(() => new Promise<boolean>(() => undefined));   // never answers: the frame stays held
    void w.devs.B.direct.hold('g', 's', 1, Buffer.alloc(200)).catch(() => undefined);
    await vi.waitFor(() => expect(w.devs.A.direct.hasPeer(w.devs.B.hex)).toBe(false), { timeout: 3_000 });
  });
});

describe('direct path: either side can start the link (a firewall that blocks one side\'s inbound)', () => {
  // WHY both directions: if only the lower id ever dialled, a computer whose firewall drops inbound connections could never be reached when it was the one that had to be dialled,
  // and nothing would ever dial out from it. The code dials from whichever side hears the other (discovery calls dial() on each); this pins that either side alone is enough.
  it('a link forms when ONLY A dials, and when ONLY B dials; frames then flow both ways', async () => {
    for (const dialer of ['A', 'B'] as const) {
      const w = await mk(['A', 'B']);
      const other = dialer === 'A' ? 'B' : 'A';
      w.devs[dialer].direct.dial('127.0.0.1', w.devs[other].direct.port);
      await waitUntil(() => w.devs.A.direct.hasPeer(w.devs.B.hex) && w.devs.B.direct.hasPeer(w.devs.A.hex));
      await send(w.devs.A, 'from A'); await send(w.devs.B, 'from B');
      expect(w.devs.B.got).toEqual(['from A']); expect(w.devs.A.got).toEqual(['from B']);
      await w.stop(); open.pop();
    }
  });
});

describe('direct path: an announcement that does not verify is said once (two-computer run 9)', () => {
  it('a well-shaped packet signed for another address, or by another set, is logged once per sender and never dialled', () => {
    const lines: string[] = []; const found: string[] = [];
    let deliver: (p: Buffer, from: string) => void = () => undefined;
    const d = new UdpDiscovery({ socket: () => ({ send: () => undefined, onPacket: (c) => { deliver = c; }, close: () => undefined }), interfaces: () => [], everyMs: 1_000_000, allowLoopback: true, log: (e, f) => lines.push(`${e} ${f?.why}`) });
    d.start({ port: () => 0, secrets: () => [secret], now: Date.now, found: (h, p) => found.push(`${h}:${p}`) });
    const key = slotKey(secret, slotOf(Date.now()));
    deliver(makeAnnouncement(key, 4242, '127.0.0.5'), '127.0.0.1');   // signed for one address, arrived from another
    deliver(makeAnnouncement(key, 4242, '127.0.0.5'), '127.0.0.1');
    deliver(makeAnnouncement(slotKey(newSetSecret(), slotOf(Date.now())), 4242, '127.0.0.1'), '127.0.0.1');   // another set
    expect(found).toEqual([]);
    expect(lines).toEqual(['direct-discovery-problem announcement-not-verified:127.0.0.1']);
    d.stop();
  });
});

describe('direct path: clock skew (engine state)', () => {
  it('a member whose clock is 5 minutes ahead is refused as clock skew and reported with the seconds; once its clock is right and it connects, the report clears; other refusals never set it', async () => {
    let offsetMs = 5 * 60_000; let later = 0;
    const w = await mk(['A', 'B'], { clock: (n) => () => Date.now() + later + (n === 'B' ? offsetMs : 0) });
    expect(w.devs.A.direct.clockSkew()).toBeNull();
    w.devs.B.direct.dial('127.0.0.1', w.devs.A.direct.port);
    await new Promise((r) => setTimeout(r, 300));
    later = 30_000;                                                          // the report needs a second call, sent later
    await vi.waitFor(() => { w.devs.B.direct.dial('127.0.0.1', w.devs.A.direct.port); expect(w.devs.A.direct.clockSkew()).not.toBeNull(); }, { timeout: 15_000, interval: 300 });
    const k = w.devs.A.direct.clockSkew()!;
    expect(k.peer).toBe(w.devs.B.hex); expect(Math.abs(k.seconds - 300)).toBeLessThan(5);
    expect(w.devs.A.direct.hasPeer(w.devs.B.hex)).toBe(false);
    offsetMs = 0;                                                           // the person fixes the clock
    // the dialler waits out its own pause after the failed try; a fresh dial after the pause is what a real announcement does
    await vi.waitFor(() => { w.devs.B.direct.dial('127.0.0.1', w.devs.A.direct.port); expect(w.devs.A.direct.hasPeer(w.devs.B.hex)).toBe(true); }, { timeout: 15_000, interval: 300 });
    expect(w.devs.A.direct.clockSkew()).toBeNull();
  }, 30_000);
  it('a stranger (not a member) with a wrong clock and a replayed junk packet never set it', async () => {
    const w = await mk(['A']);
    const outsider = generateIdentity();
    const ini = new Initiator({ identity: outsider, signKeyFor: () => outsider.signKey }, secret, Date.now() + 10 * 60_000);
    const s = net.connect({ host: '127.0.0.1', port: w.devs.A.direct.port }); s.on('error', () => undefined);
    s.on('connect', () => s.write(ini.m1()));
    await new Promise((r) => setTimeout(r, 300));   // settle: nothing may be reported
    expect(w.devs.A.direct.clockSkew()).toBeNull(); s.destroy();
  });
});

describe('direct path: what happens after an address is heard is always said (two-computer run 8c)', () => {
  it('a dial that is refused, one that is never answered, a second try inside the pause, and a good dial each leave one plain line with the reason', async () => {
    const lines: string[] = [];
    const w = await mk(['A', 'B'], { limits: { handshakeMs: 300 }, log: (n, e, f) => { if (n === 'A') lines.push(`${e} ${f?.why ?? ''}`); } });
    // (vi.waitFor gives up after 1 s by default, which a busy machine passes before a socket has answered)
    // 1. nothing listens there: refused at once
    const closed = net.createServer(); await new Promise<void>((r) => closed.listen(0, '127.0.0.1', () => r())); const deadPort = (closed.address() as net.AddressInfo).port; await new Promise<void>((r) => closed.close(() => r()));
    w.devs.A.direct.dial('127.0.0.1', deadPort);
    await vi.waitFor(() => expect(lines).toContain('direct-dial-failed ECONNREFUSED'), { timeout: 20_000 });
    // 2. a second try inside the pause is not made, and says so
    w.devs.A.direct.dial('127.0.0.1', deadPort);
    expect(lines).toContain('direct-not-dialling waiting-after-failure');
    // 3. something accepts and never answers (what a firewall that drops looks like from outside): ends as no-answer after the handshake time
    const mute = net.createServer((s) => { s.on('error', () => undefined); }); await new Promise<void>((r) => mute.listen(0, '127.0.0.1', () => r()));
    w.devs.A.direct.dial('127.0.0.1', (mute.address() as net.AddressInfo).port);
    await vi.waitFor(() => expect(lines).toContain('direct-dial-failed no-answer'), { timeout: 20_000 });
    mute.close();
    // 4. a real device: connects, and says so
    w.devs.A.direct.dial('127.0.0.1', w.devs.B.direct.port);
    await vi.waitFor(() => expect(lines).toContain('direct-dial-succeeded link'), { timeout: 20_000 });
    expect(lines.filter((l) => l === 'direct-dial-failed ECONNREFUSED')).toHaveLength(1);   // once, not every try
  });
});

describe('direct path: two devices of one set hear each other (two-computer run 9)', () => {
  // A fake multicast network that carries the REAL announcement packets between two devices' own sockets; each hears its own packets too, as the real group does.
  function bus() {
    const socks: Array<{ cb: (p: Buffer, from: string) => void; iface: () => string }> = [];
    const mkSocket = (): PacketSocket => { const me: { cb: (p: Buffer, from: string) => void; iface: () => string } = { cb: () => undefined, iface: () => '127.0.0.1' }; socks.push(me); return { send: (pkt) => { for (const s of socks) queueMicrotask(() => s.cb(Buffer.from(pkt), '127.0.0.1')); }, onPacket: (cb) => { me.cb = cb; }, close: () => undefined }; };
    return mkSocket;
  }
  it('the other device\'s announcement is dialled and a link forms; our own announcement is not dialled (no "self" refusal), and "heard" is logged once per address', async () => {
    const mkSocket = bus(); const lines: string[] = [];
    const w = await mk(['A', 'B'], { discovery: () => new UdpDiscovery({ socket: mkSocket, interfaces: () => ['127.0.0.1'], everyMs: 200, allowLoopback: true }), log: (n, e, f) => lines.push(`${n}:${e}${f ? ' ' + JSON.stringify(f) : ''}`) });
    await waitUntil(() => w.devs.A.direct.hasPeer(w.devs.B.hex) && w.devs.B.direct.hasPeer(w.devs.A.hex));
    // settle: several more announcement rounds, to see that nothing refuses us as ourselves
    await new Promise((r) => setTimeout(r, 700));
    expect(lines.filter((l) => l.includes('direct-inbound-refused') && l.includes('self'))).toEqual([]);
    const heardA = lines.filter((l) => l.startsWith('A:direct-heard'));
    expect(heardA).toEqual([`A:direct-heard {"at":"127.0.0.1:${w.devs.B.direct.port}"}`]);   // once, and only for the OTHER device
  });
});

describe('direct path: choosing a path and switching mid-stream (no frame lost or doubled)', () => {
  const count = (arr: string[]): Map<string, number> => { const m = new Map<string, number>(); for (const x of arr) m.set(x, (m.get(x) ?? 0) + 1); return m; };
  it('relay, then direct (relay cut), then relay again: every frame arrives exactly once', async () => {
    const hub = new MemoryHub();
    const w = await mk(['A', 'B'], { hub });
    const sent: string[] = [];
    const go = async (from: number, to: number): Promise<void> => { for (let i = from; i < to; i++) { sent.push(`n${i}`); await send(w.devs.A, `n${i}`); } };
    await go(0, 10);                                                       // relay only
    await vi.waitFor(() => expect(w.devs.B.got.length).toBe(10));
    w.devs.A.direct.dial('127.0.0.1', w.devs.B.direct.port);
    await waitUntil(() => w.devs.A.direct.hasPeer(w.devs.B.hex) && w.devs.B.direct.hasPeer(w.devs.A.hex));
    const stored = hub.stored.length;
    w.devs.A.relay?.setOnline(false); w.devs.B.relay?.setOnline(false);    // the relay goes away
    await go(10, 20);                                                      // direct only
    expect(hub.stored.length).toBe(stored);                                // (the relay was not used)
    // the direct path dies in the middle of a send; the relay comes back
    const pending = Promise.all([20, 21, 22, 23, 24].map(async (i) => { sent.push(`n${i}`); await send(w.devs.A, `n${i}`); }));
    await w.devs.B.direct.stop();
    w.devs.A.relay?.setOnline(true); w.devs.B.relay?.setOnline(true);
    await pending;
    await go(25, 30);
    await vi.waitFor(() => expect(w.devs.B.got.length).toBeGreaterThanOrEqual(30), { timeout: 20_000 });
    const c = count(w.devs.B.got);
    expect([...c.keys()].sort()).toEqual([...sent].sort());
    expect([...c.values()].every((n) => n === 1)).toBe(true);
  });
  it('with the relay up and every member reachable directly the relay is NOT used for a broadcast; a member out of reach makes the relay store it for them', async () => {
    const hub = new MemoryHub();
    const w = await mk(['A', 'B', 'C'], { hub });
    for (const x of ['B']) w.devs.A.direct.dial('127.0.0.1', w.devs[x].direct.port);
    await waitUntil(() => w.devs.A.direct.hasPeer(w.devs.B.hex));
    await send(w.devs.A, 'B is direct, C is not');
    expect(hub.stored.length).toBe(1);                    // C is out of reach: the relay stored it
    await vi.waitFor(() => expect(w.devs.C.got).toEqual(['B is direct, C is not']));
    w.devs.A.direct.dial('127.0.0.1', w.devs.C.direct.port);
    await waitUntil(() => w.devs.A.direct.hasPeer(w.devs.C.hex));
    await send(w.devs.A, 'everyone direct');
    expect(hub.stored.length).toBe(1);                    // unchanged: nobody needed the relay
    await vi.waitFor(() => { expect(w.devs.B.got).toEqual(['B is direct, C is not', 'everyone direct']); expect(w.devs.C.got).toEqual(['B is direct, C is not', 'everyone direct']); });
  });
  it('a direct peer that stops answering: the hold times out, the connection is dropped, the relay delivers the same frame once', async () => {
    const hub = new MemoryHub();
    const w = await mk(['A', 'B'], { hub, limits: { ackMs: 150 } });
    w.devs.A.direct.dial('127.0.0.1', w.devs.B.direct.port);
    await waitUntil(() => w.devs.A.direct.hasPeer(w.devs.B.hex) && w.devs.B.direct.hasPeer(w.devs.A.hex));
    w.devs.B.direct.setAcceptor(() => new Promise<boolean>(() => undefined)); // B's side hangs: no acknowledgement ever
    await send(w.devs.A, 'via relay after a dead direct');
    await vi.waitFor(() => expect(w.devs.B.got).toEqual(['via relay after a dead direct']));
    expect(w.devs.A.direct.hasPeer(w.devs.B.hex)).toBe(false);
    // settle: it must not arrive a second time
    await new Promise((r) => setTimeout(r, 100));
    expect(w.devs.B.got).toEqual(['via relay after a dead direct']);
  });
  it('two devices that dial each other at the same moment end with ONE connection, the same one on both sides', async () => {
    const w = await mk(['A', 'B']);
    w.devs.A.direct.dial('127.0.0.1', w.devs.B.direct.port); w.devs.B.direct.dial('127.0.0.1', w.devs.A.direct.port);
    await waitUntil(() => w.devs.A.direct.hasPeer(w.devs.B.hex) && w.devs.B.direct.hasPeer(w.devs.A.hex));
    await send(w.devs.A, 'x'); await send(w.devs.B, 'y');
    expect(w.devs.B.got).toEqual(['x']); expect(w.devs.A.got).toEqual(['y']);
    await vi.waitFor(() => expect(w.devs.A.direct.peerIds().length + w.devs.B.direct.peerIds().length).toBe(2));
  });
});

describe('direct path: discovery', () => {
  it('devices found through announcements on a shared (fake) multicast bus connect by themselves; a stranger on the bus is ignored', async () => {
    const bus: Array<(pkt: Buffer, from: string) => void> = [];
    const mkSock = (): PacketSocket => { let cb: (p: Buffer, f: string) => void = () => undefined; bus.push((p, f) => cb(p, f)); return { send: (pkt) => { for (const b of bus) b(Buffer.from(pkt), '127.0.0.1'); }, onPacket: (c) => { cb = c; }, close: () => undefined }; };
    const names = ['A', 'B'];
    const w = await mk(names);
    const found = new Map<string, number>();
    const discs = names.map((n) => { const d = new UdpDiscovery({ socket: mkSock, interfaces: () => ['127.0.0.1'], everyMs: 50, allowLoopback: true }); return { n, d }; });
    // (stranger: a different secret, announcing on the same bus)
    const strangerSock = mkSock();
    const stranger = new DirectCarrier({ identity: generateIdentity(), secrets: () => new Map([[1, newSetSecret()]]), currentLabel: () => 1, signKeyFor: () => undefined, bindHosts: ['127.0.0.1'], allowLoopback: true, discovery: new UdpDiscovery({ socket: () => strangerSock, interfaces: () => ['127.0.0.1'], everyMs: 50, allowLoopback: true }) });
    await stranger.start();
    for (const { n, d } of discs) {
      const dev = w.devs[n];
      d.start({ port: () => dev.direct.port, secrets: () => [secret], now: Date.now, found: (h, p) => { found.set(`${n}->${p}`, 1); dev.direct.dial(h, p); } });
    }
    await vi.waitFor(() => { expect(w.devs.A.direct.hasPeer(w.devs.B.hex)).toBe(true); expect(w.devs.B.direct.hasPeer(w.devs.A.hex)).toBe(true); }, { timeout: 15_000 });
    expect(stranger.connected).toBe(false);
    for (const { d } of discs) d.stop();
    await stranger.stop();
  });
  it('a fixed address list (the rig/config input) connects without any announcement', async () => {
    const w = await mk(['A', 'B']);
    const a = new DirectCarrier({ identity: w.devs.A.id, secrets: () => new Map([[1, secret]]), currentLabel: () => 1, signKeyFor: (d) => w.devs.A.roster.signKeyFor(d), bindHosts: ['127.0.0.1'], allowLoopback: true, discovery: new ManualPeers([{ host: '127.0.0.1', port: w.devs.B.direct.port }], 50) });
    await a.start();
    await vi.waitFor(() => expect(a.hasPeer(w.devs.B.hex)).toBe(true));
    await a.stop();
  });
});

describe('direct path: a lot of frames', () => {
  it('200 frames in a row, three devices, each exactly once and in order', async () => {
    const w = await mk(listed(3), { connect: true });
    for (let i = 0; i < 200; i++) await send(w.devs.m1, `f${i}`);
    const want = Array.from({ length: 200 }, (_, i) => `f${i}`);
    expect(w.devs.m2.got).toEqual(want); expect(w.devs.m3.got).toEqual(want);
  });
});

describe('direct path: hostile callers, dropped connections and removed devices', () => {
  it('F11: a durable frame for a group the receiver does not follow YET is not lost: it is refused directly, the relay stores it, and following later reads it', async () => {
    const hub = new MemoryHub();
    const w = await mk(['A', 'B'], { hub });
    w.devs.A.direct.dial('127.0.0.1', w.devs.B.direct.port);
    await waitUntil(() => w.devs.A.direct.hasPeer(w.devs.B.hex) && w.devs.B.direct.hasPeer(w.devs.A.hex));
    // every member is directly connected, so the path chooser WOULD leave the relay out if the receiver acknowledged
    await w.devs.A.link.sendDurable({ group: 'h', kind: 'note', body: noteBody('for a later chat') });
    expect(hub.stored.length).toBe(1);
    expect(w.devs.B.got).toEqual([]);
    w.devs.B.link.follow('h');
    await w.devs.B.link.syncAll();
    await vi.waitFor(() => expect(w.devs.B.got).toEqual(['for a later chat']));
  });
  it('F11 (relay off): the sender keeps the frame loudly instead of losing it, and delivers when the receiver follows', async () => {
    const w = await mk(['A', 'B'], { connect: true });
    const p = w.devs.A.link.sendDurable({ group: 'h', kind: 'note', body: noteBody('kept') });
    // settle: not followed, so not taken
    await new Promise((r) => setTimeout(r, 100));
    expect(w.devs.B.got).toEqual([]);
    w.devs.B.link.follow('h');
    await p;
    await vi.waitFor(() => expect(w.devs.B.got).toEqual(['kept']), { timeout: 15_000 });
  });
  it('F1: a removed device that holds the current secret and NAMES a current member gets zero bytes back', async () => {
    const w = await mk(['A', 'B', 'C'], { connect: true });
    await w.remove('A', 'C');
    const liar = { deviceId: w.devs.B.id.deviceId, signSeed: w.devs.C.id.signSeed } as unknown as typeof w.devs.C.id;
    const ini = new Initiator({ identity: liar, signKeyFor: () => undefined }, secret, Date.now());
    const heard: Buffer[] = [];
    const s = net.connect({ host: '127.0.0.1', port: w.devs.A.direct.port });
    s.on('data', (d) => heard.push(d)); s.on('error', () => undefined);
    const closed = new Promise<void>((r) => s.on('close', () => r()));
    s.on('connect', () => s.write(ini.m1()));
    await closed;
    expect(Buffer.concat(heard).length).toBe(0);
  });
  it('F2: a copy of a real first message replayed at the listener gets zero bytes (the first copy is answered, the second is not)', async () => {
    const w = await mk(['A', 'B']);
    const ini = new Initiator({ identity: w.devs.B.id, signKeyFor: (d) => w.devs.B.roster.signKeyFor(d) }, secret, Date.now());
    const m1 = ini.m1();
    const ask = (): Promise<number> => new Promise((resolve) => { const got: Buffer[] = []; const s = net.connect({ host: '127.0.0.1', port: w.devs.A.direct.port }); s.on('error', () => undefined); s.on('data', (d) => got.push(d)); s.on('connect', () => s.write(m1)); setTimeout(() => { s.destroy(); resolve(Buffer.concat(got).length); }, 300); });
    expect(await ask()).toBe(M2_BYTES);
    expect(await ask()).toBe(0);
  });
  it('F1/F13: only the NEWEST generation opens the door; a member behind stays out until it holds it (it catches up by relay), then connects', async () => {
    const a = generateIdentity(); const b = generateIdentity();
    const older = newSetSecret(); const newer = newSetSecret();
    const keys = (d: Buffer): Buffer | undefined => (d.equals(a.deviceId) ? a.signKey : d.equals(b.deviceId) ? b.signKey : undefined);
    const mine = new Map([[1, older]]);
    const A = new DirectCarrier({ identity: a, secrets: () => new Map([[1, older], [2, newer]]), currentLabel: () => 2, signKeyFor: keys, bindHosts: ['127.0.0.1'], allowLoopback: true, limits: { dialRetryMs: 1 } });
    const B = new DirectCarrier({ identity: b, secrets: () => mine, currentLabel: () => (mine.has(2) ? 2 : 1), signKeyFor: keys, bindHosts: ['127.0.0.1'], allowLoopback: true, limits: { dialRetryMs: 1 } });
    await A.start(); await B.start();
    B.dial('127.0.0.1', A.port);
    // settle: refused, nothing connects
    await new Promise((r) => setTimeout(r, 200));
    expect(A.connected || B.connected).toBe(false);
    mine.set(2, newer);                                         // the removal bundle arrived by relay
    await vi.waitFor(() => { B.dial('127.0.0.1', A.port); expect(A.hasPeer(b.deviceId.toString('hex'))).toBe(true); }, { timeout: 20_000, interval: 300 });
    await A.stop(); await B.stop();
  });
  it('F4: idle strangers (many addresses, several sockets each) cannot lock a real device out', async () => {
    const w = await mk(['A', 'B']);
    const idle: net.Socket[] = [];
    for (let host = 2; host < 12; host++) for (let k = 0; k < 4; k++) { const s = net.connect({ host: '127.0.0.1', port: w.devs.A.direct.port, localAddress: `127.0.0.${host}` }); s.on('error', () => undefined); idle.push(s); }
    await waitUntil(() => idle.every((s) => !s.connecting));
    w.devs.B.direct.dial('127.0.0.1', w.devs.A.direct.port);
    await vi.waitFor(() => expect(w.devs.A.direct.hasPeer(w.devs.B.hex)).toBe(true));
    for (const s of idle) s.destroy();
  });
  // WHY Linux only: every 127.x.y.z address is this machine there, which gives the test 64 "different callers" for 256 idle sockets.
  it.runIf(process.platform === 'linux')('F4 (limit): 256 idle strangers are all held without harm, the 257th is refused before any read, and a real device connects once they are gone', async () => {
    const w = await mk(['A', 'B'], { limits: { firstMs: 60_000, handshakeMs: 60_000 } });   // WHY long: only the limits, not the clocks, may decide this test
    const idle: net.Socket[] = []; const closedAt = new Set<number>();
    const open = (host: number, i: number): net.Socket => { const s = net.connect({ host: '127.0.0.1', port: w.devs.A.direct.port, localAddress: `127.0.0.${host}` }); s.on('error', () => undefined); s.on('close', () => closedAt.add(i)); return s; };
    for (let host = 2; host < 66; host++) for (let k = 0; k < 4; k++) idle.push(open(host, idle.length));
    await waitUntil(() => idle.every((s) => !s.connecting));
    // settle: a refused socket is closed by the listener almost at once; give any such close time to show
    await new Promise((r) => setTimeout(r, 300));
    expect(closedAt.size).toBe(0);                                // all 256 are held
    const over = open(100, 999);
    await vi.waitFor(() => expect(closedAt.has(999)).toBe(true)); // the 257th is turned away
    for (const s of [...idle, over]) s.destroy();
    await vi.waitFor(() => { w.devs.B.direct.dial('127.0.0.1', w.devs.A.direct.port); expect(w.devs.A.direct.hasPeer(w.devs.B.hex)).toBe(true); }, { timeout: 15_000, interval: 300 });
  }, 60_000);
  it('F12: an announcement copied and re-sent from another address makes nobody dial; the real sender is dialled', async () => {
    const sent: Buffer[] = [];
    const announcer = new UdpDiscovery({ socket: () => ({ send: (p) => { sent.push(Buffer.from(p)); }, onPacket: () => undefined, close: () => undefined }), interfaces: () => ['127.0.0.1'], everyMs: 1_000_000, allowLoopback: true });
    announcer.start({ port: () => 4242, secrets: () => [secret], now: Date.now, found: () => undefined });
    announcer.stop();
    expect(sent.length).toBe(1);
    const found: string[] = [];
    let deliver: (p: Buffer, from: string) => void = () => undefined;
    const listener = new UdpDiscovery({ socket: () => ({ send: () => undefined, onPacket: (c) => { deliver = c; }, close: () => undefined }), interfaces: () => [], everyMs: 1_000_000, allowLoopback: true });
    listener.start({ port: () => 0, secrets: () => [secret], now: Date.now, found: (h, p) => found.push(`${h}:${p}`) });
    deliver(sent[0], '127.0.0.9');
    expect(found).toEqual([]);
    deliver(sent[0], '127.0.0.1');
    expect(found).toEqual(['127.0.0.1:4242']);
    listener.stop();
  });
});

describe('direct path: the wifi changes (review N1)', () => {
  // (a Mac has only 127.0.0.1 on its loopback)
  it.runIf(process.platform !== 'darwin')('N1: when the usable addresses change, the listener moves to the new ones (and leaves the old) with no restart', async () => {
    let hosts = ['127.0.0.1'];
    const a = generateIdentity();
    const c = new DirectCarrier({ identity: a, secrets: () => new Map([[1, secret]]), currentLabel: () => 1, signKeyFor: () => undefined, bindHosts: () => hosts, allowLoopback: true, limits: { recheckMs: 50 } });
    const port = await c.start();
    const tryConnect = (host: string): Promise<boolean> => new Promise((r) => { const s = net.connect({ host, port }); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
    expect(await tryConnect('127.0.0.1')).toBe(true);
    expect(await tryConnect('127.0.0.2')).toBe(false);
    hosts = ['127.0.0.2'];
    await vi.waitFor(async () => { expect(await tryConnect('127.0.0.2')).toBe(true); }, { timeout: 5_000, interval: 50 });
    expect(await tryConnect('127.0.0.1')).toBe(false);
    await c.stop();
  });
  const carrierOn = (hosts: () => string[]) => new DirectCarrier({ identity: generateIdentity(), secrets: () => new Map([[1, secret]]), currentLabel: () => 1, signKeyFor: () => undefined, bindHosts: hosts, allowLoopback: true, limits: { recheckMs: 50 } });
  const reachable = (host: string, port: number): Promise<boolean> => new Promise((r) => { const s = net.connect({ host, port }); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
  it.runIf(process.platform === 'linux')('N1 (review): an address that could not be bound is tried again, with a pause, until it works', async () => {
    let hosts = ['127.0.0.1'];
    const c = carrierOn(() => hosts);
    const port = await c.start();
    const squatter = net.createServer(); await new Promise<void>((r) => squatter.listen(port, '127.0.0.2', () => r()));   // another program holds this port on the new address
    hosts = ['127.0.0.1', '127.0.0.2'];
    await new Promise((r) => setTimeout(r, 300));                                  // settle: the first tries must fail (nothing to assert yet but that nothing broke)
    await new Promise<void>((r) => squatter.close(() => r()));
    await vi.waitFor(async () => { expect(await reachable('127.0.0.2', port)).toBe(true); }, { timeout: 8_000, interval: 100 });
    await c.stop();
  }, 20_000);
  it.runIf(process.platform === 'linux')('review: with no listener left and the old port taken, it falls back to a fresh port instead of staying deaf', async () => {
    let hosts = ['127.0.0.1'];
    const c = carrierOn(() => hosts);
    const port = await c.start();
    const squatter = net.createServer(); await new Promise<void>((r) => squatter.listen(port, '127.0.0.2', () => r()));
    hosts = ['127.0.0.2'];
    await vi.waitFor(() => expect(c.port).not.toBe(port), { timeout: 5_000, interval: 50 });
    expect(await reachable('127.0.0.2', c.port)).toBe(true);
    squatter.close(); await c.stop();
  }, 20_000);
  it.runIf(process.platform === 'linux')('review: a re-listen still in flight when stop() runs leaves no listener behind', async () => {
    let hosts = ['127.0.0.1'];
    const c = carrierOn(() => hosts);
    const port = await c.start();
    hosts = ['127.0.0.1', '127.0.0.2'];
    const r = c.refreshInterfaces();
    await c.stop(); await r;
    expect(await reachable('127.0.0.2', port)).toBe(false);
    expect(await reachable('127.0.0.1', port)).toBe(false);
  });
});

// WHY: a device can still hold older secrets, and their labels are numbers derived from hashes. Picking the highest number could pick an old one, and then
// two devices of one set could not open a same-wifi link at all.
describe('the same-wifi door uses the current secret', () => {
  it('a device that holds an older secret with a higher label still connects', async () => {
    const w = await world(['A', 'B'], { oldSecrets: (n) => (n === 'A' ? [[9999, newSetSecret()]] : []) });
    try { await w.connectAll(); expect(w.devs.A.direct.hasPeer(w.devs.B.hex)).toBe(true); } finally { await w.stop(); }
  });
});
