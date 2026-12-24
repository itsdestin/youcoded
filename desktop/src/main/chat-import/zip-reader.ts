// The smallest zip reader that can stream one entry of a multi-gigabyte export. jszip reads the whole archive into
// memory, and ChatGPT exports carry every picture you ever sent. Nothing here writes a file under an entry's name.
import fs from 'fs';
import zlib from 'zlib';
import { Transform, type Readable, type TransformCallback } from 'stream';

export class ImportError extends Error {
  constructor(readonly code: 'not-export' | 'damaged' | 'too-big' | 'encrypted' | 'disk', message?: string) {
    super(message ?? code);
  }
}

const MAX_DIRECTORY_BYTES = 128 * 1024 * 1024;
/** Unzipped size of one conversations file. Text only, so this is far above any real history. */
export const MAX_ENTRY_BYTES = 4 * 1024 * 1024 * 1024;

export interface ZipEntry { name: string; method: number; encrypted: boolean; compressedSize: number; size: number; headerOffset: number }

async function readAt(file: fs.promises.FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await file.read(buf, 0, length, position);
  if (bytesRead !== length) throw new ImportError('damaged');
  return buf;
}

const u64 = (b: Buffer, at: number): number => {
  const n = Number(b.readBigUInt64LE(at));
  if (!Number.isSafeInteger(n)) throw new ImportError('damaged');
  return n;
};

/** Every entry in the zip's table of contents. Throws ImportError on anything that is not a readable zip. */
export async function listZip(zipPath: string): Promise<ZipEntry[]> {
  const file = await fs.promises.open(zipPath, 'r');
  try {
    const size = (await file.stat()).size;
    if (size < 22) throw new ImportError('not-export');
    const head = await readAt(file, 0, 4);
    const tailLength = Math.min(size, 65_557); // end record + the longest comment
    const tail = await readAt(file, size - tailLength, tailLength);
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { end = i; break; }
    }
    // Starts like a zip but has no end record: the download stopped early.
    if (end < 0) throw new ImportError(head.readUInt32LE(0) === 0x04034b50 ? 'damaged' : 'not-export');
    let count = tail.readUInt16LE(end + 10);
    let dirSize = tail.readUInt32LE(end + 12);
    let dirAt = tail.readUInt32LE(end + 16);
    if (count === 0xffff || dirSize === 0xffffffff || dirAt === 0xffffffff) {
      // ZIP64: a locator sits just before the end record and points at the big one.
      const locatorAt = size - tailLength + end - 20;
      if (locatorAt < 0) throw new ImportError('damaged');
      const locator = await readAt(file, locatorAt, 20);
      if (locator.readUInt32LE(0) !== 0x07064b50) throw new ImportError('damaged');
      const big = await readAt(file, u64(locator, 8), 56);
      if (big.readUInt32LE(0) !== 0x06064b50) throw new ImportError('damaged');
      count = u64(big, 32);
      dirSize = u64(big, 40);
      dirAt = u64(big, 48);
    }
    if (dirSize > MAX_DIRECTORY_BYTES) throw new ImportError('too-big');
    if (dirAt + dirSize > size) throw new ImportError('damaged');
    const dir = await readAt(file, dirAt, dirSize);
    const entries: ZipEntry[] = [];
    let at = 0;
    for (let n = 0; n < count; n++) {
      if (at + 46 > dir.length || dir.readUInt32LE(at) !== 0x02014b50) throw new ImportError('damaged');
      const flags = dir.readUInt16LE(at + 8);
      const nameLength = dir.readUInt16LE(at + 28);
      const extraLength = dir.readUInt16LE(at + 30);
      const commentLength = dir.readUInt16LE(at + 32);
      const entry: ZipEntry = {
        name: dir.toString('utf8', at + 46, at + 46 + nameLength),
        method: dir.readUInt16LE(at + 10),
        encrypted: (flags & 1) !== 0,
        compressedSize: dir.readUInt32LE(at + 20),
        size: dir.readUInt32LE(at + 24),
        headerOffset: dir.readUInt32LE(at + 42),
      };
      // ZIP64 extra field: holds, in this order, only the values that overflowed above.
      for (let x = at + 46 + nameLength; x + 4 <= at + 46 + nameLength + extraLength;) {
        const id = dir.readUInt16LE(x);
        const length = dir.readUInt16LE(x + 2);
        if (id === 1) {
          let v = x + 4;
          if (entry.size === 0xffffffff) { entry.size = u64(dir, v); v += 8; }
          if (entry.compressedSize === 0xffffffff) { entry.compressedSize = u64(dir, v); v += 8; }
          if (entry.headerOffset === 0xffffffff) entry.headerOffset = u64(dir, v);
        }
        x += 4 + length;
      }
      entries.push(entry);
      at += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
  } finally {
    await file.close();
  }
}

/** The conversations files of an export: `conversations.json`, or numbered parts in a large one, at the top or one
 *  folder down. Names that climb out of the archive are never accepted. */
export function conversationEntries(entries: ZipEntry[]): ZipEntry[] {
  return entries
    .filter((e) => /^(?:[^/\\]+\/)?conversations(?:-\d+)?\.json$/i.test(e.name))
    .filter((e) => !e.name.split(/[/\\]/).includes('..') && !e.name.includes(':'))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** Stops a zip that unpacks to more than it declared (a "zip bomb"). */
function limit(max: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, done: TransformCallback) {
      seen += chunk.length;
      done(seen > max ? new ImportError('damaged') : null, chunk);
    },
  });
}

/** The entry's unzipped bytes as a stream. */
export async function openEntry(zipPath: string, entry: ZipEntry, maxBytes = MAX_ENTRY_BYTES): Promise<Readable> {
  if (entry.encrypted) throw new ImportError('encrypted');
  if (entry.method !== 0 && entry.method !== 8) throw new ImportError('damaged');
  if (entry.size > maxBytes) throw new ImportError('too-big');
  const file = await fs.promises.open(zipPath, 'r');
  let start: number;
  try {
    const local = await readAt(file, entry.headerOffset, 30);
    if (local.readUInt32LE(0) !== 0x04034b50) throw new ImportError('damaged');
    start = entry.headerOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    if (start + entry.compressedSize > (await file.stat()).size) throw new ImportError('damaged');
  } finally {
    await file.close();
  }
  if (entry.compressedSize === 0) throw new ImportError('not-export');
  const raw = fs.createReadStream(zipPath, { start, end: start + entry.compressedSize - 1 });
  const guard = limit(entry.size);
  const stages = entry.method === 8 ? [raw, zlib.createInflateRaw(), guard] : [raw, guard];
  for (let i = 0; i < stages.length - 1; i++) {
    stages[i].on('error', (e: Error) => guard.destroy(e instanceof ImportError ? e : new ImportError('damaged', e.message)));
    stages[i].pipe(stages[i + 1] as Transform);
  }
  guard.on('close', () => { raw.destroy(); });
  return guard;
}
