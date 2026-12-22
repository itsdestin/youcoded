// Unpack a .tar.bz2 into a folder, a piece at a time (card 267, read-aloud tiers). The bzip2 half is bunzip2.ts; the tar half is the same
// plain-file-and-folder subset voice-assets.ts's unpackTarGz reads, but streamed: the built-in voice unpacks to ~150 MB, which must never sit in
// memory whole in the app's main process (performance rule 1), so each file is written out as its bytes arrive.
// Everything the format allows and the voice archive does not contain (links, devices, sparse files) is REFUSED, so a changed archive fails loudly.
import { promises as fsp } from 'fs';
import * as path from 'path';
import { bunzip2File } from './bunzip2';

const BLOCK = 512;
/** WHY a cap: a long-name or extended-header entry is held whole in memory; real ones are a few hundred bytes, so anything larger is a damaged or hostile file. */
const MAX_META_BYTES = 64 * 1024;
/** WHY a ceiling on the total: a pinned archive is checked by hash, but a gzip file can still unpack to far more than it weighs; the biggest real one (the basic voice, KittenTTS) unpacks to ~78 MB, so 1 GiB is a damaged or hostile file and the disk is never filled by it. */
const MAX_UNPACKED_BYTES = 1024 ** 3;

/** Join an archive name onto a folder, refusing any name that would land outside it (a downloaded file never chooses where it writes). */
export function safeJoin(destDir: string, entryName: string): string {
  const cleaned = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
  const target = path.resolve(destDir, cleaned);
  const root = path.resolve(destDir);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`Refusing to unpack "${entryName}": it points outside the folder being installed into.`);
  return target;
}

/** The file name in a tar extended header (records are "<length> <key>=<value>\n", length in bytes and counting itself), or null when it sets none. */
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
    // WHY explicit: tar stores a size above 8 GB as a binary number (high bit set), which parseInt would turn into NaN and silently treat as 0.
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
        // Metadata entries are small; wait until all of it is here.
        if (size > MAX_META_BYTES) throw new Error(`${label} has a name or header entry larger than expected. The download was not installed.`);
        if (pending.length < BLOCK + size + pad) return;
        const meta = pending.subarray(BLOCK, BLOCK + size);
        if (type === 'L') longName = meta.toString('utf8').replace(/\0+$/, '');
        // WHY: tar made on Windows or a Mac writes a long name as a 'x' record, not 'L'; skipping it silently cut the file's name at 100 letters.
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
