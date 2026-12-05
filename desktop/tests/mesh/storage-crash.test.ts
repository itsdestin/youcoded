// A service-level crash sweep: kill the phone's chat store at EVERY file operation across a whole let-go (proof -> evict) and a whole fetch-back, then restart the service on the same folders.
// After every kill the chat is either fully here (identical bytes) or cleanly let go with the full copy on the keep-everything device, and opening it brings back identical bytes with a clean store.
// (The store's own sweep, store/crash.test.ts "evictBody and restoreBody", covers the same operations at the store level.)
import { afterEach, describe, expect, it } from 'vitest';
import { FaultFs } from '../../src/main/mesh/store/fault-fs';
import { CHAT, setup, type Rig } from './storage-rig';

let R: Rig; afterEach(async () => { await R?.W.stopAll(); });
/** Arm the shim so the k-th operation FROM NOW kills the store. */
const arm = (f: FaultFs, k: number): void => { (f as unknown as { failAt: number }).failAt = f.ops + k; };

/** Build the world with B's store on a fault shim (not armed), age the chat, and optionally let it go. Returns what the next phase needs. */
async function world(letGo: boolean): Promise<{ ffs: FaultFs }> {
  const ffs = new FaultFs(Number.POSITIVE_INFINITY, { tear: true });
  R = await setup(['A', 'B'], ['B'], { exchanges: 2, storeFs: { B: ffs } });
  await R.age(31);
  if (letGo) expect((await R.drive(R.W.devs.B.svc.storageSweep())).letGo).toEqual([CHAT]);
  return { ffs };
}
/** After a kill: stop B (it may complain, its disk is "dead"), start it again on the same folders with the real file system, and check the invariants. */
async function afterKill(): Promise<void> {
  await R.W.stop('B').catch(() => undefined /* benign (test): the dead shim makes the close fail */);
  const B = await R.W.boot('B');
  await R.W.until(async () => (await B.svc.chats()).some((x) => x.chatId === CHAT), 'B lists the chat after the restart', 60_000);
  await R.W.elapse(60_000, 2_000);
  const state = await R.stored('B');
  expect(['here', 'evicted']).toContain(state);                                  // never half
  if (state === 'here') expect(await R.bytes('B')).toEqual(R.file);
  expect(await R.bytes('A')).toEqual(R.file);                                    // the full copy is on the keep-everything device throughout
  const open = await R.drive(B.svc.openChat(CHAT));
  expect(['here', 'restored']).toContain(open.status);
  expect(await R.bytes('B')).toEqual(R.file);
  expect(await B.svc.repVerify(Buffer.from((await R.row('B')).versions[0].version, 'hex'))).toBe(true);
}

describe('service crash sweep', () => {
  it('a kill at every file operation of a whole let-go (proof -> evict)', async () => {
    const { ffs } = await world(false); const before = ffs.ops;
    await R.drive(R.W.devs.B.svc.storageSweep()); const n = ffs.ops - before;       // how many file operations one let-go makes
    expect(n).toBeGreaterThan(2); await R.W.stopAll();
    for (let k = 1; k <= n; k++) {
      const w = await world(false); arm(w.ffs, k);
      await R.drive(R.W.devs.B.svc.storageSweep()).catch(() => undefined /* benign (test): the kill makes the let-go fail; what matters is the state after a restart */);
      await afterKill(); await R.W.stopAll();
    }
  }, 1_700_000);
  it('a kill at every file operation of a whole fetch-back', async () => {
    const { ffs } = await world(true); const before = ffs.ops;
    await R.drive(R.W.devs.B.svc.openChat(CHAT)); const n = ffs.ops - before;
    expect(n).toBeGreaterThan(2); await R.W.stopAll();
    for (let k = 1; k <= n; k++) {
      const w = await world(true); arm(w.ffs, k);
      await R.drive(R.W.devs.B.svc.openChat(CHAT)).catch(() => undefined /* benign (test): see above */);
      await afterKill(); await R.W.stopAll();
    }
  }, 1_700_000);
});
