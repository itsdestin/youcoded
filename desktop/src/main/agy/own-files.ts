// Is this one of Antigravity's own files? Before it uses a tool it reads that tool's description from its data folder, and it keeps its
// screenshots and logs there. Those are not the person's files, so reading one is not drawn, counted or listed as reading a file.
import os from 'node:os';
import path from 'node:path';
import { realpathNearestSync } from '../harness/tools/guards';

/** Recorded (1.5.32): `<home>/.gemini/antigravity-cli/{mcp,brain,…}`. */
const FOLDER = ['.gemini', 'antigravity-cli'];

/** `home` = the home folder the chat's agy runs with. */
export function ownFilesOf(home: string = os.homedir()): (file: string) => boolean {
  return (file) => {
    // WHY this first: it is false for nearly every read of a chat, and only what is left costs a look at the disk.
    if (!path.isAbsolute(file) || !file.includes(FOLDER[1])) return false;
    // WHY both with their links followed: a link in that folder may lead to a file of the person's, and the home folder may be a link itself.
    const [real, root] = [realpathNearestSync(file), realpathNearestSync(path.join(home, ...FOLDER))];
    if (!real || !root) return false;
    const inside = path.relative(root, real);
    return inside !== '' && inside.split(path.sep)[0] !== '..' && !path.isAbsolute(inside);
  };
}
