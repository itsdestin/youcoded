// Link.receiveOffered answers `true` ONLY when the exact frame and its replay record are on disk (or it was already there). A sender that gets `true` forgets the frame, so every
// refusal must answer false (review F1). Shared by the same-wifi path and the super-host path.
import { describe, expect, it } from 'vitest';
import { generateIdentity, setIdFor, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, seenForNextEntry } from '../../src/main/mesh/crypto/roster';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { MemoryHub } from '../../src/main/mesh/carrier-memory';
import { Link } from '../../src/main/mesh/link';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { noteBody } from '../../src/main/mesh/wire';
import { tmp } from './helpers';

const secret = newSetSecret();
async function three() {
  const hub = new MemoryHub();
  const names = ['A', 'B', 'C']; const ids: Record<string, DeviceIdentity> = Object.fromEntries(names.map((n) => [n, generateIdentity()]));
  const setId = setIdFor(ids.A.signKey);
  const entries = [makeGenesisEntry(ids.A, 'A', 'linux', 1)];
  for (const n of ['B', 'C']) entries.push(makeAddEntry(ids.A, { name: n, platform: 'linux', signKey: ids[n].signKey, agreeKey: ids[n].agreeKey }, seenForNextEntry(entries, ids.A.deviceId), 2));
  const links: Record<string, Link> = {}; const got: Record<string, number> = { A: 0, B: 0, C: 0 };
  for (const n of names) {
    const dir = tmp(`offered-${n}-`); const roster = new RosterStore(dir); await roster.load(); for (const e of entries) await roster.append(e);
    let saves = 0;
    links[n] = new Link({ identity: ids[n], setId, // WHY C has a relay of its own: these tests are about what a device takes when a frame is OFFERED to it, so C must not also be able to read A's frame from the shared relay
      carrier: (n === 'C' ? new MemoryHub() : hub).carrier(n), meshDir: dir, secrets: () => new Map([[1, secret]]), signKeyFor: (d) => roster.signKeyFor(d), isRemoved: (d) => roster.isRemoved(d),
      counter: { get: () => saves, set: async (v) => { saves = Math.max(saves, v); } }, onFrame: () => { got[n]++; } });
    await links[n].start(n === 'B' ? ['g', 'h'] : ['g']);
  }
  return { hub, ids, links, got };
}
const hex = (d: DeviceIdentity): string => d.deviceId.toString('hex');

describe('Link.receiveOffered', () => {
  it('true for a good frame (delivered once) and for a repeat; false for every refusal', async () => {
    const { hub, ids, links, got } = await three();
    await links.A.sendDurable({ group: 'g', kind: 'note', body: noteBody('one') });
    const wire = Buffer.from(hub.stored[0]);
    // a fresh device that never fetched: B takes the offer
    expect(await links.B.receiveOffered('g', wire, hex(ids.A))).toBe(true);
    expect(got.B).toBe(1);
    expect(await links.B.receiveOffered('g', wire, hex(ids.A))).toBe(true);        // already there: a harmless repeat
    expect(got.B).toBe(1);
    // a group B does not follow
    expect(await links.C.receiveOffered('h', wire, hex(ids.A))).toBe(false);
    // the sealed group differs from the group it is offered under (a relay that rewrote the name)
    expect(await links.B.receiveOffered('h', wire, hex(ids.A))).toBe(false);
    // damaged bytes
    const bad = Buffer.from(wire); bad[bad.length - 5] ^= 0xff;
    expect(await links.C.receiveOffered('g', bad, hex(ids.A))).toBe(false);
    expect(got.C).toBe(0);
    // and the genuine copy still goes through afterwards (the refused copies did not use up its replay record)
    expect(await links.C.receiveOffered('g', wire, hex(ids.A))).toBe(true);
    expect(got.C).toBe(1);
  });
  it('a frame addressed to another device is not kept by the device it was offered to', async () => {
    const { hub, ids, links, got } = await three();
    await links.A.sendDurable({ group: 'g', kind: 'note', body: noteBody('for C'), to: ids.C.deviceId });
    const wire = Buffer.from(hub.stored[0]);
    expect(await links.B.receiveOffered('g', wire, hex(ids.A))).toBe(false);
    expect(got.B).toBe(0);
    expect(await links.C.receiveOffered('g', wire, hex(ids.A))).toBe(true);
    expect(got.C).toBe(1);
  });
});
