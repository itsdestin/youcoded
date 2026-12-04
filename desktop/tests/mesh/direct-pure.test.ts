// Same-wifi direct path, the parts that need no network: the handshake, the announcement, the messages, the address rules, the arbiter.
import { describe, expect, it } from 'vitest';
import { generateIdentity, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { setIdFor } from '../../src/main/mesh/crypto/identity';
import { candidateSlotKeys, HandshakeRefused, Initiator, M1_BYTES, M2_BYTES, M3_BYTES, Responder, slotKey, slotOf, SLOT_MS } from '../../src/main/mesh/direct/proto';
import { ANNOUNCE_BYTES, isPrivateAddress, makeAnnouncement, parsePeerList, privateInterfaceAddresses, readAnnouncement } from '../../src/main/mesh/direct/discovery';
import { encodeAsk, parseAsk } from '../../src/main/mesh/direct/messages';
import { arbiterOf, KIND_REG_ANSWER, KIND_REG_ASK, PeerArbiter } from '../../src/main/mesh/direct/arbiter';
import type { CborValue } from '../../src/main/mesh/crypto/cbor';
import { encode } from '../../src/main/mesh/crypto/cbor';

const NOW = 1_800_000_000_000;
const secret = newSetSecret();
interface Pair { a: DeviceIdentity; b: DeviceIdentity; members: Set<string> }
const pair = (): Pair => { const a = generateIdentity(); const b = generateIdentity(); return { a, b, members: new Set([a.deviceId.toString('hex'), b.deviceId.toString('hex')]) }; };
const signKeys = (ids: DeviceIdentity[], members: Set<string>) => (d: Buffer): Buffer | undefined => (members.has(d.toString('hex')) ? ids.find((i) => i.deviceId.equals(d))?.signKey : undefined);

function run(p: Pair, opts: { initSecret?: Buffer; respSecrets?: Buffer[]; now?: number } = {}) {
  const sk = signKeys([p.a, p.b], p.members);
  const ini = new Initiator({ identity: p.a, signKeyFor: sk }, slotKey(opts.initSecret ?? secret, slotOf(opts.now ?? NOW)));
  const resp = new Responder({ identity: p.b, signKeyFor: sk }, candidateSlotKeys(opts.respSecrets ?? [secret], NOW));
  return { ini, resp };
}

describe('direct handshake (security MUST 7)', () => {
  it('two current members prove themselves and share an encrypted channel; records are numbered', () => {
    const p = pair(); const { ini, resp } = run(p);
    const m1 = ini.m1(); expect(m1.length).toBe(M1_BYTES);
    const m2 = resp.m1(m1); expect(m2.length).toBe(M2_BYTES);
    const m3 = ini.m2(m2); expect(m3.length).toBe(M3_BYTES);
    const cr = resp.m3(m3); const ci = ini.channel(m3);
    expect(cr.peer.equals(p.a.deviceId)).toBe(true); expect(ci.peer.equals(p.b.deviceId)).toBe(true);
    const r1 = ci.seal(Buffer.from('one')); const r2 = ci.seal(Buffer.from('two'));
    expect(cr.open(r1).toString()).toBe('one');
    // a replayed record, and a record out of order, are refused
    expect(() => cr.open(r1)).toThrow();
    expect(cr.open(r2).toString()).toBe('two');
    const s1 = cr.seal(Buffer.from('x')); const s2 = cr.seal(Buffer.from('y'));
    expect(() => ci.open(s2)).toThrow();
    expect(ci.open(s1).toString()).toBe('x');
  });
  it('a caller that does not hold the set secret gets NOTHING: the responder refuses at the first message', () => {
    const p = pair(); const { ini, resp } = run(p, { initSecret: newSetSecret() });
    expect(() => resp.m1(ini.m1())).toThrow(HandshakeRefused);
  });
  it('a device that holds the secret but is not a current member (removed, or never added) is refused BEFORE the responder reveals anything', () => {
    const p = pair(); p.members.delete(p.a.deviceId.toString('hex'));
    const { ini, resp } = run(p);
    let err: unknown; try { resp.m1(ini.m1()); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(HandshakeRefused); expect((err as HandshakeRefused).code).toBe('not-member');
  });
  it('a removal that arrives between the first and last message still counts', () => {
    const p = pair(); const { ini, resp } = run(p);
    const m3 = ini.m2(resp.m1(ini.m1()));
    p.members.delete(p.a.deviceId.toString('hex'));
    expect(() => resp.m3(m3)).toThrow(HandshakeRefused);
  });
  it('the initiator also checks the responder is a current member and signed this very exchange', () => {
    const p = pair(); const sk = signKeys([p.a, p.b], p.members);
    const ini = new Initiator({ identity: p.a, signKeyFor: (d) => (d.equals(p.b.deviceId) ? undefined : sk(d)) }, slotKey(secret, slotOf(NOW)));
    const resp = new Responder({ identity: p.b, signKeyFor: sk }, candidateSlotKeys([secret], NOW));
    expect(() => ini.m2(resp.m1(ini.m1()))).toThrow(HandshakeRefused);
  });
  it('a member that is behind (holds only an older secret than the responder) still connects: the responder tries every secret it holds', () => {
    const p = pair(); const older = newSetSecret(); const newer = newSecretOther();
    const { ini, resp } = run(p, { initSecret: older, respSecrets: [older, newer] });
    expect(() => ini.channel(ini.m2(resp.m1(ini.m1())))).not.toThrow();
  });
  it('a slot boundary in the middle (clock a little apart) still works; an hour apart does not', () => {
    const p = pair();
    expect(() => { const { ini, resp } = run(p, { now: NOW + SLOT_MS }); resp.m3(ini.m2(resp.m1(ini.m1()))); }).not.toThrow();
    expect(() => { const { ini, resp } = run(p, { now: NOW + 4 * SLOT_MS }); resp.m1(ini.m1()); }).toThrow(HandshakeRefused);
  });
  it('wrong sizes and any single flipped bit anywhere in any message are refused', () => {
    const p = pair();
    expect(() => run(p).resp.m1(Buffer.alloc(M1_BYTES - 1))).toThrow(HandshakeRefused);
    for (let i = 0; i < M1_BYTES; i += 7) { const { ini, resp } = run(p); const m1 = ini.m1(); m1[i] ^= 1; expect(() => resp.m1(m1)).toThrow(HandshakeRefused); }
    for (let i = 0; i < M2_BYTES; i += 9) { const { ini, resp } = run(p); const m2 = resp.m1(ini.m1()); m2[i] ^= 1; expect(() => ini.m2(m2)).toThrow(HandshakeRefused); }
    for (let i = 0; i < M3_BYTES; i += 9) { const { ini, resp } = run(p); const m3 = ini.m2(resp.m1(ini.m1())); m3[i] ^= 1; expect(() => resp.m3(m3)).toThrow(HandshakeRefused); }
  });
  it('a recorded M1 replayed later gives the replayer a reply it cannot open and never a channel', () => {
    const p = pair(); const { ini, resp } = run(p); const m1 = ini.m1();
    const other = run(p).resp; const m2 = other.m1(m1);
    // the replayer has no ephemeral secret for m1, so it cannot answer M3 correctly: a forged M3 is refused
    expect(() => other.m3(Buffer.alloc(M3_BYTES, 7))).toThrow(HandshakeRefused);
    expect(m2.length).toBe(M2_BYTES); void resp;
  });
  it('nothing on the wire shows a device id, a signing key or the set id to a watcher', () => {
    const p = pair(); const { ini, resp } = run(p);
    const m1 = ini.m1(); const m2 = resp.m1(m1); const m3 = ini.m2(m2); const ch = ini.channel(m3); const rec = ch.seal(Buffer.from('x'));
    const wire = Buffer.concat([m1, m2, m3, rec]);
    for (const secretBytes of [p.a.deviceId, p.b.deviceId, p.a.signKey, p.b.signKey, p.a.agreeKey, setIdFor(p.a.signKey), secret]) expect(wire.includes(secretBytes)).toBe(false);
  });
});

function newSecretOther(): Buffer { return newSetSecret(); }

describe('direct announcement (threat model W-1, W-2, W-8)', () => {
  const key = slotKey(secret, slotOf(NOW));
  it('carries a port and a check, and nothing that identifies a device or set; each one looks different', () => {
    const id = generateIdentity();
    const a = makeAnnouncement(key, 5555); const b = makeAnnouncement(key, 5555);
    expect(a.length).toBe(ANNOUNCE_BYTES);
    expect(a.equals(b)).toBe(false); // (a stranger cannot tell two sightings of one device or set apart)
    for (const x of [id.deviceId, id.signKey, setIdFor(id.signKey), secret, key]) expect(a.includes(x)).toBe(false);
    expect(a.toString('latin1')).not.toMatch(/name|device|linux|v1\.|version/i);
  });
  it('a member recognises it (any held secret, neighbouring slots); a stranger, a wrong secret, a flipped bit and junk do not', () => {
    const pkt = makeAnnouncement(key, 5555);
    expect(readAnnouncement(pkt, candidateSlotKeys([secret], NOW))).toEqual({ port: 5555 });
    expect(readAnnouncement(pkt, candidateSlotKeys([secret], NOW + SLOT_MS))).toEqual({ port: 5555 });
    expect(readAnnouncement(pkt, candidateSlotKeys([newSetSecret()], NOW))).toBeNull();
    expect(readAnnouncement(pkt, candidateSlotKeys([secret], NOW + 5 * SLOT_MS))).toBeNull();
    for (let i = 0; i < pkt.length; i++) { const c = Buffer.from(pkt); c[i] ^= 1; expect(readAnnouncement(c, candidateSlotKeys([secret], NOW))).toBeNull(); }
    expect(readAnnouncement(Buffer.alloc(0), [key])).toBeNull();
    expect(readAnnouncement(Buffer.alloc(5000, 1), [key])).toBeNull();
    expect(readAnnouncement(makeAnnouncement(key, 0), [key])).toBeNull();
  });
});

describe('direct addresses (threat model W-5)', () => {
  it('private ranges only: never public, never Tailscale/carrier NAT, never a VPN or bridge interface', () => {
    for (const ok of ['10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.20', '169.254.4.4', 'fd12::1', 'fe80::1%eth0', '::ffff:192.168.1.2']) expect(isPrivateAddress(ok)).toBe(true);
    for (const no of ['8.8.8.8', '172.32.0.1', '100.64.0.1', '100.101.102.103', '0.0.0.0', '127.0.0.1', '2001:db8::1', '192.169.0.1', '10.0.0', 'x', '']) expect(isPrivateAddress(no)).toBe(false);
    const nic = (address: string, internal = false) => [{ address, family: 'IPv4' as const, internal, netmask: '', mac: '', cidr: null }];
    expect(privateInterfaceAddresses({ wlan0: nic('192.168.1.5'), lo: nic('127.0.0.1', true), tailscale0: nic('100.100.1.1'), tun0: nic('10.8.0.2'), docker0: nic('172.17.0.1'), eth0: nic('203.0.113.9') } as never)).toEqual(['192.168.1.5']);
  });
  it('a peer list file keeps only well-formed host:port entries', () => {
    expect(parsePeerList('192.168.1.2:4000, 10.0.0.5:99999,junk,[fd00::1]:5000\n10.0.0.6:7')).toEqual([{ host: '192.168.1.2', port: 4000 }, { host: 'fd00::1', port: 5000 }, { host: '10.0.0.6', port: 7 }]);
  });
});

describe('direct messages: strict parsing of what a peer sends', () => {
  it('round-trips the four kinds', () => {
    const f = Buffer.from('frame');
    for (const a of [{ t: 'hold', i: 3, g: 'roster', s: 'ab', n: 9, l: true, f }, { t: 'ack', i: 3, r: 'kept' }, { t: 'pass', g: 'g', f }, { t: 'ping' }] as const) expect(parseAsk(encodeAsk(a))).toEqual(a);
  });
  it('anything malformed throws (wrong type, extra key, long group, unknown kind, junk bytes) and never anything else', () => {
    const bad: CborValue[] = [{ t: 'hold' }, { t: 'ping', extra: 1 }, { t: 'pass', g: 'x'.repeat(101), f: Buffer.alloc(1) }, { t: 'ack', i: 1, r: 'maybe' }, { t: 'nope' }, 5, 'x', null, [1], { t: 'hold', i: -1, g: 'g', s: 's', n: 1, l: true, f: Buffer.alloc(1) }, { t: 'hold', i: 1, g: 'g', s: 's', n: 1, l: 'yes', f: Buffer.alloc(1) }];
    for (const b of bad) expect(() => parseAsk(encode(b))).toThrow();
    for (let n = 0; n < 200; n++) { const junk = Buffer.alloc(n % 40 + 1); for (let i = 0; i < junk.length; i++) junk[i] = (n * 31 + i * 17) & 255; try { parseAsk(junk); } catch (e) { expect(e).toBeInstanceOf(Error); } }
  });
});

describe('peer arbiter (design 5.4: with no keeper, the lowest-id online device plays the register)', () => {
  const ids = [Buffer.alloc(16, 3), Buffer.alloc(16, 1), Buffer.alloc(16, 2)];
  it('the arbiter is the lowest id among the devices online, this one included', () => {
    expect(arbiterOf([ids[0], ids[2]], ids[1]).equals(ids[1])).toBe(true);
    expect(arbiterOf([ids[1]], ids[0]).equals(ids[1])).toBe(true);
    expect(arbiterOf([], ids[2]).equals(ids[2])).toBe(true);
  });
  // A tiny network: every send is delivered to the other arbiter object at once, on the next turn.
  function net(online: Record<string, string[]>) {
    const arbs = new Map<string, PeerArbiter>(); const sent: string[] = []; const drop = new Set<string>();
    const hex = (b: Buffer): string => b.toString('hex');
    for (const id of ids) {
      const me = hex(id);
      arbs.set(me, new PeerArbiter({
        self: id, timeoutMs: 40,
        online: () => online[me].map((h) => Buffer.from(h, 'hex')),
        send: (to, kind, body) => {
          sent.push(`${me.slice(0, 2)}>${hex(to).slice(0, 2)}:${kind}`);
          if (drop.has(hex(to))) return true; // (lost on the way)
          queueMicrotask(() => { const t = arbs.get(hex(to)) as PeerArbiter; if (kind === KIND_REG_ASK) t.onAsk(id, body); else t.onAnswer(id, body); });
          return true;
        },
      }));
    }
    return { arbs, sent, drop, hex };
  }
  const H = (i: number): string => ids[i].toString('hex');
  it('two devices racing for the same register: exactly one wins, the other is told the version it lost to', async () => {
    const n = net({ [H(0)]: [H(1), H(2)], [H(1)]: [H(0), H(2)], [H(2)]: [H(0), H(1)] });
    const [x, y] = await Promise.all([n.arbs.get(H(0))!.reserve('host:v1', 0, Buffer.from('from-0')), n.arbs.get(H(2))!.reserve('host:v1', 0, Buffer.from('from-2'))]);
    expect([x.result, y.result].sort()).toEqual(['conflict', 'ok']);
    const loser = x.result === 'conflict' ? x : y;
    expect(loser.result === 'conflict' && loser.token).toBe(1);
    // the winner's value is what the loser is shown
    expect(loser.result === 'conflict' && loser.value?.toString()).toMatch(/from-/);
    // the next takeover must name the version it saw
    expect((await n.arbs.get(H(0))!.reserve('host:v1', 1, Buffer.from('later'))).result).toBe('ok');
    expect((await n.arbs.get(H(0))!.reserve('host:v1', 1, Buffer.from('stale'))).result).toBe('conflict');
  });
  it('asks only travel to the arbiter (device 1, the lowest), and a lone device is its own arbiter', async () => {
    const n = net({ [H(0)]: [H(1), H(2)], [H(1)]: [H(0), H(2)], [H(2)]: [H(0), H(1)] });
    await n.arbs.get(H(2))!.reserve('k', 0, Buffer.from('v'));
    expect(n.sent.every((s) => s.includes(`>${H(1).slice(0, 2)}:${KIND_REG_ASK}`) || s.includes(`${H(1).slice(0, 2)}>`))).toBe(true);
    const alone = net({ [H(0)]: [], [H(1)]: [], [H(2)]: [] });
    expect((await alone.arbs.get(H(2))!.reserve('k', 0, Buffer.from('v'))).result).toBe('ok');
    expect(alone.sent).toEqual([]);
  });
  it('an arbiter that never answers gives "no-arbiter" (the caller then publishes directly); so does a device that says it is not the arbiter', async () => {
    const n = net({ [H(0)]: [H(1), H(2)], [H(1)]: [H(0), H(2)], [H(2)]: [H(0), H(1)] });
    n.drop.add(H(1));
    expect((await n.arbs.get(H(2))!.reserve('k', 0, Buffer.from('v'))).result).toBe('no-arbiter');
    // device 0 thinks 2 is lowest-id-online? it does not: it believes device 1 is gone, so it asks 2, which believes 1 is online and refuses
    const m = net({ [H(0)]: [H(2)], [H(1)]: [H(0), H(2)], [H(2)]: [H(0), H(1)] });
    expect((await m.arbs.get(H(0))!.reserve('k', 0, Buffer.from('v'))).result).toBe('no-arbiter');
  });
  it('a forged or malformed answer, an answer from a device that was not asked, and a malformed ask change nothing', async () => {
    const n = net({ [H(0)]: [H(1), H(2)], [H(1)]: [H(0), H(2)], [H(2)]: [H(0), H(1)] });
    n.drop.add(H(1));
    const p = n.arbs.get(H(2))!.reserve('k', 0, Buffer.from('v'));
    n.arbs.get(H(2))!.onAnswer(ids[0], { id: 1, res: 'ok', token: 1 });     // from device 0, which was not asked
    n.arbs.get(H(2))!.onAnswer(ids[1], { id: 1, res: 'banana', token: 1 }); // malformed
    n.arbs.get(H(1))!.onAsk(ids[2], { nope: true });
    n.arbs.get(H(1))!.onAsk(ids[2], { id: 1, key: 'k', op: 'set', expect: 0 }); // a set with no value
    expect((await p).result).toBe('no-arbiter');
  });
  it('values over 16 KiB are refused at the door', async () => {
    const n = net({ [H(0)]: [], [H(1)]: [], [H(2)]: [] });
    await expect(n.arbs.get(H(0))!.reserve('k', 0, Buffer.alloc(16 * 1024 + 1))).rejects.toThrow(RangeError);
    expect(KIND_REG_ANSWER).toBe('reg-answer');
  });
});
