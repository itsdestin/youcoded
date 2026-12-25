// What may be run as administrator (behind a password box) is decided here and nowhere else.
//
// Callers name FIXED full paths in system folders and never search PATH: the app puts the person's own writable
// folders (~/.local/bin and others) ahead of /usr/bin, and pkexec looks a bare name up in that PATH before asking
// for the password, so anything planted there would run as administrator.
import path from 'path';
import { realpath, stat } from 'fs/promises';

export const PKEXEC = '/usr/bin/pkexec';

interface Disk {
  realpath: (p: string) => Promise<string>;
  stat: (p: string) => Promise<{ uid: number; mode: number }>;
}

/** True when only the administrator can change `file`: it and every folder above it. */
async function onlyAdminCanChange(file: string, disk: Disk): Promise<boolean> {
  for (let p = file; ; p = path.posix.dirname(p)) {
    const st = await disk.stat(p);
    if (st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
    if (path.posix.dirname(p) === p) return true;
  }
}

/**
 * The first of `candidates` that only the administrator can change, links followed, or null. Run the returned
 * path, not the candidate. Null means: ask for no password, and tell the person what to type instead.
 */
export async function findAdminProgram(candidates: readonly string[], disk: Disk = { realpath, stat }): Promise<string | null> {
  for (const found of candidates) {
    if (!path.posix.isAbsolute(found)) continue;
    try {
      const target = await disk.realpath(found);
      // The folder it was found in (who can repoint it) and the file it leads to, which is what runs.
      if (await onlyAdminCanChange(path.posix.dirname(found), disk) && await onlyAdminCanChange(target, disk)) return target;
    } catch { /* benign: not installed there */ }
  }
  return null;
}
