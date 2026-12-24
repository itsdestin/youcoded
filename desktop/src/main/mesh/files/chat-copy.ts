// Where a watched chat's files are on THIS device: the synced copy of its project. A chat another device runs names files by that device's
// paths; this turns them into the same files of the copy here, and drops every path it cannot place inside the copy.
import fs from 'fs';
import path from 'path';

const fwd = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');
const absolute = (p: string): boolean => p.startsWith('/') || /^[a-zA-Z]:\//.test(p);
const under = (p: string, base: string): string | null => (p.startsWith(`${base}/`) ? p.slice(base.length + 1) : null);

/** Marks the placed files this device does not hold (not synced yet, deleted, or never part of the copy), so a button says so instead of doing nothing. */
export const markMissing = (files: Array<{ path: string; here: string }>): Promise<Array<{ path: string; here: string; missing?: true }>> =>
  Promise.all(files.map((f) => fs.promises.stat(f.here).then(() => f, () => ({ ...f, missing: true as const }) /* benign: that is the answer */)));

/** `folder`: the chat's folder here. `recorded`: the folder the chat's record names (the other device's spelling). Answers only the paths that have a place in `folder`. */
export async function placeInCopy(folder: string, recorded: string, paths: readonly string[]): Promise<Array<{ path: string; here: string }>> {
  const local = fwd(folder); const theirs = fwd(recorded);
  const names = new Set([path.posix.basename(theirs), path.posix.basename(local)].map((n) => n.toLowerCase()));
  const out: Array<{ path: string; here: string }> = [];
  for (const asked of paths) {
    const p = fwd(asked);
    let rel: string | null = absolute(p) ? under(p, theirs) ?? under(p, local) : p.replace(/^\.\//, '');
    if (rel === null) {
      // WHY looked for on disk: the running device may keep the project at a third place this device was never told; only a file that
      // really is in the copy, under a folder of the project's name, is taken. A wrong guess would open another file.
      const parts = p.split('/');
      for (let i = parts.length - 2; i >= 0 && rel === null; i--) {
        if (!names.has(parts[i].toLowerCase())) continue;
        const tail = parts.slice(i + 1).join('/');
        if (await fs.promises.stat(`${local}/${tail}`).then((s) => s.isFile(), () => false /* benign: not that place */)) rel = tail;
      }
    }
    if (rel && !rel.split('/').includes('..')) out.push({ path: asked, here: `${local}/${rel}` });
  }
  return out;
}
