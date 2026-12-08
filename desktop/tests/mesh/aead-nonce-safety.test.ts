// AES-GCM breaks badly if one key ever encrypts two messages under the same nonce. This records EVERY (key, nonce) the mesh seals with,
// across each family of callers, and fails on a repeat. The families: frames (per-session key + counter), direct handshake and traffic,
// pairing (per-direction key + message index), and HPKE (fresh key per seal).
import { describe, expect, it, vi } from 'vitest';

const sealed: { key: string; nonce: string }[] = [];
vi.mock('../../src/main/mesh/crypto/aead', async (orig) => {
  const real = await orig<typeof import('../../src/main/mesh/crypto/aead')>();
  return { ...real, aeadSeal: (k: Uint8Array, n: Uint8Array, a: Uint8Array, p: Uint8Array) => { sealed.push({ key: Buffer.from(k).toString('hex'), nonce: Buffer.from(n).toString('hex') }); return real.aeadSeal(k, n, a, p); } };
});

import { FrameReceiver, FrameSender, peekHeader } from '../../src/main/mesh/crypto/frames';
import { generateIdentity, setIdFor } from '../../src/main/mesh/crypto/identity';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { candidateSlotKeys, Initiator, ReplayCache, Responder } from '../../src/main/mesh/direct/proto';
import { Existing, NewDevice, type ExistingState } from '../../src/main/mesh/crypto/pairing';
import { makeGenesisEntry } from '../../src/main/mesh/crypto/roster';
import { hpkeSeal } from '../../src/main/mesh/crypto/hpke';
import { x25519PublicFromSecret } from '../../src/main/mesh/crypto/curves';
import { randomBytes } from 'node:crypto';

/** Seals recorded while `f` runs. */
function recording<T>(f: () => T): { out: T; seals: { key: string; nonce: string }[] } {
  const start = sealed.length;
  const out = f();
  return { out, seals: sealed.slice(start) };
}
const pairs = (seals: { key: string; nonce: string }[]): string[] => seals.map((s) => s.key + '/' + s.nonce);
const noRepeat = (seals: { key: string; nonce: string }[]): void => {
  const p = pairs(seals);
  expect(new Set(p).size).toBe(p.length);
};
const lastCounter = (nonce: string): number => Number(Buffer.from(nonce, 'hex').readBigUInt64BE(4));

describe('no (key, nonce) pair is ever used twice: frames', () => {
  const id = generateIdentity();
  const setId = setIdFor(id.signKey);
  const secret = newSetSecret();
  const seal = (s: FrameSender) => s.seal({ secret, gen: 1, group: 'chat:x', kind: 'lines', body: { n: 1 } });

  it('one sender uses one key with the counter strictly increasing from 0; a restart (a new sender, same device and secret) gets a different key', () => {
    const first = recording(() => { const s = new FrameSender({ identity: id, setId }); return Array.from({ length: 300 }, () => seal(s)); });
    expect(new Set(first.seals.map((s) => s.key)).size).toBe(1);
    expect(first.seals.map((s) => lastCounter(s.nonce))).toEqual(Array.from({ length: 300 }, (_, i) => i));
    // the counter in the clear header is the nonce actually used
    expect(first.out.map((w) => peekHeader(w).counter)).toEqual(first.seals.map((s) => lastCounter(s.nonce)));
    // "restart": the counter is back at 0, and only the fresh random session keeps the key apart
    const second = recording(() => { const s = new FrameSender({ identity: id, setId }); return Array.from({ length: 300 }, () => seal(s)); });
    expect(second.seals[0].nonce).toBe(first.seals[0].nonce);
    expect(second.seals[0].key).not.toBe(first.seals[0].key);
    noRepeat([...first.seals, ...second.seals]);
  });
  it('two senders alive at once for the same device (two service instances in one process) never share a key', () => {
    const { seals } = recording(() => { const a = new FrameSender({ identity: id, setId }); const b = new FrameSender({ identity: id, setId }); for (let i = 0; i < 50; i++) { seal(a); seal(b); } });
    expect(new Set(seals.map((s) => s.key)).size).toBe(2);
    noRepeat(seals);
  });
  it('a copy of the device (same identity, same secret, restored from a backup) opens its own session: the saved files hold no session or counter to resume', () => {
    // The only thing that could carry a counter across copies is exported state; the sender has none (it exposes no setter, no export).
    const s = new FrameSender({ identity: id, setId });
    expect(Object.keys(s).filter((k) => /export|restore|import/i.test(k))).toEqual([]);
    expect('exportState' in s).toBe(false);
    expect('importState' in s).toBe(false);
    // And the session is random per sender, so two copies started from the same files differ in key.
    expect(Buffer.from(new FrameSender({ identity: id, setId }).session).equals(Buffer.from(s.session))).toBe(false);
  });
  it('a frame sealed by a sender opens at a receiver (the recorded seals are real traffic)', () => {
    const s = new FrameSender({ identity: id, setId });
    const rx = new FrameReceiver({ setId, secretFor: () => secret, signKeyFor: () => id.signKey });
    expect(rx.open(seal(s)).header.counter).toBe(0);
  });
});

