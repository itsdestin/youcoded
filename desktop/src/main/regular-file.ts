import fs from 'node:fs';

/**
 * Null unless a regular file (a device or pipe never ends or never answers). ENOENT still throws. `path` must
 * already be resolved. Checked by name (opening some devices acts) and again on the handle.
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

/** Not `readFile` after a size check: a file can grow, and some report size 0. */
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
