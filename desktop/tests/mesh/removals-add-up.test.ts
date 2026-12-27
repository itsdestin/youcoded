// Removed is gone for good (owner's decision 2026-12-22): removals only add up, none cancels another, and every device reaches the same list.
import { expect, it } from 'vitest';
import { generateIdentity, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import * as R from '../../src/main/mesh/crypto/roster';
it('a removal is never undone by another device removing its signer', () => {
  const ids: Record<string, DeviceIdentity> = {}; for (const n of ['Phone', 'Thief', 'Ghost', 'Desk', 'Tablet']) ids[n] = generateIdentity();
  const v = new R.RosterVerifier(); const log: R.SignedEntry[] = [];
  const put = (e: R.SignedEntry) => { v.add(e); log.push(e); };
  const seen = (w: string) => R.seenForNextEntry(log, ids[w].deviceId);
  const info = (n: string) => ({ name: n, platform: 'linux', signKey: ids[n].signKey, agreeKey: ids[n].agreeKey });
  put(R.makeGenesisEntry(ids.Phone, 'Phone', 'linux', 1));
  for (const n of ['Desk', 'Thief', 'Tablet']) put(R.makeAddEntry(ids.Phone, info(n), seen('Phone'), 2));
  put(R.makeAddEntry(ids.Thief, info('Ghost'), seen('Thief'), 3));
  const t = seen('Thief'), g = seen('Ghost');
  put(R.makeRemoveEntry(ids.Phone, ids.Thief.deviceId, seen('Phone'), 4));
  put(R.makeRemoveEntry(ids.Phone, ids.Tablet.deviceId, seen('Phone'), 5));
  put(R.makeRemoveEntry(ids.Ghost, ids.Phone.deviceId, g, 6));
  put(R.makeRemoveEntry(ids.Thief, ids.Desk.deviceId, t, 7));
  expect(v.active().map((d) => d.name).sort()).toEqual(['Ghost']);
});

const group = (names: string[]) => {
  const ids: Record<string, DeviceIdentity> = {}; for (const n of [...names, 'Ghost']) ids[n] = generateIdentity();
  const log: R.SignedEntry[] = [R.makeGenesisEntry(ids[names[0]], names[0], 'linux', 1)];
  const seen = (w: string, l = log) => R.seenForNextEntry(l, ids[w].deviceId);
  const info = (n: string) => ({ name: n, platform: 'linux', signKey: ids[n].signKey, agreeKey: ids[n].agreeKey });
  for (const n of names.slice(1)) log.push(R.makeAddEntry(ids[names[0]], info(n), seen(names[0]), 2));
  const names_ = (l: R.SignedEntry[]) => R.verifyRosterLog(l).active().map((d) => d.name).sort();
  return { ids, log, seen, info, names: names_ };
};

it('two devices that remove each other while apart are both out, in either order of arrival', () => {
  const g = group(['A', 'B', 'C']);
  const ab = R.makeRemoveEntry(g.ids.A, g.ids.B.deviceId, g.seen('A'), 3), ba = R.makeRemoveEntry(g.ids.B, g.ids.A.deviceId, g.seen('B'), 4);
  expect(g.names([...g.log, ab, ba])).toEqual(['C']);
  expect(g.names([...g.log, ba, ab])).toEqual(['C']);
});

it('a removed device that removes after seeing its own removal changes nothing', () => {
  const g = group(['A', 'B', 'C']);
  const ab = R.makeRemoveEntry(g.ids.A, g.ids.B.deviceId, g.seen('A'), 3);
  const knowing = R.makeRemoveEntry(g.ids.B, g.ids.C.deviceId, g.seen('B', [...g.log, ab]), 4);
  expect(g.names([...g.log, ab, knowing])).toEqual(['A', 'C']);
});

it('a device added by a removed device at the same moment is no member and cannot be added back by removing', () => {
  const g = group(['A', 'B', 'C']);
  const ab = R.makeRemoveEntry(g.ids.A, g.ids.B.deviceId, g.seen('A'), 3);
  const add = R.makeAddEntry(g.ids.B, g.info('Ghost'), g.seen('B'), 4);
  expect(g.names([...g.log, ab, add])).toEqual(['A', 'C']);
});
