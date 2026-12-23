// Is this one of agy's own files (tool descriptions, screenshots, logs)? Reading one is not drawn or counted as reading a file.
import os from 'node:os';
import path from 'node:path';
import { realpathNearestSync } from '../harness/tools/guards';
import { isInside } from './helpers';

/** Recorded (1.5.32): `<home>/.gemini/antigravity-cli/{mcp,brain,…}`. */
const FOLDER = ['.gemini', 'antigravity-cli'];

/** In doubt, no: the read is then drawn. */
export function ownFilesOf(cwd: string, home: string = os.homedir()): (file: string) => boolean {
  return (file) => {
    // Cheap test first; only the rest costs a disk look.
    if (!path.isAbsolute(file) || !file.includes(FOLDER[1])) return false;
    // `link/../x` cannot be judged from the path's words.
    if (file.split(/[\\/]/).includes('..')) return false;
    const typed = path.join(home, ...FOLDER);
    // Follow links: one may lead to the person's file, and home may be a link.
    const [real, root, folder] = [realpathNearestSync(file), realpathNearestSync(typed), realpathNearestSync(cwd)];
    if (!real || !root || !folder) return false;
    // A chat opened on a folder in there is about those files.
    if (isInside(root, folder) || isInside(typed, path.resolve(cwd))) return false;
    return real !== root && isInside(root, real);
  };
}
