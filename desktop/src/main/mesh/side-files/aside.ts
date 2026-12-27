// The copies that were replaced, or lost to a newer one: kept where nothing reads them, a few per file and a bounded amount per chat.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const PER_FILE = 3;
const PER_CHAT_FILES = 200;
const PER_CHAT_BYTES = 256 * 1024 * 1024;

/** Copy `source` into the chat's aside folder. `source` is left as it is. */
export async function keepAside(source: string, dir: string, key: string, name: string, version: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const of = createHash('sha256').update(key).digest('hex').slice(0, 12);
  const keep = path.join(dir, `${of}.${version}.${name.slice(-100)}`);
  const part = `${keep}.${randomBytes(4).toString('hex')}.part`;
  // WHY copy then rename: a crash leaves either no copy or a whole one
  await fsp.copyFile(source, part); await fsp.rename(part, keep);
  const now = new Date(); await fsp.utimes(keep, now, now);
  await prune(dir, of, keep);
}

/** Drop the oldest copies past the limits (never the one just kept). */
async function prune(dir: string, of: string, just: string): Promise<void> {
  const all: Array<{ file: string; same: boolean; size: number; at: number }> = [];
  for (const n of await fsp.readdir(dir)) {
    const file = path.join(dir, n);
    const st = await fsp.lstat(file).catch(() => null /* benign: gone */);
    if (st?.isFile()) all.push({ file, same: n.startsWith(`${of}.`), size: st.size, at: file === just ? Number.POSITIVE_INFINITY : st.mtimeMs });
  }
  all.sort((a, b) => b.at - a.at);
  let files = 0; let bytes = 0; let same = 0;
  for (const c of all) {
    files++; bytes += c.size; if (c.same) same++;
    // DESTRUCTIVE-OK(bounded-aside): only our own set-aside copies, oldest first, never the newest
    if (c.file !== just && (files > PER_CHAT_FILES || bytes > PER_CHAT_BYTES || (c.same && same > PER_FILE))) await fsp.rm(c.file, { force: true });
  }
}
