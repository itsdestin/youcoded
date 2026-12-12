// Files another device deleted are never unlinked here: they go to the device's trash, so the person can get them back the usual way (owner decision, Q-4).
// Where the system has no trash (a phone, a headless run) or it fails, the file moves to a holding place inside the project's own hidden folder: `.youcoded/deleted/<date>/<path>`, kept 30 days, never synced
// (the hidden folder is out of every scan). Only when BOTH fail does the file stay where it is (and the caller reports); it is never deleted outright.
import fs from 'fs';
import path from 'path';

export type TrashFn = (absPath: string) => Promise<void>;
export type RemoveOutcome = 'trashed' | 'held' | 'left';
/** How long the holding place keeps a removed file. */
const HOLD_DAYS = 30;

const dayName = (d: Date): string => d.toISOString().slice(0, 10);

/** Move `abs` (a file under `root`) out of the project: trash first, then the holding place. Never throws; `left` means both failed. */
export async function removeToTrash(root: string, rel: string, o: { trash?: TrashFn; today?: Date }): Promise<RemoveOutcome> {
  const abs = path.join(root, rel);
  if (o.trash) {
    try { await o.trash(abs); return 'trashed'; }
    catch (e) { void e; /* benign: the holding place below is the second way; both failing is reported by the caller */ }
  }
  try {
    const dest = path.join(root, '.youcoded', 'deleted', dayName(o.today ?? new Date()), ...rel.split('/'));
    await fs.promises.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    // a second removal of the same name on the same day keeps both
    let target = dest; for (let n = 2; await fs.promises.lstat(target).then(() => true, () => false /* benign: free name */); n++) target = `${dest}.${n}`;
    try { await fs.promises.rename(abs, target); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
      await fs.promises.copyFile(abs, target, fs.constants.COPYFILE_EXCL);   // another file system: copy first, remove the original only once the copy exists
      await fs.promises.rm(abs);
    }
    return 'held';
  } catch (e) { void e; /* benign: reported by the caller as `left` */ return 'left'; }
}

/** Remove holding-place days older than HOLD_DAYS. Cheap: one folder listing. Never follows a link: if the hidden folder or the holding place is a link (something other than this app made it), nothing is removed and `report` is told once. */
export async function sweepHolding(root: string, today: Date = new Date(), report?: (why: string) => void): Promise<number> {
  const hid = path.join(root, '.youcoded'); const base = path.join(hid, 'deleted');
  for (const d of [hid, base]) {
    const st = await fs.promises.lstat(d).catch(() => null /* benign: nothing held yet */);
    if (!st) return 0;
    if (st.isSymbolicLink() || !st.isDirectory()) { report?.('holding-place-is-a-link'); return 0; }
  }
  const names = await fs.promises.readdir(base, { withFileTypes: true }).catch(() => [] as fs.Dirent[] /* benign: nothing held */);
  const cutoff = dayName(new Date(today.getTime() - HOLD_DAYS * 86_400_000));
  let n = 0;
  // WHY only real folders: a day folder that is itself a link is left alone (rm of a link removes the link, but nothing here ever reaches through one)
  for (const d of names) if (d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name) && d.name < cutoff) { await fs.promises.rm(path.join(base, d.name), { recursive: true, force: true }); n++; }
  return n;
}
