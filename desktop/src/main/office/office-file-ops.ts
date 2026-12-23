// File-system half of Office Home's Rename and "Make a copy"; office-ipc.ts decides whether a file may be touched.
import { constants as fsc, promises as fsp } from 'node:fs';
import path from 'node:path';

/** Windows device names; refused everywhere so files stay portable. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const FORBIDDEN = /[<>:"|?*]/;
// eslint-disable-next-line no-control-regex -- control characters are exactly what is being refused
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_NAME_BYTES = 255;

/** null when fine; oldName supplies the required extension. */
export function nameProblem(newName: unknown, oldName: string): string | null {
  if (typeof newName !== 'string' || newName.trim() === '' || /^[. ]+$/.test(newName)) return 'Type a name for this file.';
  if (/[\\/]/.test(newName)) return "A file name can't contain / or \\.";
  if (CONTROL.test(newName)) return "A file name can't contain control characters.";
  if (FORBIDDEN.test(newName)) return `A file name can't contain any of these: < > : " | ? *`;
  if (/[ .]$/.test(newName)) return "A file name can't end with a space or a period.";
  // Windows treats "CON.tar.docx" and "CON .docx" as CON.
  if (RESERVED.test(newName.split('.')[0].replace(/ +$/, ''))) return `"${newName.split('.')[0].trim()}" is a name your computer keeps for itself. Pick another.`;
  if (Buffer.byteLength(newName, 'utf8') > MAX_NAME_BYTES) return 'That name is too long.';
  // Each extension is one kind.
  if (path.extname(newName).toLowerCase() !== path.extname(oldName).toLowerCase()) {
    return `The file type has to stay ${path.extname(oldName).toLowerCase()}.`;
  }
  return null;
}

/** No hard links (FAT, network). EPERM is FAT's; a real one fails the rename too. */
const NO_LINKS = new Set(['EPERM', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK', 'EINVAL']);

export class NameTaken extends Error {
  constructor() { super('a file with that name is already there'); }
}

/** Same directory entry (case-only rename). lstat: two symlinks to one target are not the same; a missing one is "no". */
async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([fsp.lstat(a), fsp.lstat(b)]);
    return x.ino !== 0 && x.dev === y.dev && x.ino === y.ino;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * Never replaces: link() refuses an existing name atomically, then unlink. Without hard links, check then rename. A
 * case-only rename on a case-blind disk is a plain rename.
 */
export async function renameNoClobber(from: string, to: string): Promise<void> {
  // Case-only rename.
  const existing = await fsp.lstat(to).then(() => true, (e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return false; throw e; });
  if (existing) {
    if (from !== to && (await sameFile(from, to))) {
      await fsp.rename(from, to);
      // rename(2) between two hard links does nothing and succeeds; only a listing tells that from a case-blind disk,
      // where unlinking would delete the file.
      const left = await fsp.readdir(path.dirname(from));
      if (left.includes(path.basename(from))) await fsp.unlink(from);
      return;
    }
    throw new NameTaken();
  }
  // link(2) on a symlink is not portable.
  if ((await fsp.lstat(from)).isSymbolicLink()) { await renameLink(from, to); return; }
  try {
    await fsp.link(from, to);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new NameTaken();
    if (!NO_LINKS.has(code ?? '')) throw e;
    const taken = await fsp.lstat(to).then(() => true, () => false);
    if (taken) throw new NameTaken();
    await fsp.rename(from, to);
    return;
  }
  try {
    await fsp.unlink(from);
  } catch (e) {
    // Undo, or it looks like a copy.
    await fsp.unlink(to).catch(() => {});
    throw e;
  }
}

/** Moves the link, not its target, never over an existing name. */
async function renameLink(from: string, to: string): Promise<void> {
  const dest = await fsp.readlink(from);
  try {
    await fsp.symlink(dest, to, 'file');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new NameTaken();
    throw e;
  }
  try {
    await fsp.unlink(from);
  } catch (e) {
    await fsp.unlink(to).catch(() => {});
    throw e;
  }
}

export function copyName(name: string, n: number): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  return `${stem} (${n === 1 ? 'copy' : `copy ${n}`})${ext}`;
}

export const MAX_COPIES = 100;

/**
 * allow runs on each candidate before writing and returns the path, or throws. COPYFILE_EXCL never replaces, so try
 * the next number.
 */
export async function copyBeside(from: string, allow: (candidate: string) => Promise<string>): Promise<string> {
  const dir = path.dirname(from);
  const name = path.basename(from);
  for (let n = 1; n <= MAX_COPIES; n++) {
    const target = await allow(path.join(dir, copyName(name, n)));
    try {
      // A symlink source yields a regular file.
      await fsp.copyFile(from, target, fsc.COPYFILE_EXCL);
      // A copy of a read-only file must be writable; best effort.
      await fsp.chmod(target, (await fsp.stat(target)).mode | 0o200).catch(() => {});
      return target;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      // No half-written copy.
      await fsp.rm(target, { force: true }).catch(() => {});
      throw e;
    }
  }
  throw new NameTaken();
}
