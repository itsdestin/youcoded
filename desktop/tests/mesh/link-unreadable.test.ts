// "Has this group been read to the end?" (asked before a device follows its group into a joined one). A message nobody here can open yet holds the answer back for a
// few minutes, in case its key is on the way; it must never hold it back for longer, however many more such messages arrive.
import { describe, expect, it } from 'vitest';
import { FrameSender } from '../../src/main/mesh/crypto/frames';
import { generateIdentity, setIdFor } from '../../src/main/mesh/crypto/identity';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { makeAddEntry, makeGenesisEntry, seenForNextEntry } from '../../src/main/mesh/crypto/roster';
import { MemoryHub } from '../../src/main/mesh/carrier-memory';
import { CAUGHT_UP_GRACE_MS, Link } from '../../src/main/mesh/link';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { noteBody } from '../../src/main/mesh/wire';
import { tmp } from './helpers';

describe('an unreadable message', () => {
  it('holds the answer back only for a short while, even when more keep coming', async () => {
    const [A, V] = [generateIdentity(), generateIdentity()];
    const setId = setIdFor(A.signKey);
    const log = [makeGenesisEntry(A, 'A', 'linux', 1)];
    log.push(makeAddEntry(A, { name: 'v', platform: 'linux', signKey: V.signKey, agreeKey: V.agreeKey }, seenForNextEntry(log, A.deviceId), 2));
    const roster = new RosterStore(tmp('unr-'));
    await roster.load();
    for (const e of log) await roster.append(e);
    const hub = new MemoryHub();
    const carrierV = hub.carrier('V');
    let now = 1_000_000;
    const link = new Link({
      identity: A, setId, carrier: hub.carrier('A'), meshDir: tmp('unr-A-'), secrets: () => new Map([[1, newSetSecret()]]),
      signKeyFor: (d) => roster.signKeyFor(d), isRemoved: (d) => roster.isRemoved(d),
      counter: { get: () => 0, set: async () => undefined }, onFrame: () => undefined, now: () => now,
    });
    await link.start(['g']);
    const vs = new FrameSender({ identity: V, setId });
    let n = 0;
    const unreadable = async (): Promise<void> => { n++; await carrierV.hold('g', vs.session.toString('hex'), n, vs.seal({ secret: newSetSecret(), gen: 9, group: 'g', kind: 'note', body: noteBody('x' + n) })); };
    await unreadable();
    expect(await link.caughtUp('g')).toBe(false);
    now += CAUGHT_UP_GRACE_MS / 2;
    await unreadable();
    expect(await link.caughtUp('g')).toBe(false);
    now += CAUGHT_UP_GRACE_MS;
    await unreadable();
    expect(await link.caughtUp('g')).toBe(true);
  });
});
