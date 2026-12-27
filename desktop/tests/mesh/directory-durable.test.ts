// A version announcement is acted on only after it is on disk. A device that learned a version, stored lines for it, or told a peer "got it" while the record was
// still being written would, after a power cut, hold lines for a version it does not know, and the sender (which got its ack) would never offer them again.
import { describe, expect, it } from 'vitest';
import { type ReplicatorCrypto } from '../../src/main/mesh/replicator/directory';
import { LegacyDirectory } from './legacy-directory';
import { type IntroBody } from '../../src/main/mesh/replicator/wire';
import { realFs, type Fs } from '../../src/main/mesh/store/fsio';
import { tmpRoot } from './support/store/testkit';
import { generateIdentity, signWith, verifySig } from '../../src/main/mesh/crypto/identity';

const crypto = (me: ReturnType<typeof generateIdentity>, other: ReturnType<typeof generateIdentity>): ReplicatorCrypto => {
  const all = [me, other];
  return { self: me.deviceId, sign: (m) => signWith(me, m), knows: (d) => all.some((x) => x.deviceId.equals(d)), verify: (d, m, s) => { const x = all.find((y) => y.deviceId.equals(d)); return !!x && verifySig(x.signKey, m, s); } };
};
/** The real file door, except that every rename of a file waits until the test opens the gate (the moment the record becomes durable) or fails it. */
function gatedFs(): { fs: Fs; open: () => void; fail: () => void; reached: () => Promise<void> } {
  let release!: () => void; let breakIt!: () => void; let arrived!: () => void;
  const gate = new Promise<void>((res, rej) => { release = res; breakIt = (): void => rej(new Error('disk full')); });
  gate.catch(() => undefined /* benign (test): the rejection is observed by the rename that awaits it */);
  const reached = new Promise<void>((r) => { arrived = r; });
  return { fs: { ...realFs, rename: async (a, b) => { arrived(); await gate; return realFs.rename(a, b); } }, open: release, fail: breakIt, reached: () => reached };
}
const setup = async () => {
  const A = generateIdentity(); const B = generateIdentity();
  const writer = new LegacyDirectory(realFs, (await tmpRoot('dir-dur-')).dir, crypto(A, B), { setId: Buffer.alloc(32) });
  const intro: IntroBody = await writer.announce({ version: Buffer.from('cc020001', 'hex'), chatId: 'claude-code:c', runtime: 'claude-code', parent: null, forkLine: null, forkHash: null, token: null, writer: A.deviceId });
  const root = (await tmpRoot('dir-dur-')).dir; const g = gatedFs();
  const receiver = new LegacyDirectory(g.fs, root, crypto(B, A), { setId: Buffer.alloc(32) });
  return { intro, root, g, receiver, B, A };
};

describe('the version directory and durability', () => {
  it('a version whose announcement is still being written is not yet known, and a second copy of it waits for the same write', async () => {
    const { intro, root, g, receiver, B, A } = await setup();
    const first = receiver.accept(intro); await g.reached();
    expect(receiver.describe(intro.version)).toBeNull();            // nothing may store lines for it or answer for it yet
    expect(receiver.wanted(intro.version)).toBe(false);
    let secondDone = false; const second = receiver.accept(intro).then((r) => { secondDone = true; return r; });
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(secondDone).toBe(false);                                 // the second copy is not "known" before the record is on disk
    // a power cut now: a fresh directory over the same folder knows nothing, which matches the nothing that was acted on
    const afterCrash = new LegacyDirectory(realFs, root, crypto(B, A), { setId: Buffer.alloc(32) }); await afterCrash.load();
    expect(afterCrash.describe(intro.version)).toBeNull();
    g.open();
    expect(await first).toBe('new'); expect(await second).toBe('known');
    expect(receiver.describe(intro.version)?.chatId).toBe('claude-code:c');
    const afterRestart = new LegacyDirectory(realFs, root, crypto(B, A), { setId: Buffer.alloc(32) }); await afterRestart.load();
    expect(afterRestart.describe(intro.version)?.chatId).toBe('claude-code:c'); // and once known, it survives
  });

  it('an announcement whose write fails is refused for every waiting copy and forgotten, so the same folder can take it again later', async () => {
    const { intro, root, g, receiver, B, A } = await setup();
    const first = receiver.accept(intro).then(() => 'ok', (e: Error) => e.message); await g.reached();
    const second = receiver.accept(intro).then(() => 'ok', (e: Error) => e.message);
    g.fail();
    expect(await first).toBe('disk full'); expect(await second).toBe('disk full');
    expect(receiver.describe(intro.version)).toBeNull();            // memory never holds what the disk does not
    expect(receiver.list()).toHaveLength(0);
    const again = new LegacyDirectory(realFs, root, crypto(B, A), { setId: Buffer.alloc(32) }); await again.load();
    expect(await again.accept(intro)).toBe('new');                   // nothing half-written is in the way
  });
});
