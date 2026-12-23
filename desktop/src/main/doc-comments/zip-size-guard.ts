// Zip-bomb guard for the Word and Excel comment code. JSZip.loadAsync reads only headers, so each
// entry's declared size (internal `_data.uncompressedSize`, not in JSZip's types) can be checked before
// anything is inflated.
import type JSZip from 'jszip';

/** Ceiling for one entry's size: far above any real comments or worksheet part. Not benchmarked. */
const MAX_DECLARED_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;

export type ZipSizeGuardResult = { ok: true } | { ok: false; error: 'archive-too-large' };

interface JSZipObjectWithInternalSize {
  _data?: { uncompressedSize?: number };
}

function declaredUncompressedSize(file: JSZip.JSZipObject): number {
  const data = (file as unknown as JSZipObjectWithInternalSize)._data;
  return typeof data?.uncompressedSize === 'number' ? data.uncompressedSize : 0;
}

/** Refuses a named entry declaring more than the ceiling. A missing part is normal. */
export function checkNamedEntriesWithinCeiling(zip: JSZip, names: string[]): ZipSizeGuardResult {
  for (const name of names) {
    const file = zip.file(name);
    if (!file) continue;
    if (declaredUncompressedSize(file) > MAX_DECLARED_UNCOMPRESSED_BYTES) {
      return { ok: false, error: 'archive-too-large' };
    }
  }
  return { ok: true };
}


// Declared sizes come from the archive and can lie, so decompressBounded counts the real bytes as they
// stream and aborts at the ceiling.

// `decompress-failed` (a broken stream) is kept apart from `archive-too-large`: never report a corrupt
// file as too big.
export type DecompressionGuardResult = { ok: true; text: string } | { ok: false; error: 'archive-too-large' | 'decompress-failed' };

/** Inflates an entry to a string, stopping once it passes `ceilingBytes` (only tests lower it).
 *  Never `.async('string')`, which buffers everything first. */
export function decompressBounded(
  file: JSZip.JSZipObject,
  ceilingBytes = MAX_DECLARED_UNCOMPRESSED_BYTES
): Promise<DecompressionGuardResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const stream = file.nodeStream('nodebuffer');
    const finish = (result: DecompressionGuardResult) => {
      if (settled) return;
      settled = true;
      // destroy() stops the inflate itself, not just our listening.
      (stream as unknown as { destroy?: () => void }).destroy?.();
      resolve(result);
    };
    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > ceilingBytes) {
        finish({ ok: false, error: 'archive-too-large' });
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') }));
    // A truncated or corrupted entry, not an overflow.
    stream.on('error', () => finish({ ok: false, error: 'decompress-failed' }));
  });
}
