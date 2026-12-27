// Gives the files a Windows device cannot save the names the person was shown, all at once. They are ordinary renames: the project's own saving carries them to the other devices.
// Nothing is ever replaced, and a stop halfway leaves each file under its old or its new name (for an instant under both).
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { renameNoClobber } from '../../office/office-file-ops';
import { unsafeNameReason, windowsCannotWrite } from './inbound';

export interface NameChange { path: string; to: string }
/** `left`: the files (old names) that were not renamed: open, changing, gone, or the new name is taken. */
export interface RenameNamesResult { renamed: number; left: string[] }

/** A file written this recently may still be being written. */
const SETTLE_MS = 5_000;

/** Which of these files a program has open. Linux only: macOS has no cheap way to ask. */
async function heldOpen(files: ReadonlySet<string>): Promise<Set<string>> {
  const held = new Set<string>();
  if (process.platform !== 'linux') return held;
  for (const pid of await fsp.readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    // another user's processes cannot be read: theirs are not counted
    const fds = await fsp.readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
    for (const fd of fds) { const to = await fsp.readlink(`/proc/${pid}/fd/${fd}`).catch(() => ''); if (files.has(to)) held.add(to); }
  }
  return held;
}

export async function renameNames(folder: string, changes: readonly NameChange[], settleMs = SETTLE_MS): Promise<RenameNamesResult> {
  const root = await fsp.realpath(folder);
  const inside = (p: string): boolean => p === root || p.startsWith(root + path.sep);
  const open = await heldOpen(new Set(changes.map((c) => path.join(root, c.path))));
  const left: string[] = [];
  let renamed = 0;
  for (const c of changes) {
    const from = path.join(root, c.path); const to = path.join(root, c.to);
    try {
      if (unsafeNameReason(c.to) !== null || windowsCannotWrite(c.to) || !inside(path.resolve(to)) || !inside(await fsp.realpath(path.dirname(from)))) throw new Error('not-allowed');
      const st = await fsp.lstat(from);
      if (open.has(from) || (!st.isSymbolicLink() && Date.now() - st.mtimeMs < settleMs)) { left.push(c.path); continue; }
      await fsp.mkdir(path.dirname(to), { recursive: true });
      // WHY asked again after making it: a shortcut standing where a folder of the new name goes must not send the file outside the project
      if (!inside(await fsp.realpath(path.dirname(to)))) throw new Error('not-allowed');
      await renameNoClobber(from, to);
      renamed++;
      // a folder that had a name Windows cannot write, now empty, goes with it (rmdir refuses one that is not)
      for (let dir = path.posix.dirname(c.path); dir !== '.' && windowsCannotWrite(dir); dir = path.posix.dirname(dir)) await fsp.rmdir(path.join(root, dir)).catch(() => undefined /* benign: not empty */);
    } catch (e) {
      console.warn('[mesh.files] a file was not renamed', (e as NodeJS.ErrnoException).code ?? (e as Error).name);
      left.push(c.path);
    }
  }
  return { renamed, left };
}
