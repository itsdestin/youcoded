// What a removed device may still put into the device list. WHY: the removed-device check once covered only add, remove, rename and super-host, so a
// removed device's other entries (its "a join is coming in" flag, among others) still counted.
import { describe, expect, it } from 'vitest';
import { generateIdentity, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { RosterVerifier, makeAddEntry, makeGenesisEntry, makeRemoveEntry, signEntry, type SignedEntry } from '../../src/main/mesh/crypto/roster';
import { incomingJoins, legacySetIds, makeMergeEntry } from '../../src/main/mesh/join-sets';
import { toHex } from '../../src/main/mesh/crypto/bytes';

const info = (d: DeviceIdentity) => ({ name: 'x', platform: 'linux', signKey: d.signKey, agreeKey: d.agreeKey });

function three() {
  const A = generateIdentity(); const B = generateIdentity(); const C = generateIdentity();
  const g = makeGenesisEntry(A, 'A', 'linux', 1);
  const addB = makeAddEntry(A, info(B), [g.id], 2);
  const addC = makeAddEntry(A, info(C), [addB.id], 3);
  const gone = makeRemoveEntry(A, B.deviceId, [addC.id], 10);
  return { A, B, C, base: [g, addB, addC], head: addC.id, gone };
}
const load = (entries: SignedEntry[]): RosterVerifier => { const v = new RosterVerifier(); for (const e of entries) v.add(e); return v; };
const isVoid = (v: RosterVerifier, e: SignedEntry): boolean => v.facts.get(toHex(e.id))!.void;
const joinIn = (by: DeviceIdentity, seen: Buffer[], at: number): SignedEntry =>
  signEntry(by, { kind: 'join-in', body: { joiner: generateIdentity().deviceId, joinerSet: Buffer.alloc(32, 1) }, seen, at });

describe('a removed device and the device list', () => {
  it.each(['hello', 'join-in', 'moved', 'moved-accept', 'moved-decline', 'moved-welcome', 'a-kind-added-later'])('a "%s" the removal did not see has no effect; one it had seen keeps it', (kind) => {
    const { B, base, head, gone } = three();
    const beside = signEntry(B, { kind, body: {}, seen: [head], at: 11 });
    const after = signEntry(B, { kind, body: {}, seen: [gone.id], at: 12 });
    const v = load([...base, gone, beside, after]);
    expect(isVoid(v, beside)).toBe(true);
    expect(isVoid(v, after)).toBe(true);
  });
  it('its "a join is coming in" flag does not hold up joining, even one the removal had seen', () => {
    const { A, B, base, head } = three();
    const flag = joinIn(B, [head], Number.MAX_SAFE_INTEGER);
    const before = load([...base, flag]);
    expect(incomingJoins([...base, flag], before, 1000)).toHaveLength(1);
    const gone = makeRemoveEntry(A, B.deviceId, [flag.id], 10);
    const all = [...base, flag, gone];
    expect(incomingJoins(all, load(all), 1000)).toEqual([]);
  });
  it('the older groups it wrote down still count, but never push out those of devices still here', () => {
    const { B, C, base, head, gone } = three();
    const junk = Array.from({ length: 16 }, (_, i) => Buffer.alloc(32, i + 1));
    const theirs = makeMergeEntry(B, junk, [head], 4);
    const honest = Buffer.alloc(32, 99);
    const ours = makeMergeEntry(C, [honest], [theirs.id, gone.id], 20);
    const all = [...base, theirs, gone, ours];
    const ids = legacySetIds(all, load(all));
    expect(ids).toHaveLength(16);
    expect(ids.some((s) => s.equals(honest))).toBe(true);
  });
  it('a group written down at the same moment as the removal is still counted (chats already handed over stay readable)', () => {
    const { B, base, head, gone } = three();
    const from = Buffer.alloc(32, 7);
    const merge = makeMergeEntry(B, [from], [head], 11);
    const all = [...base, gone, merge];
    expect(legacySetIds(all, load(all)).some((s) => s.equals(from))).toBe(true);
    const late = makeMergeEntry(B, [Buffer.alloc(32, 8)], [gone.id], 12);
    const more = [...base, gone, late];
    expect(legacySetIds(more, load(more))).toEqual([]);
  });
});
