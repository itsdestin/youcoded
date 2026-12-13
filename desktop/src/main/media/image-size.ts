// Width/height/mime from the first bytes of a returned picture (PNG, JPEG, WebP).
// WHY: the chat reserves the picture's height before it loads (performance rule 12), so every
// result must carry real dimensions; reading the header avoids decoding the image and never blocks.
export interface ImageInfo { mime: string; width: number; height: number }

const MAX_EDGE = 16384;
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

export function readImageInfo(b: Uint8Array): ImageInfo | null {
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const ok = (mime: string, width: number, height: number): ImageInfo | null =>
    // WHY the 16384 cap: a lying header must not reserve an absurd box in the chat.
    width > 0 && height > 0 && width <= MAX_EDGE && height <= MAX_EDGE ? { mime, width, height } : null;

  // PNG: 8-byte signature, then IHDR with big-endian width/height at 16 and 20.
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    // IHDR must be the first chunk (PNG spec); anything else is not a picture we trust.
    if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
    return ok('image/png', buf.readUInt32BE(16), buf.readUInt32BE(20));
  }
  // JPEG: walk the segments until a start-of-frame marker.
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 4 <= buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (SOF.has(m)) {
        if (i + 9 > buf.length) return null;
        return ok('image/jpeg', buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5));
      }
      if (len < 2) return null;
      i += 2 + len;
    }
    return null;
  }
  // WebP: RIFF....WEBP then one of three chunk layouts.
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const kind = buf.toString('ascii', 12, 16);
    if (kind === 'VP8X') return ok('image/webp', 1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3));
    if (kind === 'VP8L' && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return ok('image/webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (kind === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return ok('image/webp', buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff);
    }
  }
  return null;
}
