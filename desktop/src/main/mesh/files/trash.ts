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

const TIMED_OUT = Object.assign(new Error('the system trash took too long'), { timedOut: true });
/** A failure that is about THIS file (no permission, in use, gone, read-only): that file alone goes to the holding place; the system trash is not blamed. Anything else (an unknown error, no trash service) counts against the trash. */
function isPerFileError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException)?.code; const msg = String((e as Error)?.message ?? '');
  return (typeof code === 'string' && ['EACCES', 'EPERM', 'ENOENT', 'EBUSY', 'EROFS', 'ENOTEMPTY', 'EISDIR'].includes(code)) || /permission|denied|not permitted|no such file|in use|busy|read-only/i.test(msg);
}

/** True for a real folder or for nothing at all; false for a link or anything else. */
async function isPlainDirOrAbsent(p: string): Promise<boolean> {
  const st = await fs.promises.lstat(p).catch(() => null /* benign: not there yet */);
  return !st || (st.isDirectory() && !st.isSymbolicLink());
}

/** Move `abs` (a file under `root`) out of the project: trash first, then the holding place. Never throws; `left` means both failed. */
export async function removeToTrash(root: string, rel: string, o: { trash?: TrashFn; today?: Date; /** the longest the system trash may take before the holding place is used (default 10 s) */ trashMs?: number; /** told how long a slow trash took */ log?: (m: string) => void; /** called when the system trash timed out or failed, so the caller can stop asking it for a while */ onTrashFailed?: () => void }): Promise<RemoveOutcome> {
  const abs = path.join(root, rel);
  if (o.trash) {
    const t0 = Date.now(); let timer: NodeJS.Timeout | undefined;
    try {
      // WHY a limit (live run 7: a deletion arrived after two minutes): the system trash is another program (a desktop service call); while it is slow, every other thing this project does waits behind it. Past the limit the file goes to the holding place instead.
      await Promise.race([o.trash(abs), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(TIMED_OUT), o.trashMs ?? 10_000); timer.unref?.(); })]);
      if (Date.now() - t0 > 1000) o.log?.(`the system trash took ${Date.now() - t0} ms`);
      return 'trashed';
    }
    catch (e) { if (e === TIMED_OUT || !isPerFileError(e)) o.onTrashFailed?.(); o.log?.(`the system trash did not take the file (${Date.now() - t0} ms): ${(e as Error).message.slice(0, 80)}`); /* benign: the holding place below is the second way; both failing is reported by the caller */ }
    finally { if (timer) clearTimeout(timer); }
  }
  try {
    // WHY the same rule as the sweep (review S3): when the hidden folder or the holding place is a link (something else made it) a file moved "into" it would land wherever the link points; nothing is moved and the caller reports `left`
    const hid = path.join(root, '.youcoded'); const day = path.join(hid, 'deleted', dayName(o.today ?? new Date()));
    for (const d of [hid, path.join(hid, 'deleted')]) if (!(await isPlainDirOrAbsent(d))) return 'left';
    // WHY a second removal of the same name on the same day goes into a numbered DAY folder (`2026-12-13.2/...`) and not to a renamed file: the original path stays exactly
    // what it was, so the "Restore deleted files" list (held.ts) can put the file back where it came from. Both are kept.
    let dayDir = day;
    for (let n = 2; await fs.promises.lstat(path.join(dayDir, ...rel.split('/'))).then(() => true, () => false /* benign: free name */); n++) dayDir = `${day}.${n}`;
    const target = path.join(dayDir, ...rel.split('/'));
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    if (!(await isPlainDirOrAbsent(dayDir))) return 'left';
    try { await fs.promises.rename(abs, target); }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && o.trash) return 'trashed';   // the slow system trash finished meanwhile: the file is out of the folder and in the trash
      if (code !== 'EXDEV') throw e;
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
  for (const d of names) if (d.isDirectory() && /^\d{4}-\d{2}-\d{2}(\.\d+)?$/.test(d.name) && d.name.slice(0, 10) < cutoff) { await fs.promises.rm(path.join(base, d.name), { recursive: true, force: true }); n++; }
  return n;
}
