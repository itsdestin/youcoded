// The Mesh off switch: ONE function answering "is the mesh on for this process" (design 7.2).
//
// DEFAULT OFF. Nothing in main/mesh/ may start, create a file, or open a socket unless this says yes.
//
// Two ways to turn it on, both explicit and both read from THIS process's own profile only:
//  1. A per-profile file `<userData>/mesh-switch.json` containing exactly {"enabled": true}. This is the
//     setting a later release flips (design 7.2); the test rig writes it into each device's home before boot.
//  2. The environment variable YOUCODED_MESH=1, for dev and test instances ONLY. WHY ignored in a packaged
//     build: an inherited variable in someone's shell must never switch on a feature that rewrites chat files
//     inside the app they actually use; a packaged build needs the file, which only a deliberate act creates.
//
// TEST MODE (YOUCODED_MESH_TEST=1, never in a packaged build, and only when the mesh is on) unlocks the two
// things that are unsafe outside a rig: the insecure plaintext key file and the loopback control server.
//
// WHY the file is read asynchronously and never created: main-process rule (no blocking calls), and "off" must
// leave the profile folder byte-for-byte as it was, so this module only ever READS.
import fs from 'fs';
import path from 'path';
export { MESH_SWITCH_FILE, isMeshOn, meshSwitch, type MeshSwitch, type MeshSwitchInput } from '../mesh-switch';

// ---- the super-host setting (phase 2): "this device holds the super-host role", kept NEXT TO mesh-switch.json ----
// WHY a file of its own and not a roster entry: the roster says WHO holds the role for the set; this says whether THIS device should start up acting as it (keeps every chat, speaks the keeper path). It is written only
// after the role statement is in the roster, and read at the next start. Read strictly (only `true` counts) and never created by reading, like the Mesh switch.
export const SUPER_HOST_FILE = 'super-host.json';
export async function readSuperHostSetting(userData: string): Promise<boolean> {
  try {
    return (JSON.parse(await fs.promises.readFile(path.join(userData, SUPER_HOST_FILE), 'utf8')) as { on?: unknown } | null)?.on === true;
  } catch {
    return false; // missing, unreadable or not JSON: not the super-host
  }
}
/** Save the setting whole-file-atomically (write a sibling, then rename), so a kill leaves the old answer or the new one. */
export async function writeSuperHostSetting(userData: string, on: boolean): Promise<void> {
  const file = path.join(userData, SUPER_HOST_FILE);
  const tmp = `${file}.${process.pid}.tmp`; // WHY per-process (workspace rule atomic-tmp-name-per-process): a dev instance and the built app can share a profile folder
  await fs.promises.writeFile(tmp, JSON.stringify({ on }), { mode: 0o600 });
  await fs.promises.rename(tmp, file);
}
