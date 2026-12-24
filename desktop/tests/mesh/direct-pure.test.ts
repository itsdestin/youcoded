// Same-wifi direct path, the parts that need no network: the handshake, the announcement, the messages, the address rules, the arbiter.
import { describe, expect, it } from 'vitest';
import { generateIdentity, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { setIdFor } from '../../src/main/mesh/crypto/identity';
import { candidateSlotKeys, HandshakeRefused, Initiator, M1_BYTES, M1_WINDOW_MS, M2_BYTES, M3_BYTES, ReplayCache, Responder, slotKey, slotOf, SLOT_MS } from '../../src/main/mesh/direct/proto';
import { ANNOUNCE_BYTES, isLoopback, isPrivateAddress, looksLikeAnnouncement, makeAnnouncement, parsePeerList, privateInterfaceAddresses, readAnnouncement } from '../../src/main/mesh/direct/discovery';
import { encodeAsk, parseAsk } from '../../src/main/mesh/direct/messages';
import { arbiterOf, KIND_REG_ANSWER, KIND_REG_ASK, PeerArbiter } from '../../src/main/mesh/direct/arbiter';
import type { CborValue } from '../../src/main/mesh/crypto/cbor';
import { encode } from '../../src/main/mesh/crypto/cbor';

const NOW = 1_800_000_000_000;
const secret = newSetSecret();
interface Pair { a: DeviceIdentity; b: DeviceIdentity; members: Set<string> }
const pair = (): Pair => { const a = generateIdentity(); const b = generateIdentity(); return { a, b, members: new Set([a.deviceId.toString('hex'), b.deviceId.toString('hex')]) }; };
const signKeys = (ids: DeviceIdentity[], members: Set<string>) => (d: Buffer): Buffer | undefined => (members.has(d.toString('hex')) ? ids.find((i) => i.deviceId.equals(d))?.signKey : undefined);

function run(p: Pair, opts: { initSecret?: Buffer; respSecrets?: Buffer[]; now?: number; replay?: ReplayCache } = {}) {
  const sk = signKeys([p.a, p.b], p.members);
  const ini = new Initiator({ identity: p.a, signKeyFor: sk }, opts.initSecret ?? secret, opts.now ?? NOW);
  const resp = new Responder({ identity: p.b, signKeyFor: sk }, candidateSlotKeys(opts.respSecrets ?? [secret], NOW), NOW, opts.replay ?? new ReplayCache());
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
    const ini = new Initiator({ identity: p.a, signKeyFor: (d) => (d.equals(p.b.deviceId) ? undefined : sk(d)) }, secret, NOW);
    const resp = new Responder({ identity: p.b, signKeyFor: sk }, candidateSlotKeys([secret], NOW), NOW, new ReplayCache());
    expect(() => ini.m2(resp.m1(ini.m1()))).toThrow(HandshakeRefused);
  });
  it('only the NEWEST secret opens the door: a device holding only an older one (a removed device, or a member that is merely behind) gets nothing; the behind member catches up by relay', () => {
    const p = pair(); const older = newSetSecret(); const newer = newSecretOther();
    const { ini, resp } = run(p, { initSecret: older, respSecrets: [newer] });
    expect(() => resp.m1(ini.m1())).toThrow(HandshakeRefused);
  });
  it('a slot boundary in the middle (clock a little apart) still works; an hour apart does not', () => {
    const p = pair();
    expect(() => { const { ini, resp } = run(p, { now: NOW + 100_000 }); resp.m3(ini.m2(resp.m1(ini.m1()))); }).not.toThrow();
    expect(() => { const { ini, resp } = run(p, { now: NOW + 4 * SLOT_MS }); resp.m1(ini.m1()); }).toThrow(HandshakeRefused);
    expect(SLOT_MS).toBeGreaterThan(M1_WINDOW_MS);
  });
  it('wrong sizes and any single flipped bit anywhere in any message are refused', () => {
    const p = pair();
    expect(() => run(p).resp.m1(Buffer.alloc(M1_BYTES - 1))).toThrow(HandshakeRefused);
    for (let i = 0; i < M1_BYTES; i += 7) { const { ini, resp } = run(p); const m1 = ini.m1(); m1[i] ^= 1; expect(() => resp.m1(m1)).toThrow(HandshakeRefused); }
    for (let i = 0; i < M2_BYTES; i += 9) { const { ini, resp } = run(p); const m2 = resp.m1(ini.m1()); m2[i] ^= 1; expect(() => ini.m2(m2)).toThrow(HandshakeRefused); }
    for (let i = 0; i < M3_BYTES; i += 9) { const { ini, resp } = run(p); const m3 = ini.m2(resp.m1(ini.m1())); m3[i] ^= 1; expect(() => resp.m3(m3)).toThrow(HandshakeRefused); }
  });
  it('F1: a REMOVED device that holds the current secret and names a current member in its first message gets nothing, not even M2 (it cannot sign for the member it names)', () => {
    const p = pair(); const removed = generateIdentity(); const third = generateIdentity(); p.members.add(third.deviceId.toString('hex'));
    const sk = signKeys([p.a, p.b, third], p.members);
    const liar = { deviceId: third.deviceId, signSeed: removed.signSeed } as unknown as DeviceIdentity; // (names `third`, can only sign with its own seed)
    const ini = new Initiator({ identity: liar, signKeyFor: sk }, secret, NOW);
    const resp = new Responder({ identity: p.b, signKeyFor: sk }, candidateSlotKeys([secret], NOW), NOW, new ReplayCache());
    let err: unknown; try { resp.m1(ini.m1()); } catch (e) { err = e; }
    expect((err as HandshakeRefused).code).toBe('bad-signature');
  });
  it('F2: a recorded first message replayed gets nothing (second copy refused), and one from outside the time window is refused as stale', () => {
    const p = pair(); const replay = new ReplayCache();
    const { ini, resp } = run(p, { replay }); const m1 = ini.m1();
    expect(resp.m1(m1).length).toBe(M2_BYTES);
    let e: unknown; try { run(p, { replay }).resp.m1(m1); } catch (x) { e = x; }
    expect((e as HandshakeRefused).code).toBe('replay');
    const late = run(p, { now: NOW - M1_WINDOW_MS - 5_000 });
    let e2: unknown; try { late.resp.m1(late.ini.m1()); } catch (x) { e2 = x; }
    expect((e2 as HandshakeRefused).code).toBe('stale');
  });
  it('clock skew: a stale refusal names the member and how far its clock is off, but only when the member\'s own signature held (a forger gets bad-signature, never a skew)', () => {
    const p = pair();
    const late = run(p, { now: NOW - M1_WINDOW_MS - 5_000 });
    let e: unknown; try { late.resp.m1(late.ini.m1()); } catch (x) { e = x; }
    const r = e as HandshakeRefused;
    expect(r.code).toBe('stale');
    expect(r.detail?.peer.equals(p.a.deviceId)).toBe(true);
    expect(r.detail?.skewMs).toBe(-(M1_WINDOW_MS + 5_000));
    // a device that only holds the secret and names a member, with the wrong time as well: no skew claim
    const removed = generateIdentity(); const third = generateIdentity(); p.members.add(third.deviceId.toString('hex'));
    const sk = signKeys([p.a, p.b, third], p.members);
    const liar = { deviceId: third.deviceId, signSeed: removed.signSeed } as unknown as DeviceIdentity;
    const ini = new Initiator({ identity: liar, signKeyFor: sk }, secret, NOW - M1_WINDOW_MS - 5_000);
    const resp = new Responder({ identity: p.b, signKeyFor: sk }, candidateSlotKeys([secret], NOW), NOW, new ReplayCache());
    let e2: unknown; try { resp.m1(ini.m1()); } catch (x) { e2 = x; }
    expect((e2 as HandshakeRefused).code).toBe('bad-signature'); expect((e2 as HandshakeRefused).detail).toBeUndefined();
  });
  it('the replay memory is bounded and forgets old entries', () => {
    const c = new ReplayCache(4, 1000);
    for (let i = 0; i < 10; i++) expect(c.check(Buffer.from([i]), 0)).toBe(false);
    expect(c.check(Buffer.from([9]), 10)).toBe(true);
    expect(c.check(Buffer.from([0]), 10)).toBe(false); // (pushed out: bounded)
    expect(c.check(Buffer.from([9]), 5000)).toBe(false); // (expired)
  });
  it('a recorded M1 replayed later gives the replayer nothing', () => {
    const p = pair(); const replay = new ReplayCache(); const { ini, resp } = run(p, { replay }); const m1 = ini.m1();
    resp.m1(m1);
    expect(() => run(p, { replay }).resp.m1(m1)).toThrow(HandshakeRefused);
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
    const a = makeAnnouncement(key, 5555, '192.168.1.5'); const b = makeAnnouncement(key, 5555, '192.168.1.5');
    expect(a.length).toBe(ANNOUNCE_BYTES);
    expect(a.equals(b)).toBe(false); // (a stranger cannot tell two sightings of one device or set apart)
    for (const x of [id.deviceId, id.signKey, setIdFor(id.signKey), secret, key]) expect(a.includes(x)).toBe(false);
    expect(a.toString('latin1')).not.toMatch(/name|device|linux|v1\.|version/i);
  });
  it('a member recognises it (any held secret, neighbouring slots); a stranger, a wrong secret, a flipped bit and junk do not', () => {
    const pkt = makeAnnouncement(key, 5555, '192.168.1.5');
    expect(readAnnouncement(pkt, candidateSlotKeys([secret], NOW), '192.168.1.5')).toMatchObject({ port: 5555 });
    expect(readAnnouncement(pkt, candidateSlotKeys([secret], NOW + SLOT_MS), '192.168.1.5')).toMatchObject({ port: 5555 });
    expect(readAnnouncement(pkt, candidateSlotKeys([newSetSecret()], NOW), '192.168.1.5')).toBeNull();
    expect(readAnnouncement(pkt, candidateSlotKeys([secret], NOW + 5 * SLOT_MS), '192.168.1.5')).toBeNull();
    for (let i = 0; i < pkt.length; i++) { const c = Buffer.from(pkt); c[i] ^= 1; expect(readAnnouncement(c, candidateSlotKeys([secret], NOW), '192.168.1.5')).toBeNull(); }
    expect(readAnnouncement(Buffer.alloc(0), [key], '192.168.1.5')).toBeNull();
    expect(readAnnouncement(Buffer.alloc(5000, 1), [key], '192.168.1.5')).toBeNull();
    expect(readAnnouncement(makeAnnouncement(key, 0, '192.168.1.5'), [key], '192.168.1.5')).toBeNull();
  });
});

