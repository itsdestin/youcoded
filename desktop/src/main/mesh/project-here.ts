// project-here.ts — "is this chat's project folder on THIS device?", answered once per folder, off the main thread's hot path, and delivered WITH the Resume rows.
//
// WHY here (owner deck mesh-sync-talk-only-offer, 2026-12-10): the screens put "(Not Available)" after the project's name when its folder is not on this device. The check must never be a sync fs call or a per-row
// call on every render (performance.md rule 1), so main answers it while it builds the list: one async `stat` per DISTINCT folder (never per row), the answers cached for a short while, and the rows carry the result
// (`missingProject`), the same flag the conversation-store rows already carry.
import fs from 'fs';
import type { PastSession } from '../../shared/types';

const TTL_MS = 30_000;
const BATCH = 24;
const cache = new Map<string, { here: boolean; at: number }>();

async function isHere(dir: string, now: number): Promise<boolean> {
  const hit = cache.get(dir);
  if (hit && now - hit.at < TTL_MS) return hit.here;
  const here = await fs.promises.stat(dir).then((st) => st.isDirectory(), () => false /* benign: no such folder = the project is not here */);
  cache.set(dir, { here, at: now });
  return here;
}

/** The same rows, with `missingProject: true` on every row whose project folder is not on this device. A list where nothing changes comes back as the same array. */
export async function markMissingProjects(rows: PastSession[], now: () => number = Date.now): Promise<PastSession[]> {
  const dirs = [...new Set(rows.filter((r) => r.projectPath && !r.missingProject).map((r) => r.projectPath))];
  if (dirs.length === 0) return rows;
  const t = now();
  const missing = new Set<string>();
  for (let i = 0; i < dirs.length; i += BATCH) {
    await Promise.all(dirs.slice(i, i + BATCH).map(async (d) => { if (!(await isHere(d, t))) missing.add(d); }));
  }
  if (missing.size === 0) return rows;
  return rows.map((r) => (r.projectPath && !r.missingProject && missing.has(r.projectPath) ? { ...r, missingProject: true } : r));
}

/** Tests only. */
export function resetProjectHereCacheForTests(): void { cache.clear(); }
