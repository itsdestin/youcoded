// The device list: verified on load and on every append, kept in the group file (kills at every file operation: group-file.test.ts).
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, makeRemoveEntry, makeRenameEntry, seenForNextEntry, type SignedEntry } from '../../src/main/mesh/crypto/roster';
import { MeshKeyStore, insecureTestSealer } from '../../src/main/mesh/keystore';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { tmp, rosterIn } from './helpers';

const A = generateIdentity();
const B = generateIdentity();
const C = generateIdentity();
const info = (d: typeof A, name: string) => ({ name, platform: 'linux', signKey: d.signKey, agreeKey: d.agreeKey });

/** genesis, add B, add C, a rename by B: a valid 4-entry log. */
function log(): SignedEntry[] {
  const g = makeGenesisEntry(A, 'Desktop', 'linux', 1);
  const addB = makeAddEntry(A, info(B, 'Phone'), [g.id], 2);
  const addC = makeAddEntry(A, info(C, 'Tablet'), seenForNextEntry([g, addB], A.deviceId), 3);
  const ren = makeRenameEntry(B, 'Phone 2', seenForNextEntry([g, addB, addC], B.deviceId), 4);
  return [g, addB, addC, ren];
}
async function fill(dir: string, entries: SignedEntry[]): Promise<RosterStore> {
  const s = rosterIn(dir);
  await s.load();
  for (const e of entries) expect(await s.append(e)).toBe('appended');
  return s;
}
const idsOf = (s: RosterStore): string[] => s.entries.map((e) => e.id.toString('hex'));

describe('roster store', () => {
  it('load() on a fresh folder creates nothing', async () => {
    const d = tmp();
    const s = rosterIn(path.join(d, 'mesh'));
    await s.load();
    expect(s.size).toBe(0);
    expect(fs.existsSync(path.join(d, 'mesh'))).toBe(false);
  });
  it('appended entries come back identical after a restart', async () => {
    const d = tmp();
    const entries = log();
    await fill(d, entries);
    const again = rosterIn(d);
    await again.load();
    expect(idsOf(again)).toEqual(entries.map((e) => e.id.toString('hex')));
    expect(again.verified!.devices.size).toBe(3);
  });
  it('an entry that does not verify is refused and NOTHING is written', async () => {
    const d = tmp();
    const [g, addB] = log();
    const s = await fill(d, [g, addB]);
    const size = fs.statSync(path.join(d, 'group.bin')).size;
    const stranger = makeRenameEntry(generateIdentity(), 'Evil', [addB.id], 9); // signer not in the roster
    await expect(s.append(stranger)).rejects.toMatchObject({ code: 'bad-roster' });
    const forged = { ...log()[3], signature: Buffer.alloc(64, 1) } as SignedEntry; // right place, bad signature
    await expect(s.append(forged)).rejects.toBeTruthy();
    expect(fs.statSync(path.join(d, 'group.bin')).size).toBe(size);
    expect(s.size).toBe(2);
  });
  it('appending the same entry twice is a harmless duplicate', async () => {
    const d = tmp();
    const entries = log();
    const s = await fill(d, entries);
    const size = fs.statSync(path.join(d, 'group.bin')).size;
    expect(await s.append(entries[1])).toBe('duplicate');
    expect(fs.statSync(path.join(d, 'group.bin')).size).toBe(size);
  });
  it('append before load() is a programming error, not a silent write', async () => {
    const d = tmp();
    await expect(rosterIn(d).append(log()[0])).rejects.toThrow(/load/);
  });
  it('a stored list that does not verify is refused and left as it is', async () => {
    const d = tmp();
    await fill(d, log());
    const keys = new MeshKeyStore(d, insecureTestSealer({ testMode: true }));
    await keys.update((k) => { k.roster.splice(2, 1); }); // entry 3 now cites an entry the list no longer has
    const before = fs.readFileSync(path.join(d, 'group.bin'));
    await expect(rosterIn(d).load()).rejects.toMatchObject({ why: 'log-invalid' });
    expect(fs.readFileSync(path.join(d, 'group.bin')).equals(before)).toBe(true);
  });
  it('queued concurrent appends keep every record whole and in order', async () => {
    const d = tmp();
    const entries = log();
    const s = rosterIn(d);
    await s.load();
    await Promise.all(entries.map((e) => s.append(e)));
    const re = rosterIn(d);
    await re.load();
    expect(idsOf(re)).toEqual(entries.map((e) => e.id.toString('hex')));
  });
  it('the file is private (0600) and lives only under the folder it was given', async () => {
    const d = tmp();
    await fill(path.join(d, 'mesh'), log().slice(0, 1));
    expect(fs.readdirSync(path.join(d, 'mesh'))).toEqual(['group.bin']);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(d, 'mesh', 'group.bin')).mode & 0o777).toBe(0o600);
  });
  it('removed devices are reported as removed and their frames have no signing key', async () => {
    const d = tmp();
    const [g, addB, addC] = log();
    const rem = makeRemoveEntry(A, B.deviceId, seenForNextEntry([g, addB, addC], A.deviceId), 5);
    const s = await fill(d, [g, addB, addC, rem]);
    expect(s.signKeyFor(B.deviceId)).toBeUndefined();
    expect(s.signKeyFor(C.deviceId)!.equals(C.signKey)).toBe(true);
    expect(s.activeDevices().map((x) => x.name).sort()).toEqual(['Desktop', 'Tablet']);
  });
});