describe('no (key, nonce) pair is ever used twice: direct path', () => {
  const NOW = 1_800_000_000_000;
  const a = generateIdentity(); const b = generateIdentity();
  const secret = newSetSecret();
  const signKeyFor = (d: Buffer) => (d.equals(a.deviceId) ? a.signKey : d.equals(b.deviceId) ? b.signKey : undefined);
  const handshake = () => {
    const ini = new Initiator({ identity: a, signKeyFor }, secret, NOW);
    const resp = new Responder({ identity: b, signKeyFor }, candidateSlotKeys([secret], NOW), NOW, new ReplayCache());
    const m3 = ini.m2(resp.m1(ini.m1()));
    return { ci: ini.channel(m3), cr: resp.m3(m3) };
  };

  it('many handshakes between the same two devices in the same time slot never reuse a key, and every record counter runs 0,1,2... under its own direction key', () => {
    const { seals } = recording(() => {
      for (let h = 0; h < 5; h++) {
        const { ci, cr } = handshake();
        for (let i = 0; i < 20; i++) { cr.open(ci.seal(Buffer.from('x'))); ci.open(cr.seal(Buffer.from('y'))); }
      }
    });
    noRepeat(seals);
    // 5 handshakes x (3 handshake seals + 2 directions) = 25 distinct keys in all
    expect(new Set(seals.map((s) => s.key)).size).toBe(5 * 5);
    // the handshake keys each seal exactly once (all-zero nonce is safe only because of that)
    const byKey = new Map<string, number[]>();
    for (const s of seals) byKey.set(s.key, [...(byKey.get(s.key) ?? []), lastCounter(s.nonce)]);
    for (const counters of byKey.values()) expect(counters).toEqual(Array.from({ length: counters.length }, (_, i) => i));
    expect([...byKey.values()].filter((c) => c.length === 1).length).toBe(5 * 3);
  });
});

describe('no (key, nonce) pair is ever used twice: pairing', () => {
  const pipe = (E: Existing, N: NewDevice): void => {
    const q: { dir: 'N' | 'E'; bytes: Buffer; conn: string }[] = [{ dir: 'E', bytes: N.start(), conn: 'c' }];
    for (let steps = 0; q.length && steps < 100; steps++) {
      const m = q.shift() as typeof q[number];
      if (m.dir === 'E') for (const r of E.onMessage(m.conn, m.bytes)) q.push({ dir: 'N', bytes: r, conn: m.conn });
      else for (const r of N.onMessage(m.bytes)) q.push({ dir: 'E', bytes: r, conn: m.conn });
    }
  };
  it('three pairings against the same device use different keys, and inside one pairing each direction counts 0,1,...', () => {
    const id = generateIdentity();
    const state: ExistingState = { setId: setIdFor(id.signKey), secrets: new Map([[1, newSetSecret()]]), roster: [makeGenesisEntry(id, 'Desktop', 'linux', 1)] };
    const E = new Existing(id, state, { onAddPrompt: () => true, onAdded: () => undefined });
    const { seals } = recording(() => {
      for (let i = 0; i < 3; i++) {
        const inv = E.openInvite('code'); // an invite is single-use, so each pairing opens its own
        const N = new NewDevice(generateIdentity(), { room: inv.room, secret: inv.secret, fingerprint: undefined }, 'code', { name: 'Phone', platform: 'android' });
        pipe(E, N);
        expect(N.result?.ok).toBe(true);
      }
    });
    noRepeat(seals);
    const byKey = new Map<string, number[]>();
    for (const s of seals) byKey.set(s.key, [...(byKey.get(s.key) ?? []), lastCounter(s.nonce)]);
    expect(byKey.size).toBe(3 * 3); // per pairing: two direction keys, plus one fresh HPKE key for the one set secret sent
    // HPKE keys carry a derived (random-looking) nonce, not a counter: those keys must seal exactly once
    const hpkeKeys = new Set(seals.filter((s) => !s.nonce.startsWith('00000000')).map((s) => s.key));
    expect(hpkeKeys.size).toBe(3);
    for (const [key, counters] of byKey) {
      if (hpkeKeys.has(key)) expect(counters).toHaveLength(1);
      else expect(counters).toEqual(Array.from({ length: counters.length }, (_, i) => i));
    }
  });
});

describe('no (key, nonce) pair is ever used twice: HPKE', () => {
  it('sealing the same message to the same device many times uses a fresh key each time', () => {
    const pk = x25519PublicFromSecret(randomBytes(32));
    const { seals } = recording(() => { for (let i = 0; i < 200; i++) hpkeSeal(pk, Buffer.from('info'), Buffer.from('aad'), Buffer.from('secret')); });
    expect(new Set(seals.map((s) => s.key)).size).toBe(200);
    noRepeat(seals);
  });
});
