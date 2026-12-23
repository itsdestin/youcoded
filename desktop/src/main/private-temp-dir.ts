// private-temp-dir.ts — make a folder in the shared temp area that only THIS user can use.
//
// The folder is owner-only (0700); an existing one must be a real folder owned by this user, else it is
// refused. Skipped on Windows, whose temp folder is already per-user.
import fs from 'fs';

export async function ensurePrivateTempDir(dir: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return;
  const st = await fs.promises.lstat(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) {
    throw new Error(`Temporary folder ${dir} is not private to this user`);
  }
  if ((st.mode & 0o077) !== 0) await fs.promises.chmod(dir, 0o700);
}

/** A private folder at `dir`, or — when `dir` is taken by someone else — a fresh one with an
 *  unpredictable name next to it (mkdtemp). Returns the folder to use. */
export async function privateTempDirOrFresh(dir: string): Promise<string> {
  try {
    await ensurePrivateTempDir(dir);
    return dir;
  } catch {
    return fs.promises.mkdtemp(`${dir}-`);
  }
}
