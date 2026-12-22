// Read-only facts about an installed plugin's folder, and keeping copies of one.
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Written by programs rather than people: not a change the person made.
const IGNORED = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store', '.youcoded-pin']);

/** Fingerprint of a folder's files (paths + bytes). '' when it cannot be read. */
export function folderHash(dir: string): string {
  const hash = createHash('sha256');
  const walk = (rel: string): void => {
    const entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (IGNORED.has(entry.name)) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childRel);
      else if (entry.isFile()) {
        const bytes = fs.readFileSync(path.join(dir, childRel));
        hash.update(`${childRel}\0${bytes.length}\0`).update(bytes);
      }
    }
  };
  try {
    if (!fs.statSync(dir).isDirectory()) return '';
    walk('');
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

/** Moves a replaced copy somewhere it can be got back from. Never deletes it. */
export function keepCopy(dir: string, label: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(marketplaceHome(), 'previous', `${label}-${stamp}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(dir, dest);
  } catch {
    // Another disk: copy, then remove only once the copy is complete.
    fs.cpSync(dir, dest, { recursive: true, verbatimSymlinks: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return dest;
}
