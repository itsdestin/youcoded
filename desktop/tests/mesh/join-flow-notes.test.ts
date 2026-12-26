// Which of its own notes a device follows when more than one is waiting in its list: the newest. JoinFlow over a real group file, without a relay.
import { describe, expect, it } from 'vitest';
import { generateIdentity, setIdFor, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, seenForNextEntry, verifyRosterLog, type SignedEntry } from '../../src/main/mesh/crypto/roster';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { JoinFlow } from '../../src/main/mesh/join-flow';
import { carryOver, makeMovedEntry, movedBody } from '../../src/main/mesh/join-sets';
import { MeshKeyStore, insecureTestSealer } from '../../src/main/mesh/keystore';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { tmp } from './helpers';

const info = (d: DeviceIdentity, name: string) => ({ name, platform: 'linux', signKey: d.signKey, agreeKey: d.agreeKey });
const add = (log: SignedEntry[], by: DeviceIdentity, d: DeviceIdentity, name: string, at: number): SignedEntry[] => [...log, makeAddEntry(by, info(d, name), seenForNextEntry(log, by.deviceId), at)];
function group(first: DeviceIdentity, name: string): { log: SignedEntry[]; setId: Buffer } { return { log: [makeGenesisEntry(first, name, 'linux', 1)], setId: setIdFor(first.signKey) }; }
/** Another group as it looks in a welcome: its first device has already taken `me` in. */
function welcoming(me: DeviceIdentity, name: string): { log: SignedEntry[]; setId: Buffer } { const h = generateIdentity(); const g = group(h, name); return { setId: g.setId, log: add(g.log, h, me, 'me', 2) }; }

/** `me`'s note in `old` that moves it to `to`, sealed to every device `old` lists. */
function note(me: DeviceIdentity, old: SignedEntry[], to: { log: SignedEntry[]; setId: Buffer }, at: number): SignedEntry {
  const carried = carryOver({ me, old, into: to.log, now: at });
  const body = movedBody({ me, to: to.setId, roster: carried.roster, devices: verifyRosterLog(old).active(), secrets: new Map([[1, newSetSecret()]]), stmts: new Map() });
  return makeMovedEntry(me, body, seenForNextEntry(old, me.deviceId), at);
}
const before = (a: SignedEntry, b: SignedEntry): boolean => a.id.toString('hex') < b.id.toString('hex');

/** Run one look at the list `log` of a device `me`; says where it went and which notes it sent ahead. */
async function look(me: DeviceIdentity, log: SignedEntry[], setId: Buffer): Promise<{ setId: string; notesSent: number }> {
  const keys = new MeshKeyStore(tmp('jf-'), insecureTestSealer({ testMode: true }));
  await keys.loadOrCreate();
  const roster = new RosterStore(keys);
  await roster.switchTo(log, (k) => { k.identity = me; k.setId = setId; k.secrets = new Map([[1, newSetSecret()]]); });
  const sent = new Set<string>();
  const flow = new JoinFlow({
    dir: tmp('jf-dir-'), keys, roster, identity: () => me, now: () => 100, log: () => {}, persist: async () => {},
    publish: async (es) => { for (const e of es) if (e.kind === 'moved') sent.add(e.id.toString('hex')); },
    caughtUp: async () => true, quiesce: async () => {}, restartLive: async () => {}, switched: () => {}, refused: () => {},
  });
  expect(await flow.maybeMove()).toBe(true);
  return { setId: (await keys.load())!.setId!.toString('hex'), notesSent: sent.size };
}

describe('a device with two notes of its own', () => {
  it('follows the newest one, whatever order their ids sort in', async () => {
    const me = generateIdentity(); const other = generateIdentity();
    const P = group(me, 'me'); const log = add(P.log, me, other, 'other', 2);
    const X = welcoming(me, 'x'); const Y = welcoming(me, 'y');
    const older = note(me, log, X, 10);
    let newer = note(me, [...log, older], Y, 11);
    for (let at = 12; !before(older, newer); at++) newer = note(me, [...log, older], Y, at); // the older one sorts first
    expect((await look(me, [...log, older, newer], P.setId)).setId).toBe(Y.setId.toString('hex'));
  });

  it('writes no further note when its newest one already covers everyone', async () => {
    const me = generateIdentity(); const other = generateIdentity(); const late = generateIdentity();
    const P = group(me, 'me'); const log = add(P.log, me, other, 'other', 2);
    const X = welcoming(me, 'x');
    const older = note(me, log, X, 10);
    const grown = add([...log, older], me, late, 'late', 11); // a device `older` never knew of
    let newer = note(me, grown, X, 12);
    for (let at = 13; !before(older, newer); at++) newer = note(me, grown, X, at);
    expect((await look(me, [...grown, newer], P.setId)).notesSent).toBe(2);
  });
});
