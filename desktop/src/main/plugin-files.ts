// Read-only facts about an installed plugin's folder, and keeping copies of one.
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Written by programs rather than people: not a change the person made.
const IGNORED = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store', '.youcoded-pin']);

/** Fingerprint of a folder's files (paths + bytes). '' when it cannot be read. */
// Async: it reads every byte of the folder, on the process that also draws the app's windows.
export async function folderHash(dir: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = async (rel: string): Promise<void> => {
    const entries = (await fs.promises.readdir(path.join(dir, rel), { withFileTypes: true }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (IGNORED.has(entry.name)) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(childRel);
      else if (entry.isFile()) {
        const bytes = await fs.promises.readFile(path.join(dir, childRel));
        hash.update(`${childRel}\0${bytes.length}\0`).update(bytes);
      }
    }
  };
  try {
    if (!(await fs.promises.stat(dir)).isDirectory()) return '';
    await walk('');
    return hash.digest('hex');
  } catch {
    return '';
  }
}

/** The commit a cloned plugin sits on, read from its .git folder (no git needed). */
export function readGitHead(dir: string): string | null {
  const gitDir = path.join(dir, '.git');
  const read = (file: string): string | null => {
    try { return fs.readFileSync(path.join(gitDir, file), 'utf8'); } catch { return null; }
  };
  const head = read('HEAD')?.trim();
  if (!head) return null;
  const ref = head.startsWith('ref: ') ? head.slice(5) : null;
  const sha = ref
    ? read(ref)?.trim() ?? read('packed-refs')?.split('\n').find((l) => l.endsWith(` ${ref}`))?.split(' ')[0]
    : head;
  return sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/** The app's own marketplace folder. Read at call time so tests can move the home folder. */
export function marketplaceHome(): string {
  return path.join(os.homedir(), '.youcoded', 'marketplace');
}

/** A new address for a kept copy each time, so a later one never overwrites it. */
export function previousPath(label: string): string {
  return path.join(marketplaceHome(), 'previous', `${label}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
}

/** Moves a replaced copy somewhere it can be got back from. Never deletes it. */
export async function keepCopy(dir: string, label: string): Promise<string> {
  const dest = previousPath(label);
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fs.promises.rename(dir, dest);
  } catch {
    // Another disk: copy, then remove only once the copy is complete.
    await fs.promises.cp(dir, dest, { recursive: true, verbatimSymlinks: true });
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  return dest;
}

/** Copy a folder tree while nothing else runs. WHY the filter that keeps everything: without one Node copies in
 *  native code, which on Windows kills the whole app when the path has letters like "ñ" (seen in CI, Node 22). */
export function copyTreeSync(from: string, to: string): void {
  fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, filter: () => true });
}

/** The same for the one-time plugin move at launch, which runs before anything may read a plugin. */
export function keepCopySync(dir: string, label: string): void {
  const dest = previousPath(label);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(dir, dest);
  } catch {
    copyTreeSync(dir, dest);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
