// The ordered signature pass a removed device uses to check the statements the relay hands it (src/main/mesh/removal-chain.ts).
import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { generateIdentity, setIdFor, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { signRosterStatement } from '../../src/main/mesh/crypto/relay-auth';
import { MAX_CHAIN, checkRemovalChain } from '../../src/main/mesh/removal-chain';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const A = generateIdentity(); const room = setIdFor(A.signKey);
function st(signer: DeviceIdentity, kind: 'add' | 'remove', target: DeviceIdentity): Record<string, unknown> {
  const entry = randomBytes(32); const seen = [randomBytes(32)];
  const body = { kind, room, target: target.deviceId, targetKey: kind === 'add' ? target.signKey : null, entry, seen, at: 5 };
  const { sig } = signRosterStatement(signer, body as never);
  return { kind, signer: hex(signer.deviceId), target: hex(target.deviceId), ...(kind === 'add' ? { targetKey: hex(target.signKey) } : {}), entry: hex(entry), seen: seen.map(hex), at: 5, sig: hex(sig) };
}
const self = generateIdentity();
const trusted = new Map([[hex(A.deviceId), A.signKey], [hex(self.deviceId), self.signKey]]);
const check = (chain: unknown) => checkRemovalChain({ room, self: self.deviceId, trusted, chain });

describe('a removed device checks the relay\'s statements', () => {
  it('believes a chain in which a device it never heard of was admitted by a trusted one and then removed it, however long (up to the bound)', () => {
    const devs = Array.from({ length: 20 }, () => generateIdentity());
    const chain: Record<string, unknown>[] = [];
    let prev = A;
    for (const d of devs) { chain.push(st(prev, 'add', d)); prev = d; } // A adds d0, d0 adds d1, ... each admitted by the previous one
    chain.push(st(prev, 'remove', self));
    expect(check(chain)).toEqual({ ok: true, by: hex(prev.deviceId) });
  });
  it('ignores renames-free gaps: statements about other devices in between change nothing', () => {
    const b = generateIdentity(); const c = generateIdentity();
    expect(check([st(A, 'add', b), st(A, 'add', c), st(A, 'remove', c), st(b, 'remove', self)])).toEqual({ ok: true, by: hex(b.deviceId) });
  });
  it('refuses a missing link (the remover was never introduced), a forged add, a forged removal, and a removal by a device removed earlier in the chain', () => {
    const b = generateIdentity(); const c = generateIdentity();
    expect(check([st(b, 'remove', self)])).toMatchObject({ ok: false });
    const forged = st(A, 'add', b); forged.sig = (forged.sig as string).replace(/^./, (x) => (x === '0' ? '1' : '0'));
    expect(check([forged, st(b, 'remove', self)])).toMatchObject({ ok: false });
    const f2 = st(A, 'remove', self); f2.sig = (f2.sig as string).replace(/^./, (x) => (x === '0' ? '1' : '0'));
    expect(check([f2])).toMatchObject({ ok: false });
    expect(check([st(A, 'add', b), st(A, 'add', c), st(A, 'remove', b), st(b, 'remove', self)])).toMatchObject({ ok: false });
  });
  it('never reads past its own removal: later statements, valid or not, change nothing; a chain with no removal of this device is refused', () => {
    const b = generateIdentity();
    const junk = { kind: 'add', signer: 'ab'.repeat(16), target: 'cd'.repeat(16), targetKey: 'ef'.repeat(32), entry: '01'.repeat(32), seen: ['02'.repeat(32)], at: 1, sig: '00'.repeat(64) };
    expect(check([st(A, 'add', b), st(b, 'remove', self), junk, st(A, 'remove', b)])).toEqual({ ok: true, by: hex(b.deviceId) });
    expect(check([st(A, 'add', b)])).toMatchObject({ ok: false });
    expect(check([])).toMatchObject({ ok: false });
    expect(check('nope')).toMatchObject({ ok: false });
  });
  it('a chain longer than any real history is refused by name', () => {
    const b = generateIdentity();
    expect(check(Array.from({ length: MAX_CHAIN + 1 }, () => st(A, 'add', b)))).toEqual({ ok: false, why: 'too-long' });
  });
  it('a key is never added twice or brought back: a removed device re-added by the chain does not become the remover', () => {
    const b = generateIdentity();
    expect(check([st(A, 'add', b), st(A, 'remove', b), st(A, 'add', b), st(b, 'remove', self)])).toMatchObject({ ok: false });
  });

  it('never throws: a negative time, null or non-object elements, huge or odd values all give a verdict with a reason', () => {
    const rm = st(A, 'remove', self);
    expect(check([{ ...rm, at: -5 }])).toEqual({ ok: false, why: 'does-not-check-out' });
    expect(check([null])).toEqual({ ok: false, why: 'does-not-check-out' });
    expect(check([1, 2])).toEqual({ ok: false, why: 'does-not-check-out' });
    expect(check([{ ...rm, at: Number.MAX_SAFE_INTEGER }])).toMatchObject({ ok: false });
    expect(check([{ ...rm, seen: ['zz'] }])).toMatchObject({ ok: false });
    expect(check(undefined)).toMatchObject({ ok: false });
  });
});