describe('direct announcement: review F12, F13, F14', () => {
  const key = slotKey(secret, slotOf(NOW));
  it('F12: an announcement replayed from another address is ignored; only the address it was made for accepts it', () => {
    const pkt = makeAnnouncement(key, 5555, '192.168.1.5');
    expect(readAnnouncement(pkt, [key], '192.168.1.5')).toMatchObject({ port: 5555 });
    expect(readAnnouncement(pkt, [key], '192.168.1.99')).toBeNull();
  });
  it('F13: an announcement made under an older generation is not accepted when only the newest is held', () => {
    const older = newSetSecret(); const pkt = makeAnnouncement(slotKey(older, slotOf(NOW)), 5555, '192.168.1.5');
    expect(readAnnouncement(pkt, candidateSlotKeys([secret], NOW), '192.168.1.5')).toBeNull();
  });
  it('F14: junk is recognised as junk by size and magic alone, before any key is derived', () => {
    expect(looksLikeAnnouncement(Buffer.alloc(ANNOUNCE_BYTES))).toBe(false);
    expect(looksLikeAnnouncement(Buffer.alloc(5))).toBe(false);
    expect(looksLikeAnnouncement(makeAnnouncement(key, 5555, '10.0.0.1'))).toBe(true);
  });
});

describe('direct addresses (threat model W-5)', () => {
  it('F15: non-canonical forms are not addresses (octal, hex, short, leading zeros, spaces)', () => {
    for (const bad of ['010.0.0.1', '10.0.0.01', '192.168.001.1', '0x0a.0.0.1', '10.1', '10.0.0.1 ', '10.0.0.1\n', ' 10.0.0.1', '192.168.1.256', '::ffff:010.0.0.1']) expect(isPrivateAddress(bad), bad).toBe(false);
    expect(isLoopback('127.0.0.01')).toBe(false); expect(isLoopback('127.0.0.1')).toBe(true);
  });
  it('private ranges only: never public, never Tailscale/carrier NAT, never a VPN or bridge interface', () => {
    for (const ok of ['10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.20', '169.254.4.4', 'fd12::1', 'fe80::1%eth0', '::ffff:192.168.1.2']) expect(isPrivateAddress(ok)).toBe(true);
    for (const no of ['8.8.8.8', '172.32.0.1', '100.64.0.1', '100.101.102.103', '0.0.0.0', '127.0.0.1', '2001:db8::1', '192.169.0.1', '10.0.0', 'x', '']) expect(isPrivateAddress(no)).toBe(false);
    const nic = (address: string, internal = false) => [{ address, family: 'IPv4' as const, internal, netmask: '', mac: '', cidr: null }];
    expect(privateInterfaceAddresses({ wlan0: nic('192.168.1.5'), lo: nic('127.0.0.1', true), tailscale0: nic('100.100.1.1'), tun0: nic('10.8.0.2'), docker0: nic('172.17.0.1'), eth0: nic('203.0.113.9') } as never)).toEqual(['192.168.1.5']);
  });
  it('N5: a tunnel or virtual adapter is left out by its type or address range, whatever it is called', () => {
    const nic = (address: string, mac: string, netmask = '255.255.255.0') => [{ address, family: 'IPv4' as const, internal: false, netmask, mac, cidr: null }];
    const real = '3c:22:fb:11:22:33';
    expect(privateInterfaceAddresses({
      'Wi-Fi': nic('192.168.1.5', real),
      'Corp VPN': nic('10.9.0.2', '00:00:00:00:00:00'),                    // a tunnel: no hardware address and a tunnel-like name
      'Corp Link': nic('10.20.0.7', real, '255.255.255.255'),               // a point-to-point link: one-host mask
      'vEthernet (Default Switch)': nic('172.20.5.1', '00:15:5d:aa:bb:cc'), // Hyper-V's hardware address range
      'Local Area Connection': nic('192.168.56.1', real),                   // VirtualBox host-only range
      'Network Bridge': nic('172.17.0.1', real),                            // Docker's bridge range
      'Home Mesh': nic('10.0.0.8', real),
    } as never).sort()).toEqual(['10.0.0.8', '192.168.1.5']);
  });
  it('N5: an Android phone reports every hardware address as zeros; its real wifi (wlan0) is still used, and its tunnel is not', () => {
    const z = '00:00:00:00:00:00';
    const nic = (address: string, netmask = '255.255.255.0') => [{ address, family: 'IPv4' as const, internal: false, netmask, mac: z, cidr: null }];
    expect(privateInterfaceAddresses({ wlan0: nic('192.168.1.20'), rmnet_data0: nic('100.70.1.2'), tun0: nic('10.8.0.2', '255.255.255.255') } as never)).toEqual(['192.168.1.20']);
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
    const bad: CborValue[] = [{ t: 'hold' }, { t: 'pass', g: 'x'.repeat(101), f: Buffer.alloc(1) }, { t: 'ack', i: 1, r: 'maybe' }, { t: 'nope' }, 5, 'x', null, [1], { t: 'hold', i: -1, g: 'g', s: 's', n: 1, l: true, f: Buffer.alloc(1) }, { t: 'hold', i: 1, g: 'g', s: 's', n: 1, l: 'yes', f: Buffer.alloc(1) }];
    for (const b of bad) expect(() => parseAsk(encode(b))).toThrow();
    expect(parseAsk(encode({ t: 'ping', extra: 1 }))).toEqual({ t: 'ping' });   // a newer build's field
    for (let n = 0; n < 200; n++) { const junk = Buffer.alloc(n % 40 + 1); for (let i = 0; i < junk.length; i++) junk[i] = (n * 31 + i * 17) & 255; try { parseAsk(junk); } catch (e) { expect(e).toBeInstanceOf(Error); } }
  });
});

