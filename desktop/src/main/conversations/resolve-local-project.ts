// desktop/src/main/conversations/resolve-local-project.ts
// Resolve a record's project to a folder on THIS device. The materialize sweep and the Resume
// Browser share it: if they disagreed, the transcript could land under one slug while
// `claude --resume` ran from another cwd and found nothing. `originalPath` may be a foreign
// machine's path; launching there silently lands in $HOME and spawns blank.

import fs from 'node:fs';
import path from 'node:path';

/**
 * @param rec     `projectName` (folder basename) + `originalPath` (on the creating device).
 * @param managed managed-project name → this device's path.
 * @param saved   this device's saved folders.
 * @returns this device's folder, or null when the project is not present here.
 */
export async function resolveLocalProject(
  rec: { projectName: string; originalPath: string },
  managed: Map<string, string>,
  saved: Array<{ path: string }>,
  // Per-sweep cache: thousands of records share a few folders. Keep it for one sweep/browse only,
  // so a folder created later is seen next time.
  existsCache?: Map<string, Promise<boolean>>,
): Promise<string | null> {
  // originalPath wins when it exists here.
  if (rec.originalPath && await pathExists(rec.originalPath, existsCache)) return rec.originalPath;
  // Otherwise find this device's copy by name.
  const managedHit = managed.get(rec.projectName);
  if (managedHit) return managedHit;
  const hit = saved.find((f) => path.basename(f.path) === rec.projectName);
  if (hit && await pathExists(hit.path, existsCache)) return hit.path;
  return null;
}

/** existsSync off the main thread: any failure means "no". */
function pathExists(p: string, cache?: Map<string, Promise<boolean>>): Promise<boolean> {
  const hit = cache?.get(p);
  if (hit) return hit;
  const probe = fs.promises.access(p).then(() => true, () => false);
  cache?.set(p, probe);
  return probe;
}
