// Apple Keynote presentations end in ".key", as secret key files do. A "*.key" stays on its device UNLESS it shows itself to be a
// presentation: a zip holding Keynote's index (the usual form), or the older form, a folder holding it. A private key is never either.
import fs from 'fs';
import path from 'path';

/** What a presentation folder holds at its top. */
export const KEYNOTE_MARKS: readonly string[] = ['Index.zip', 'Index', 'index.apxl', 'index.apxl.gz'];
const IN_ZIP = ['Index/', 'Index.zip', 'index.apxl'];
/** A zip lists what it holds at its END; this much of it is looked at. */
const TAIL = 256 * 1024;
const ZIP_START = Buffer.from('PK\x03\x04', 'latin1');

export function isKeynoteBytes(bytes: Buffer): boolean {
  if (!bytes.subarray(0, 4).equals(ZIP_START)) return false;
  const tail = bytes.subarray(Math.max(0, bytes.length - TAIL));
  return IN_ZIP.some((n) => tail.includes(n));
}

/** The leading parts of `rel` that are named "*.key": the file itself, or folders above it. */
export function keyNamed(rel: string): string[] {
  const parts = rel.split('/');
  return parts.flatMap((c, i) => (/\.key$/i.test(c) ? [parts.slice(0, i + 1).join('/')] : []));
}

/** Is this file or folder a Keynote presentation? null: nothing there says either way (gone, or a folder with no index, perhaps just emptied). */
export async function keynoteOnDisk(full: string): Promise<boolean | null> {
  let st: fs.Stats;
  try { st = await fs.promises.lstat(full); } catch (e) { const c = (e as NodeJS.ErrnoException).code; if (c === 'ENOENT' || c === 'ENOTDIR') return null; return false; /* benign: unreadable counts as a key file */ }
  if (st.isDirectory()) {
    for (const m of KEYNOTE_MARKS) if (await fs.promises.lstat(path.join(full, m)).then(() => true, () => false /* benign: that mark is not there */)) return true;
    return null;
  }
  if (!st.isFile()) return false;
  try {
    const fh = await fs.promises.open(full, 'r');
    try {
      const head = Buffer.alloc(4); await fh.read(head, 0, 4, 0);
      if (!head.equals(ZIP_START)) return false;
      const tail = Buffer.alloc(Math.min(TAIL, st.size)); await fh.read(tail, 0, tail.length, st.size - tail.length);
      return IN_ZIP.some((n) => tail.includes(n));
    } finally { await fh.close(); }
  } catch { return false; /* benign: it cannot be read now, so it counts as a key file */ }
}

/** Which "*.key" paths among `rels` are presentations in the folder at `root`. `gone` answers for a path with nothing on disk. */
export async function keynotesOnDisk(root: string, rels: readonly string[], gone?: (rel: string) => Promise<boolean>): Promise<Set<string>> {
  const found = new Set<string>();
  for (const k of new Set(rels.flatMap(keyNamed))) {
    if ((await keynoteOnDisk(path.join(root, k))) ?? (gone ? await gone(k) : false)) found.add(k);
  }
  return found;
}
