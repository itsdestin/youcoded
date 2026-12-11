// project-here.ts — "is this chat's project folder on THIS device?", answered once per folder, off the main thread's hot path, and delivered WITH the Resume rows.
//
// WHY here (owner deck mesh-sync-talk-only-offer, 2026-12-10): the screens put "(Not Available)" after the project's name when its folder is not on this device. The check must never be a sync fs call or a per-row
// call on every render (performance.md rule 1), so main answers it while it builds the list: one async `stat` per DISTINCT folder (never per row), the answers cached for a short while, and the rows carry the result
// (`missingProject`), the same flag the conversation-store rows already carry.
import fs from 'fs';
import path from 'path';
import type { PastSession } from '../../shared/types';

const TTL_MS = 30_000;
const BATCH = 24;
const cache = new Map<string, { here: boolean; at: number }>();

/** Is this project folder on this device AND whole? A folder with the in-progress marker is a copy still being made (or one that failed): it is NOT here.
 *  WHY the marker: the copy normally lives in a sibling temp folder and only takes its real name at the end (fetcher.ts), so this is the second lock on the same door. */
export async function projectFolderIsHere(dir: string): Promise<boolean> {
  const isDir = await fs.promises.stat(dir).then((st) => st.isDirectory(), () => false /* benign: no such folder = the project is not here */);
  if (!isDir) return false;
  return fs.promises.lstat(path.join(dir, '.youcoded', 'fetch-in-progress')).then(() => false, () => true /* benign: no marker = a whole folder */);
}

async function isHere(dir: string, now: number): Promise<boolean> {
  const hit = cache.get(dir);
  if (hit && now - hit.at < TTL_MS) return hit.here;
  const here = await projectFolderIsHere(dir);
  cache.set(dir, { here, at: now });
  return here;
}

/** The same rows, with (WHY `resolve`: a chat records the folder as the OTHER device has it; a project copied here lives at this device's own place for it, and that is the folder to look at)
 *   `missingProject: true` on every row whose project folder is not on this device. A list where nothing changes comes back as the same array. */
export async function markMissingProjects(rows: PastSession[], now: () => number = Date.now, resolve?: (recorded: string) => Promise<string>): Promise<PastSession[]> {
  const dirs = [...new Set(rows.filter((r) => r.projectPath && !r.missingProject).map((r) => r.projectPath))];
  if (dirs.length === 0) return rows;
  const t = now();
  const missing = new Set<string>();
  for (let i = 0; i < dirs.length; i += BATCH) {
    await Promise.all(dirs.slice(i, i + BATCH).map(async (d) => { if (!(await isHere(resolve ? await resolve(d) : d, t))) missing.add(d); }));
  }
  if (missing.size === 0) return rows;
  return rows.map((r) => (r.projectPath && !r.missingProject && missing.has(r.projectPath) ? { ...r, missingProject: true } : r));
}

/** Forget every answer. WHY: a project copy that just finished makes "not on this device" untrue at once; the 30-second memory would keep "(Not Available)" showing after the files arrived. */
export function forgetProjectHere(): void { cache.clear(); }
/** Tests only. */
export function resetProjectHereCacheForTests(): void { cache.clear(); }
