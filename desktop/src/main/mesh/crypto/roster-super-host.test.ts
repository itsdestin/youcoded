// The set's one super-host statement (`super-host {to}`): newest wins, every device reading the same entries agrees, a removed device's statement is void,
// a malformed one is refused when it arrives, and a kind an older build does not know is kept without effect.
import { describe, expect, it } from 'vitest';
import { makeAddEntry, makeGenesisEntry, makeRemoveEntry, makeSuperHostEntry, roleAt, signEntry, verifyRosterLog, type SignedEntry } from './roster';
import { generateIdentity } from './identity';
import { MeshCryptoError } from './errors';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const info = (d: ReturnType<typeof generateIdentity>, name: string) => ({ name, platform: 'linux', signKey: d.signKey, agreeKey: d.agreeKey });

/** Three devices: A made the set and added B and C; every later entry cites the last add, so each signer is introduced among its ancestors. */
function three() {
  const A = generateIdentity(); const B = generateIdentity(); const C = generateIdentity();
  const g = makeGenesisEntry(A, 'A', 'linux', 1);
  const addB = makeAddEntry(A, info(B, 'B'), [g.id], 2);
  const addC = makeAddEntry(A, info(C, 'C'), [addB.id], 3);
  return { A, B, C, base: [g, addB, addC], head: addC.id };
}
const holder = (entries: SignedEntry[]): string | null | undefined => verifyRosterLog(entries).superHostEntry()?.to;

describe('the one super-host statement', () => {
  it('names the holder; "none" clears it; nobody ever writing one reads as undefined', () => {
    const { B, base, head } = three();
    expect(holder(base)).toBeUndefined();
    const toB = makeSuperHostEntry(B, B.deviceId, [head], 10);
    expect(holder([...base, toB])).toBe(hex(B.deviceId));
    const none = makeSuperHostEntry(B, null, [toB.id], 11);
    expect(holder([...base, toB, none])).toBeNull();
  });
  it('a statement written after seeing another one is newer than it, whatever the clocks say', () => {
    const { B, C, base, head } = three();
    const wrongClock = makeSuperHostEntry(B, B.deviceId, [head], 4_000_000_000_000); // a device whose date is decades ahead
    const later = makeSuperHostEntry(C, C.deviceId, [wrongClock.id], 20);
    expect(holder([...base, wrongClock, later])).toBe(hex(C.deviceId));
    const off = makeSuperHostEntry(C, null, [later.id], 1);
    expect(holder([...base, wrongClock, later, off])).toBeNull();
  });
  it('the newest signed time wins, whatever order the entries arrive in', () => {
    const { B, C, base, head } = three();
    const older = makeSuperHostEntry(B, B.deviceId, [head], 10);
    const newer = makeSuperHostEntry(C, C.deviceId, [head], 20);
    expect(holder([...base, older, newer])).toBe(hex(C.deviceId));
    expect(holder([...base, newer, older])).toBe(hex(C.deviceId));
  });
  it('two statements at the same time: the lower signer id wins, the same on every device', () => {
    const { A, B, C, base, head } = three();
    const fromB = makeSuperHostEntry(B, B.deviceId, [head], 50);
    const fromC = makeSuperHostEntry(C, C.deviceId, [head], 50);
    const lowerIsB = hex(B.deviceId) < hex(C.deviceId);
    const want = lowerIsB ? hex(B.deviceId) : hex(C.deviceId);
    expect(holder([...base, fromB, fromC])).toBe(want);
    expect(holder([...base, fromC, fromB])).toBe(want);
    void A;
  });
  it('a time past the year 2100 counts as no time, so it cannot win a race by its time', () => {
    const { A, B, C, base, head } = three();
    const absurd = makeSuperHostEntry(B, B.deviceId, [head], Number.MAX_SAFE_INTEGER);
    const honest = makeSuperHostEntry(C, C.deviceId, [head], 5);
    expect(roleAt(Number.MAX_SAFE_INTEGER)).toBe(0);
    expect(holder([...base, absurd, honest])).toBe(hex(C.deviceId));
    void A;
  });
  it('a statement signed by a device after it saw its own removal is void', () => {
    const { A, B, C, base, head } = three();
    const removeB = makeRemoveEntry(A, B.deviceId, [head], 10);
    const late = makeSuperHostEntry(B, B.deviceId, [removeB.id], 20);
    expect(holder([...base, removeB, late])).toBeUndefined();
    // and a statement signed before the removal that the removal had seen still stands, but names a device that is out now: no holder
    const early = makeSuperHostEntry(B, B.deviceId, [head], 9);
    const removeAfter = makeRemoveEntry(A, B.deviceId, [early.id], 10);
    expect(holder([...base, early, removeAfter])).toBeNull();
    void C;
  });
  it('only a device\'s own statement takes the role: naming someone else neither gives it to them nor takes it from the holder', () => {
    const { A, B, C, base, head } = three();
    expect(holder([...base, makeSuperHostEntry(A, B.deviceId, [head], 10)])).toBeUndefined();
    expect(holder([...base, makeSuperHostEntry(A, generateIdentity().deviceId, [head], 10)])).toBeUndefined();
    const own = makeSuperHostEntry(C, C.deviceId, [head], 5);
    expect(holder([...base, own, makeSuperHostEntry(A, B.deviceId, [own.id], 10)])).toBe(hex(C.deviceId));
  });
});

describe('what is refused or ignored', () => {
  it('a malformed body is refused when it arrives (extra key, wrong length, wrong type, missing key)', () => {
    const { A, base, head } = three();
    const bodies: unknown[] = [{ to: Buffer.alloc(15) }, { to: 'abc' }, { to: Buffer.alloc(16), extra: 1 }, {}, [], 5];
    for (const body of bodies) {
      const bad = signEntry(A, { kind: 'super-host', body: body as never, seen: [head], at: 10 });
      expect(() => verifyRosterLog([...base, bad]), JSON.stringify(body)).toThrow(MeshCryptoError);
    }
  });
  it('a kind this build does not know is kept and changes nothing (a newer build may add one)', () => {
    const { A, base, head } = three();
    const future = signEntry(A, { kind: 'super-host-v2', body: { to: Buffer.alloc(16) }, seen: [head], at: 10 });
    const r = verifyRosterLog([...base, future]);
    expect(r.size).toBe(4);
    expect(r.superHostEntry()).toBeUndefined();
  });
  it('the signed time a device writes next goes above every believable earlier one, and past-a-day-ahead times are not counted', () => {
    const { A, B, base, head } = three();
    const e = makeSuperHostEntry(A, B.deviceId, [head], 1_000);
    const far = makeSuperHostEntry(A, B.deviceId, [e.id], 9_000_000_000_000);
    const v = verifyRosterLog([...base, e, far]);
    expect(v.latestRoleAt(2_000)).toBe(1_000);
    expect(v.latestRoleAt(9_000_000_000_000)).toBe(9_000_000_000_000);
  });
});