describe('peer arbiter (design 5.4: with no keeper, the lowest-id online device plays the register)', () => {
  const ids = [Buffer.alloc(16, 3), Buffer.alloc(16, 1), Buffer.alloc(16, 2)];
  // WHY a found salt: the arbiter is now the lowest HASHED id, so the tests below that need "device 1 is the arbiter" use a salt that makes it so
  const saltFor = (winner: Buffer): Buffer => { for (let i = 0; ; i++) { const s = Buffer.from(`meeting-${i}`); if (arbiterOf(ids, ids[0], s).equals(winner)) return s; } };
  const SALT = saltFor(ids[1]);
  it('the arbiter is the lowest-ranked device among those online, this one included, and every device names the same one', () => {
    expect(arbiterOf([ids[0], ids[2]], ids[1], SALT).equals(ids[1])).toBe(true);
    expect(arbiterOf([ids[1]], ids[0], SALT).equals(ids[1])).toBe(true);
    expect(arbiterOf([ids[0], ids[1]], ids[2], SALT).equals(ids[1])).toBe(true);
    expect(arbiterOf([], ids[2], SALT).equals(ids[2])).toBe(true);
  });
  it('F21-23: a member that picks the lowest possible id does not become the arbiter by it (it wins about its fair share of meetings, not all of them)', () => {
    const grinder = Buffer.alloc(16, 0);                                   // the lowest id there is: it wins every time under "lowest raw id"
    const others = [Buffer.alloc(16, 7), Buffer.alloc(16, 9)];
    let wins = 0;
    for (let i = 0; i < 300; i++) if (arbiterOf(others, grinder, Buffer.from(`m${i}`)).equals(grinder)) wins++;
    expect(wins).toBeGreaterThan(40); expect(wins).toBeLessThan(160);       // a fair third is about 100
    // and the answer depends on the meeting's value, so an id cannot be made ahead of time for it
    expect(new Set([...Array(30).keys()].map((i) => arbiterOf(others, grinder, Buffer.from(`m${i}`)).toString('hex'))).size).toBeGreaterThan(1);
  });
  // A tiny network: every send is delivered to the other arbiter object at once, on the next turn.
  function net(online: Record<string, string[]>) {
    const arbs = new Map<string, PeerArbiter>(); const sent: string[] = []; const drop = new Set<string>();
    const hex = (b: Buffer): string => b.toString('hex');
    for (const id of ids) {
      const me = hex(id);
      arbs.set(me, new PeerArbiter({
        self: id, timeoutMs: 40, salt: () => SALT,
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
