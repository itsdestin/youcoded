// "This device lost its key, pair it again" (DECISIONS §2 phone parity; keystore.ts 'key-lost'; app/.../SecretVault.kt).
//
// WHAT HAPPENED: Android removed the Keystore key that sealed this phone's Mesh key file (a changed lock screen, a restore onto another phone).
// The sealed file can never open again, so this phone's old Mesh identity is gone for good. The phone's chats and projects are ordinary files and are NOT touched.
//
// WHAT THIS DOES (in this order, each step safe to repeat after a kill):
//   1. writes a marker `<userData>/mesh-needs-repair.json` (so the screens keep saying "pair again" across restarts, until a pairing succeeds);
//   2. deletes the old Mesh key file and the receiver state that belonged to the old identity (group.bin, link-state.bin);
//   3. tells the phone app the loss is dealt with (SecretKeyStore.acknowledgeLoss), after which the app stops saying `key_lost`.
// The Mesh then starts as a fresh, UNPAIRED device (never silently joined to the old set): the person pairs it again like any new device.
import fs from 'fs';
import path from 'path';
import { writeFileDurable } from './fs-durable';

const MARKER = 'mesh-needs-repair.json';
// WHY these two only: they are sealed under, or counted against, the lost key. The chat store, project history and everything else in the folder are data the phone keeps.
const OLD_IDENTITY_FILES = ['group.bin', 'link-state.bin'];

export async function readNeedsRepair(userData: string): Promise<boolean> {
  try { return (JSON.parse(await fs.promises.readFile(path.join(userData, MARKER), 'utf8')) as { needsRepair?: unknown })?.needsRepair === true; }
  catch { return false; /* benign: no marker = nothing to repair */ }
}
export async function clearNeedsRepair(userData: string): Promise<void> { await fs.promises.rm(path.join(userData, MARKER), { force: true }); }

/** Do the three steps. True when the Mesh may start as a fresh device; false when it must stay refused (a file could not be removed, or the phone app did not acknowledge). Never throws. */
export async function repairAfterKeyLoss(o: { userData: string; acknowledge: () => Promise<void> }): Promise<boolean> {
  try {
    await writeFileDurable(path.join(o.userData, MARKER), Buffer.from(JSON.stringify({ needsRepair: true, at: Date.now() })), 0o600);
    for (const f of OLD_IDENTITY_FILES) await fs.promises.rm(path.join(o.userData, 'mesh', f), { force: true });
    await o.acknowledge();
    return true;
  } catch { return false; /* benign: nothing is lost, the next start finds the same loss word and tries again */ }
}
