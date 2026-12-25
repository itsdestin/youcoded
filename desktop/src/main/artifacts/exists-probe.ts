// Existence checks for thousands of tracked files, many in deleted folders: a failed fs.access is costly, so each
// directory is checked once and files only when their directory exists.
import fs from 'fs';
import path from 'path';
import { mapLimit } from '../map-limit';

/** The directory cache lives for one request. */
export function createExistsProbe(concurrency = 32): {
  exists: (p: string) => Promise<boolean>;
  existsAll: (paths: string[]) => Promise<boolean[]>;
} {
  const dirs = new Map<string, Promise<boolean>>();
  const dirExists = (dir: string): Promise<boolean> => {
    const hit = dirs.get(dir);
    if (hit) return hit;
    const parent = path.dirname(dir);
    const probe = (async () => {
      if (parent !== dir && !(await dirExists(parent))) return false;
      return fs.promises.access(dir).then(() => true, () => false);
    })();
    dirs.set(dir, probe);
    return probe;
  };
  const exists = async (p: string): Promise<boolean> => {
    const dir = path.dirname(p);
    if (dir !== p && !(await dirExists(dir))) return false;
    return fs.promises.access(p).then(() => true, () => false);
  };
  return { exists, existsAll: (paths) => mapLimit(paths, concurrency, exists) };
}
