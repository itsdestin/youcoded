// Streams a .tar.bz2 into a folder (~78 MB, never whole in
// memory). Links, devices and sparse files are refused.
import { promises as fsp } from 'fs';
import * as path from 'path';
import { bunzip2File } from './bunzip2';

const BLOCK = 512;
/** Meta entries are held in memory; bigger means damaged or hostile. */
const MAX_META_BYTES = 64 * 1024;
/** A compressed file can unpack far bigger than it weighs; never fill the disk. */
const MAX_UNPACKED_BYTES = 1024 ** 3;

/** Refuses names that would land outside `destDir`. */
export function safeJoin(destDir: string, entryName: string): string {
  const cleaned = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
  const target = path.resolve(destDir, cleaned);
  const root = path.resolve(destDir);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`Refusing to unpack "${entryName}": it points outside the folder being installed into.`);
  return target;
}

/** Path from a pax extended header (length counts bytes, itself included), or null. */
function paxPath(b: Buffer): string | null {
  let found: string | null = null;
  for (let at = 0; at < b.length;) {
    const sp = b.indexOf(0x20, at);
    const len = sp === -1 ? NaN : Number(b.subarray(at, sp).toString('latin1'));
    if (!Number.isInteger(len) || len <= sp - at + 1 || at + len > b.length) break; // benign: padding or a damaged record sets no name, and the short one is used
    const rec = b.subarray(sp + 1, at + len - 1).toString('utf8');
    if (rec.startsWith('path=')) found = rec.slice(5);
    at += len;
  }
  return found;
}

export async function unpackTarBz2(archive: string, destDir: string): Promise<{ files: number }> {
  let pending: Buffer = Buffer.alloc(0);
  let longName: string | null = null;
  let current: { fh: fsp.FileHandle; left: number; pad: number } | null = null;
  let skipPad = 0;
  let files = 0, ended = false, total = 0;
  const label = path.basename(archive);

  const text = (b: Buffer, from: number, len: number) => { const raw = b.subarray(from, from + len); const nul = raw.indexOf(0); return raw.subarray(0, nul === -1 ? raw.length : nul).toString('utf8'); };
  const octal = (b: Buffer, from: number, len: number) => {
    // Sizes over 8 GB are binary (high bit), which parseInt would read as 0.
    if (b[from] & 0x80) throw new Error(`${label} has an entry size this app does not unpack. The download was not installed.`);
    const t = text(b, from, len).trim();
    const n = t ? parseInt(t, 8) : 0;
    if (!Number.isFinite(n) || n < 0) throw new Error(`${label} has an entry with an unreadable size. The download was not installed.`);
    return n;
  };

  async function feed(chunk: Buffer): Promise<void> {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    for (;;) {
      if (ended) return;
      if (current) {
        if (current.left > 0) {
          if (pending.length === 0) return;
          const n = Math.min(current.left, pending.length);
          await current.fh.write(pending, 0, n);
          current.left -= n; pending = pending.subarray(n);
          if (current.left > 0) return;
        }
        await current.fh.close();
        skipPad = current.pad; current = null;
      }
      if (skipPad > 0) {
        const n = Math.min(skipPad, pending.length);
        pending = pending.subarray(n); skipPad -= n;
        if (skipPad > 0) return;
      }
      if (pending.length < BLOCK) return;
      const header = pending.subarray(0, BLOCK);
      if (header.every((x) => x === 0)) { ended = true; return; }
      const size = octal(header, 124, 12);
      const type = String.fromCharCode(header[156]) || '0';
      const prefix = text(header, 345, 155);
      const name = longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
      const pad = (BLOCK - (size % BLOCK)) % BLOCK;
      if (type === 'L' || type === 'x' || type === 'g') {
        if (size > MAX_META_BYTES) throw new Error(`${label} has a name or header entry larger than expected. The download was not installed.`);
        if (pending.length < BLOCK + size + pad) return;
        const meta = pending.subarray(BLOCK, BLOCK + size);
        if (type === 'L') longName = meta.toString('utf8').replace(/\0+$/, '');
        // Windows/Mac tar writes long names as 'x' records; skipping cuts them at 100.
        if (type === 'x') longName = paxPath(meta) ?? longName;
        pending = pending.subarray(BLOCK + size + pad);
        continue;
      }
      longName = null;
      pending = pending.subarray(BLOCK);
      if (type === '5') { await fsp.mkdir(safeJoin(destDir, name), { recursive: true }); continue; }
      if (type !== '0' && type !== '\0') throw new Error(`${label} contains "${name}", which is a kind of entry this app does not unpack (tar type "${type}"). The download was not installed.`);
      total += size;
      if (total > MAX_UNPACKED_BYTES) throw new Error(`${label} would unpack to more than this app allows. The download was not installed.`);
      const target = safeJoin(destDir, name);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      current = { fh: await fsp.open(target, 'w'), left: size, pad };
      files++;
    }
  }

  try {
    for await (const chunk of bunzip2File(archive)) await feed(chunk);
    if (current) throw new Error(`${label} is truncated: a file in it ends before its stated size.`);
  } finally { if (current) await (current as { fh: fsp.FileHandle }).fh.close().catch(() => {}); } // benign: closing a file handle on the way out
  if (files === 0) throw new Error(`${label} contained no files.`);
  return { files };
}
