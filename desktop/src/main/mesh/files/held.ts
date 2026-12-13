// The holding place for removed files, as a list a person can read and restore from (design deck mesh-sync.design-2, "Restore deleted files").
//
// WHAT IS LISTED: the files trash.ts keeps in `<project>/.youcoded/deleted/<day>/<original path>`. That is where a removed file goes on a phone (it has no system trash)
// and on any device whose system trash would not take it. On a computer whose system trash DID take the file, the file is in that trash and the person restores it there; this list cannot see it.
//
// RESTORE NEVER OVERWRITES (owner rule): a file already at the original path stays untouched and the restored one is kept beside it under the same kind of name the app uses for a kept
// version, `name (from <device>, <date>).ext` (sync-spaces/guards.ts conflictCopyName). Nothing is deleted from the holding place until the copy exists.
import fs from 'fs';
import path from 'path';
import { conflictCopyName } from '../../sync-spaces/guards';

export interface HeldFile { /** Opaque: `<day folder>/<original path>`. Give it back to restoreHeld. */ id: string; /** Original path inside the project, with `/`. */ path: string; /** When it was removed (the start of that day, UTC). */ removedMs: number; size: number }
export interface RestoredFile { id: string; path: string; /** The path it now has; differs from `path` when something was already there. */ keptAs: string }
const DAY = /^(\d{4}-\d{2}-\d{2})(?:\.\d+)?$/;

const lstatOrNull = (p: string): Promise<fs.Stats | null> => fs.promises.lstat(p).then((s) => s, () => null /* benign: not there */);
async function plainDir(p: string): Promise<boolean> { const st = await lstatOrNull(p); return !!st && st.isDirectory() && !st.isSymbolicLink(); }

/** Every held file of one project. A link anywhere in the holding place stops the walk there (nothing here ever follows one). */
export async function listHeld(root: string): Promise<HeldFile[]> {
  const base = path.join(root, '.youcoded', 'deleted');
  if (!(await plainDir(path.join(root, '.youcoded'))) || !(await plainDir(base))) return [];
  const out: HeldFile[] = [];
  const walk = async (dir: string, rel: string, day: string, removedMs: number): Promise<void> => {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[] /* benign: unreadable folder lists nothing */)) {
      const sub = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) await walk(path.join(dir, e.name), sub, day, removedMs);
      else if (e.isFile()) { const st = await lstatOrNull(path.join(dir, e.name)); if (st) out.push({ id: `${day}/${sub}`, path: sub, removedMs, size: st.size }); }
    }
  };
  for (const d of await fs.promises.readdir(base, { withFileTypes: true }).catch(() => [] as fs.Dirent[] /* benign: nothing held */)) {
    const m = DAY.exec(d.name);
    if (m && d.isDirectory() && !d.isSymbolicLink()) await walk(path.join(base, d.name), '', d.name, Date.parse(`${m[1]}T00:00:00Z`));
  }
  return out.sort((a, b) => b.removedMs - a.removedMs || a.path.localeCompare(b.path));
}

/** Put held files back. `failed` names ids that could not be restored (unknown id, vanished, a folder in the way); each stays in the holding place. Never throws. */
export async function restoreHeld(root: string, ids: string[], o: { deviceName: string; now?: Date }): Promise<{ restored: RestoredFile[]; failed: string[] }> {
  const base = path.join(root, '.youcoded', 'deleted'); const restored: RestoredFile[] = []; const failed: string[] = [];
  const day = o.now ?? new Date();
  for (const id of ids) {
    try {
      const slash = id.indexOf('/'); const dayName = id.slice(0, slash); const rel = id.slice(slash + 1);
      // WHY strict: an id comes from a screen; it may only name a plain relative path inside a day folder
      if (slash < 1 || !DAY.test(dayName) || !rel || rel.split('/').some((s) => s === '' || s === '.' || s === '..') || rel.includes('\\') || path.isAbsolute(rel)) { failed.push(id); continue; }
      const src = path.join(base, dayName, ...rel.split('/'));
      const st = await lstatOrNull(src);
      if (!st || !st.isFile() || st.isSymbolicLink() || !(await plainDir(base))) { failed.push(id); continue; }
      let target = rel; let n = 2;
      while (await lstatOrNull(path.join(root, ...target.split('/')))) target = conflictCopyName(rel, n === 2 ? o.deviceName : `${o.deviceName} ${n}`, day), n++;
      const dest = path.join(root, ...target.split('/'));
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      // WHY copy-then-remove with EXCL and not rename: a rename silently replaces a file that appeared meanwhile; EXCL fails instead, and the held copy is only removed once the copy exists
      await fs.promises.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
      await fs.promises.rm(src);
      for (let d = path.dirname(src); d.startsWith(base + path.sep); d = path.dirname(d)) { try { await fs.promises.rmdir(d); } catch { break; /* benign: not empty (or gone): stop tidying */ } }
      restored.push({ id, path: rel, keptAs: target });
    } catch { failed.push(id); /* benign: reported to the caller as failed; the file stays held */ }
  }
  return { restored, failed };
}
