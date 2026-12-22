// TWO identities that must not be merged:
// - getDeviceIdentity: per-INSTALL, for leases. The dev and built apps share ~/.claude but
//   have separate userData, so leases coordinate them. Do not make it machine-scoped.
// - getMachineIdentity: per-MACHINE, for the device registry (the built app's id).
// Neither lives in ~/.claude, which may be replicated across machines.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteSync } from './atomic-write';

// Never creates one; null = no durable identity here.
function readIdFile(dir: string): { id: string } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'device-id.json'), 'utf8'));
    if (typeof parsed?.id === 'string' && parsed.id) return { id: parsed.id };
  } catch { /* absent or corrupt */ }
  return null;
}

export function getDeviceIdentity(userDataDir: string): { id: string } {
  const existing = readIdFile(userDataDir);
  if (existing) return existing;
  const fresh = { id: randomUUID() };
  try {
    atomicWriteSync(path.join(userDataDir, 'device-id.json'), JSON.stringify(fresh));
  } catch { /* read-only disk: ephemeral id this launch — see getMachineIdentity */ }
  return fresh;
}

/** The device registry's identity: the BUILT app's install id. Pass its userData dir as captured
 *  BEFORE any dev-profile override. READ-ONLY: a dev profile must never mint it.
 *  null (built app never run, or its id never persisted): the caller MUST skip registration,
 *  or an orphan row appears on every launch. */
export function getMachineIdentity(builtAppUserDataDir: string): { id: string } | null {
  return readIdFile(builtAppUserDataDir);
}
