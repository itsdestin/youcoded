// One super-host per data folder. WHY its own lock at all: setup starts a copy of its own and the service starts another, and a slow start answers on no socket for
// minutes, so the socket cannot say whether one is there. This is the app's own lock (mesh/store/lock.ts): a holder that died or a reboot never leaves it stuck.
import fs from 'fs';
import path from 'path';
import { acquireLock, type StoreLock } from '../mesh/store/lock';
import { StoreError } from '../mesh/store/errors';

/** Takes the data folder for this process (`start`, whatever started it); null when another live copy has it. */
export async function holdDataFolder(userData: string): Promise<StoreLock | null> {
  const dir = path.join(userData, 'superhost');
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  try { return await acquireLock(dir); } catch (e) {
    if (e instanceof StoreError && (e.code === 'store-locked' || e.code === 'store-locked-stale?')) return null;
    throw e;
  }
}

/** Is a copy running on this folder right now, answering or not? */
export async function dataFolderInUse(userData: string): Promise<boolean> {
  const l = await holdDataFolder(userData);
  await l?.release();
  return !l;
}
