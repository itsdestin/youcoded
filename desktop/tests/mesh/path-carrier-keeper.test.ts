// The super-host path inside PathCarrier: what the user is told when offers to the super-host go unanswered, and what a partly-taken offer means.
import { describe, expect, it } from 'vitest';
import { PathCarrier } from '../../src/main/mesh/direct/path-carrier';
import { RelayOff, type Carrier } from '../../src/main/mesh/link';
import type { KeeperPath } from '../../src/main/mesh/keeper-path';
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { FrameSender } from '../../src/main/mesh/crypto/frames';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { noteBody } from '../../src/main/mesh/wire';

const K = 'aa'.repeat(16); const M = 'bb'.repeat(16); const O = 'cc'.repeat(16);
const frameTo = (to: string | null): Buffer => new FrameSender({ identity: generateIdentity(), setId: Buffer.alloc(32, 1), padding: 'buckets' }).seal({ secret: newSetSecret(), gen: 1, group: 'g', kind: 'note', body: noteBody('x'), to: to ? Buffer.from(to, 'hex') : null });

/** A relay that is up but refuses to hold (switched off), and an offer path that answers per device. */
function rig(o: { selfKeeper: boolean; takes: string[]; keepers: string[]; members: string[] }) {
  const relay = { connected: true, peersOn: () => o.members, hold: async () => { throw new RelayOff(); } } as unknown as Carrier;
  const offered: string[] = [];
  const path = { offer: async (t: string) => { offered.push(t); return o.takes.includes(t); }, setAcceptor: () => undefined } as unknown as KeeperPath;
  const logs: string[] = [];
  const pc = new PathCarrier({ relay, direct: null, members: () => o.members, keeper: { path, keepers: () => o.keepers, selfKeeper: () => o.selfKeeper, log: (e) => logs.push(e) } });
  return { pc, offered, logs };
}
const hold = (pc: PathCarrier, f: Buffer) => pc.hold('g', 's', 1, f);

describe('the waiting-for-super-host notice', () => {
  it('shows for a frame addressed to the super-host whose offers go unanswered, and clears when one is taken', async () => {
    const r = rig({ selfKeeper: false, takes: [], keepers: [K], members: [K, M] });
    await expect(hold(r.pc, frameTo(K))).rejects.toBeInstanceOf(RelayOff);
    expect(r.pc.waitingForKeeper).toBe(true);
    const r2 = rig({ selfKeeper: false, takes: [K], keepers: [K], members: [K, M] });
    r2.pc.waitingForKeeper = true;
    expect(await hold(r2.pc, frameTo(K))).toBe('stored');
    expect(r2.pc.waitingForKeeper).toBe(false);
  });
  it('does not show for a frame addressed to an ordinary device (that is waiting for the device, not the super-host)', async () => {
    const r = rig({ selfKeeper: true, takes: [], keepers: [K], members: [K, M] });
    await expect(hold(r.pc, frameTo(M))).rejects.toBeInstanceOf(RelayOff);
    expect(r.pc.waitingForKeeper).toBe(false);
  });
});

describe('a frame for everyone that only some devices took, relay off', () => {
  it('a keeper sender that was answered by only one ordinary device reports "stored" (the others are served by the kind\'s own repair, see KIND_HEALS)', async () => {
    const r = rig({ selfKeeper: true, takes: [M], keepers: [], members: [M, O] });
    expect(await hold(r.pc, frameTo(null))).toBe('stored');
    expect(r.offered.sort()).toEqual([M, O].sort());
  });
  it('an ordinary sender whose keeper took it reports "stored": the keeper holds it for the others', async () => {
    const r = rig({ selfKeeper: false, takes: [K], keepers: [K], members: [K, M] });
    expect(await hold(r.pc, frameTo(null))).toBe('stored');
    expect(r.offered).toEqual([K]); // the other ordinary device is never offered it; it catches up from the keeper
  });
});
