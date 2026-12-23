// Test helper for the decompression-bomb guard (zip-size-guard.ts). Builds a real tiny zip and patches one
// entry's CENTRAL DIRECTORY uncompressed size to a huge value: JSZip reads that field from the central
// directory only, so nothing close to the declared size is ever allocated.
import JSZip from 'jszip';
import { Readable } from 'stream';

const CENTRAL_DIR_SIGNATURE = 0x02014b50; // 'PK\x01\x02', little-endian

/** A zip of `files` whose `targetEntryName` declares `fakeUncompressedSize` in the central directory. */
export async function buildDeclaredOversizeZip(
  files: Record<string, string>,
  targetEntryName: string,
  fakeUncompressedSize: number,
): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return patchCentralDirectoryUncompressedSize(buf, targetEntryName, fakeUncompressedSize);
}

function patchCentralDirectoryUncompressedSize(buf: Buffer, targetEntryName: string, fakeSize: number): Buffer {
  const patched = Buffer.from(buf);
  const targetNameUtf8 = Buffer.from(targetEntryName, 'utf8');
  let offset = 0;
  let found = false;

  while (offset <= patched.length - 46) {
    if (patched.readUInt32LE(offset) !== CENTRAL_DIR_SIGNATURE) {
      offset++;
      continue;
    }
    // Central directory file header layout (APPNOTE.TXT §4.3.12):
    // 0 sig(4) 4 versionMadeBy(2) 6 versionNeeded(2) 8 bitFlag(2)
    // 10 compressionMethod(2) 12 modTime(2) 14 modDate(2) 16 crc32(4)
    // 20 compressedSize(4) 24 uncompressedSize(4) 28 fileNameLength(2)
    // 30 extraFieldLength(2) 32 fileCommentLength(2) ... 46 fileName
    const fileNameLength = patched.readUInt16LE(offset + 28);
    const extraFieldLength = patched.readUInt16LE(offset + 30);
    const fileCommentLength = patched.readUInt16LE(offset + 32);
    const nameStart = offset + 46;
    const name = patched.subarray(nameStart, nameStart + fileNameLength);
    if (name.equals(targetNameUtf8)) {
      patched.writeUInt32LE(fakeSize >>> 0, offset + 24);
      found = true;
    }
    offset = nameStart + fileNameLength + extraFieldLength + fileCommentLength;
  }

  if (!found) {
    throw new Error(`buildDeclaredOversizeZip: no central directory entry found for "${targetEntryName}"`);
  }
  return patched;
}

/** A Readable of `totalBytes` zeros in small chunks, so the content is never held whole. */
function zerosStream(totalBytes: number): Readable {
  const CHUNK = 64 * 1024;
  let sent = 0;
  return new Readable({
    read() {
      if (sent >= totalBytes) {
        this.push(null);
        return;
      }
      const n = Math.min(CHUNK, totalBytes - sent);
      this.push(Buffer.alloc(n));
      sent += n;
    },
  });
}

/**
 * A REAL zip bomb (`bombEntryName` inflates to `realUncompressedBytes` zeros) with its DECLARED size patched
 * DOWN, so the declared-size check passes it and only `decompressBounded`'s byte counting can catch it.
 */
const LOCAL_FILE_SIGNATURE = 0x04034b50; // 'PK\x03\x04', little-endian

/**
 * A valid zip with `targetEntryName`'s compressed bytes scrambled (central directory left honest): a corrupt
 * DEFLATE stream, which must report as an invalid archive, never `'archive-too-large'`.
 */
export async function buildCorruptedEntryZip(
  files: Record<string, string>,
  targetEntryName: string,
): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return corruptLocalFileData(buf, targetEntryName);
}

/** The same corruption applied to an existing archive's bytes, to damage one part of a REAL fixture. */
export function corruptLocalFileData(buf: Buffer, targetEntryName: string): Buffer {
  const patched = Buffer.from(buf);
  const targetNameUtf8 = Buffer.from(targetEntryName, 'utf8');
  let offset = 0;

  while (offset <= patched.length - 30) {
    if (patched.readUInt32LE(offset) !== LOCAL_FILE_SIGNATURE) {
      offset++;
      continue;
    }
    const compressedSize = patched.readUInt32LE(offset + 18);
    const fileNameLength = patched.readUInt16LE(offset + 26);
    const extraFieldLength = patched.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = patched.subarray(nameStart, nameStart + fileNameLength);
    const dataStart = nameStart + fileNameLength + extraFieldLength;
    if (name.equals(targetNameUtf8)) {
      // Flip every byte of the entry's own compressed data — garbage DEFLATE
      // input reliably fails zlib's inflate with a stream error, never a
      // silent wrong-but-parseable result.
      for (let i = 0; i < compressedSize; i++) {
        patched[dataStart + i] = patched[dataStart + i] ^ 0xff;
      }
      return patched;
    }
    offset = dataStart + compressedSize;
  }
  throw new Error(`buildCorruptedEntryZip: no local file entry found for "${targetEntryName}"`);
}

export async function buildRealZipBomb(
  otherFiles: Record<string, string>,
  bombEntryName: string,
  realUncompressedBytes: number,
): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(otherFiles)) zip.file(name, content);
  zip.file(bombEntryName, zerosStream(realUncompressedBytes), { compression: 'DEFLATE' });
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return patchCentralDirectoryUncompressedSize(buf, bombEntryName, 16);
}
