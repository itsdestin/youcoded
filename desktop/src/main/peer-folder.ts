// A folder as ANOTHER device wrote it (a chat's project, an automation's folders, a page chat's folder). Ask here before touching the disk for one.
// WHY: on Windows, merely looking at a network address (\\server\share) signs this computer in to that server.
import fs from 'node:fs';
import { pathKey, readFolders } from './saved-folders';

/** A network address is looked at only when this very folder is saved on this device. Every other folder may be looked at. Touches no folder itself. */
export function mayLookAt(folder: string, saved: () => Array<{ path: string }> = readFolders): boolean {
  if (!/^[\\/]{2}/.test(folder)) return true;
  const key = pathKey(folder);
  return saved().some((f) => pathKey(f.path) === key);
}

/** Is it a folder here? An address that may not be looked at is answered "no" without a look. */
export async function peerFolderIsDir(folder: string): Promise<boolean> {
  if (!mayLookAt(folder)) return false;
  return fs.promises.stat(folder).then((st) => st.isDirectory(), () => false /* benign: not there */);
}
