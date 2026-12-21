import fs from 'node:fs';

/**
 * Open a file for reading, or null when the path is not a regular file. A missing file still throws ENOENT.
 * WHY it exists: a link in a reply can name any path. `/dev/zero` never ends (reading it filled the app's memory) and a named pipe nobody
 * writes to never answers, so neither may be opened, or read, as a file.
 * WHY checked twice: by name first, because only opening some devices already does something; then on the opened handle, because the name
 * may have been given to something else in between. O_NONBLOCK keeps that open from waiting on a pipe. (Both flags are absent on Windows.)
 * `path` must already be resolved: a link put in its place after the caller's checks is refused, not followed.
 */
export async function openRegularFile(path: string): Promise<{ fh: fs.promises.FileHandle; st: fs.Stats } | null> {
  if (!(await fs.promises.stat(path)).isFile()) return null;
  const { O_RDONLY, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = fs.constants;
  const fh = await fs.promises.open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (st.isFile()) return { fh, st };
  } catch (error) {
    await fh.close();
    throw error;
  }
  await fh.close();
  return null;
}

/**
 * The first `limit` bytes, and whether there was more. WHY not `readFile` after a size check: a file can grow after it was measured, and
 * some report size 0 whatever they hold.
 */
export async function readUpTo(fh: fs.promises.FileHandle, limit: number, expected = 0): Promise<{ bytes: Buffer; more: boolean }> {
  // One byte past the limit is what tells "exactly the limit" from "more".
  let buf = Buffer.allocUnsafe(Math.min(limit, Math.max(expected, 64 * 1024)) + 1);
  let off = 0;
  for (;;) {
    if (off === buf.length) {
      if (off > limit) break;
      const bigger = Buffer.allocUnsafe(Math.min(limit, off * 2) + 1);
      buf.copy(bigger, 0, 0, off);
      buf = bigger;
    }
    const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
    if (bytesRead === 0) break;
    off += bytesRead;
  }
  return { bytes: buf.subarray(0, Math.min(off, limit)), more: off > limit };
}
