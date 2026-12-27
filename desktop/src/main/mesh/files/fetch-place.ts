// Where a copied project goes on this device, whether it fits, and what stays behind. Pure or async; nothing here blocks the main process.
//
// WHERE (owner decision): the same place relative to the home folder as on the device that has it ("~/Documents/Thesis" stays "~/Documents/Thesis"). A folder that was not under the other
// device's home goes under "<home>/YouCoded Projects/<name>", and so does one that would land where things run by themselves. Every part of the path is checked, because the other device chose it: nothing named "..", nothing git or this app reads
// as its own, nothing a file system on any of the three platforms refuses.
import fs from 'fs';
import path from 'path';
import { DEFAULT_IGNORED_DIR_NAMES, MAX_SYNC_FILE_BYTES, validateSyncName } from '../../sync-spaces/guards';
import { foldComponent, neverSyncRule } from './inbound';
import { keynoteOnDisk, keynotesOnDisk } from './keynote';
import { MAYBE_GENERATED, looksGenerated } from './generated';
import type { Stay } from './fetch-wire';

const FALLBACK_FOLDER = 'YouCoded Projects';

/** Split a folder path written on any platform into its parts, and say whether it was written Windows style. */
function parts(p: string): { segs: string[]; win: boolean } {
  // WHY not "contains a backslash": on Linux and macOS a backslash is an ordinary letter in a name; only a drive letter or a \\server prefix says the path came from Windows
  const win = /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
  return { segs: p.split(win ? /[\\/]+/ : /\/+/).filter((s) => s !== ''), win };
}
const sameSeg = (a: string, b: string, win: boolean): boolean => (win ? a.toLowerCase() === b.toLowerCase() : a === b);
const segmentOk = (s: string): boolean => {
  if (validateSyncName(s) !== null) return false;
  // WHY no dot-prefixed part anywhere: the other device chooses this path, and ~/.ssh, ~/.config/autostart, ~/.local/bin or a tool's plugin folder are places a copied file could act on its own
  if (s.startsWith('.')) return false;
  const f = foldComponent(s);
  return f !== '.git' && f !== '.youcoded' && f !== '' && !/^git~\d/.test(f);
};

/** Places (from home) whose contents a system runs by itself, and on Windows any short name, which may stand for one. */
const RUNS_BY_ITSELF: Partial<Record<NodeJS.Platform, RegExp>> = {
  win32: /^(appdata|bin|scoop|go\/bin|(onedrive[^/]*\/)?documents\/(windows)?powershell)(\/|$)|^go$|~\d/i,
  darwin: /^(library|bin)(\/|$)/i,
  linux: /^bin(\/|$)/,
};

/** The folder on THIS device for a project that lives at `srcFolder` on a device whose home folder is `srcHome`. Always inside `myHome`. */
export function destinationFor(srcFolder: string, srcHome: string, myHome: string, name: string, on: NodeJS.Platform = process.platform): string {
  const f = parts(srcFolder); const h = parts(srcHome);
  const inside = h.segs.length > 0 && f.segs.length > h.segs.length && h.segs.every((s, i) => sameSeg(s, f.segs[i], f.win));
  if (inside) {
    const rel = f.segs.slice(h.segs.length);
    if (rel.every(segmentOk) && !RUNS_BY_ITSELF[on]?.test(rel.join('/'))) return path.join(myHome, ...rel);
  }
  // WHY the last part of the path and not the project's display name: the name is only a label; this is a folder name that already existed on the other device
  const last = f.segs[f.segs.length - 1] ?? name;
  // WHY dots are stripped here: the final name may not start with a dot either (a hidden folder); what is left is still the person's name for it
  const plain = (s: string): string => s.replace(/^\.+/, '');
  const safe = segmentOk(plain(last)) ? plain(last) : segmentOk(plain(name)) ? plain(name) : 'Project';
  return path.join(myHome, FALLBACK_FOLDER, safe);
}

/** Is `dest` (or the temp folder beside it) inside a folder that is already a synced project here, or does a synced project lie inside `dest`? Pure path arithmetic on resolved paths. */
export function overlapsProject(dest: string, projects: readonly string[]): boolean {
  const d = path.resolve(dest); const parent = path.dirname(d);
  const within = (child: string, root: string): boolean => child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  return projects.some((p) => { const r = path.resolve(p); return within(d, r) || within(parent, r) || within(r, d); });
}

export type DestinationState = 'free' | 'empty-folder' | 'exists';
/** What is at `dest` right now. A folder with anything in it, a file, a link: `exists` (never written into). */
export async function destinationState(dest: string): Promise<DestinationState> {
  let st: fs.Stats;
  try { st = await fs.promises.lstat(dest); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'free'; throw e; }
  if (!st.isDirectory()) return 'exists';
  return (await fs.promises.readdir(dest)).length === 0 ? 'empty-folder' : 'exists';
}

