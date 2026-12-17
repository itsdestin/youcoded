// Is this one of Antigravity's own files? Before it uses a tool it reads that tool's description from its data folder, and it keeps its
// screenshots and logs there. Those are not the person's files, so reading one is not drawn, counted or listed as reading a file.
import os from 'node:os';
import path from 'node:path';
import { realpathNearestSync } from '../harness/tools/guards';

/** Recorded (1.5.32): `<home>/.gemini/antigravity-cli/{mcp,brain,…}`. */
const FOLDER = ['.gemini', 'antigravity-cli'];

const inside = (root: string, file: string): boolean => {
  const way = path.relative(root, file);
  return way.split(path.sep)[0] !== '..' && !path.isAbsolute(way);
};

/** `cwd` = the chat's folder, `home` = the home folder its agy runs with. In doubt the answer is no: the read is then drawn like any other. */
export function ownFilesOf(cwd: string, home: string = os.homedir()): (file: string) => boolean {
  return (file) => {
    // WHY this first: it is false for nearly every read of a chat, and only what is left costs a look at the disk.
    if (!path.isAbsolute(file) || !file.includes(FOLDER[1])) return false;
    // WHY: `link/../x` opens what lies beside the link's target, which cannot be told from the words of the path.
    if (file.split(/[\\/]/).includes('..')) return false;
    const typed = path.join(home, ...FOLDER);
    // WHY with links followed: a link in that folder may lead to a file of the person's, and the home folder may be a link itself.
    const [real, root, folder] = [realpathNearestSync(file), realpathNearestSync(typed), realpathNearestSync(cwd)];
    if (!real || !root || !folder) return false;
    // WHY: a chat opened on a folder in there is about the files in there.
    if (inside(root, folder) || inside(typed, path.resolve(cwd))) return false;
    return real !== root && inside(root, real);
  };
}