/** Free bytes on the volume that holds `somewhere` (its nearest folder that exists). Asked with the async statfs: the blocking one froze the main process on a slow disk. */
export async function freeBytesNear(somewhere: string): Promise<number> {
  let p = path.resolve(somewhere);
  for (;;) {
    try { const s = await fs.promises.statfs(p); return Number(s.bavail) * Number(s.bsize); }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const up = path.dirname(p);
      if ((code === 'ENOENT' || code === 'ENOTDIR') && up !== p) { p = up; continue; }
      throw e;
    }
  }
}

/** The room a copy needs. The lasting cost is the files plus one history. The PEAK is higher while the copy is brought in: the downloaded file and the
 *  objects fetched from it are both there (2 x history) until the file is deleted, which happens BEFORE the files are written (project.ts importBundle), so
 *  the peak is the larger of the two moments and not their sum. 10 % to spare: pack index files and folder blocks of many small files are not in the byte
 *  counts; still an over-estimate. */
export function bytesNeeded(o: { bytes: number; historyBytes: number }): number { return Math.ceil(Math.max(2 * o.historyBytes, o.bytes + o.historyBytes) * 1.1); }

/** How far one look through a folder goes before it is called too large. The other device shows it is preparing meanwhile and waits up to two minutes (fetch.ts ask). */
export const LOOK_MAX_ENTRIES = 1_000_000;
export const LOOK_MAX_MS = 45_000;

export interface StaysResult { stays: Stay[]; total: number; cut: boolean; /** with `count`: the files that would travel and their size */ files: number; bytes: number }
/**
 * What on the folder will NOT travel: secrets files and generated or huge folders (named by DEFAULT_IGNORES, found without going into them), plus `oversize` (files left out for size, which staging
 * already knows). Bounded by the number of entries looked at and by time; stops at once when `signal` fires; `cut` says the search ended early.
 */
export async function findStays(root: string, o: { oversize: string[]; /** also count the files that would travel (a project that is not shared yet has no history to ask) */ count?: boolean; maxFileBytes?: number; signal?: AbortSignal; maxVisited?: number; budgetMs?: number; keep?: number; now?: () => number }): Promise<StaysResult> {
  const now = o.now ?? Date.now; const start = now();
  const maxVisited = o.maxVisited ?? LOOK_MAX_ENTRIES; const budget = o.budgetMs ?? LOOK_MAX_MS; const keep = o.keep ?? 100;
  const found: Stay[] = [];
  let total = 0; let visited = 0; let cut = false; let files = 0; let bytes = 0;
  const add = (s: Stay): void => { total++; if (found.length < keep) found.push(s); };
  for (const p of o.oversize) add({ path: p, why: 'over-cap' });
  const queue: string[] = [''];
  walk: while (queue.length) {
    if (o.signal?.aborted) throw new Error('stopped');
    if (visited >= maxVisited || now() - start > budget) { cut = true; break; }
    const rel = queue.shift()!;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true }); }
    catch (e) { const c = (e as NodeJS.ErrnoException).code; if (c === 'ENOENT' || c === 'EACCES' || c === 'ENOTDIR') continue; throw e; }
    for (const e of entries) {
      // WHY inside the loop: a single folder can hold a million entries, and the limits must stop that one too
      if (++visited > maxVisited || now() - start > budget) { cut = true; break walk; }
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;                              // links are never copied and are not "left behind" files either
      if (e.isDirectory()) {
        if (e.name === '.youcoded') continue;                        // this app's own folder: not the person's
        if (DEFAULT_IGNORED_DIR_NAMES.has(e.name) && (!MAYBE_GENERATED.includes(e.name) || await looksGenerated(root, r))) { add({ path: r, why: 'generated' }); continue; }
        // a folder named like a key file travels only when it is a Keynote presentation
        if (/\.key$/i.test(e.name) && !(await keynoteOnDisk(path.join(root, r)))) { add({ path: r, why: 'never-sync' }); continue; }
        queue.push(r);
      } else if (e.isFile()) {
        if (neverSyncRule(r, await keynotesOnDisk(root, [r]))) add({ path: r, why: 'never-sync' });
        else if (o.count) {
          const size = await fs.promises.stat(path.join(root, r)).then((st) => st.size, () => -1 /* benign: it vanished while looking */);
          if (size > (o.maxFileBytes ?? MAX_SYNC_FILE_BYTES)) add({ path: r, why: 'over-cap' }); else if (size >= 0) { files++; bytes += size; }
        }
      }
    }
  }
  return { stays: found, total, cut, files, bytes };
}
