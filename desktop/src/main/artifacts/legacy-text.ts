// Text that is not UTF-8 (many Excel CSV exports). Decoded so it can be read; the caller marks it
// read-only, because saving would write UTF-8 over the original bytes for good.
import { isUtf8 } from 'buffer';
import { looksBinary } from '../../shared/artifacts/editable-path-policy';

// Windows-1252's 0x80-0x9F (curly quotes, €); latin1 reads them as control characters.
const CP1252_HIGH = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';

// Control bytes no text file carries (tab, line breaks, form feed, DOS end-of-file and escape are fine).
// Compressed and other binary data is full of them.
function hasControlBytes(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d && b !== 0x1a && b !== 0x1b) return true;
  }
  return false;
}

// Little- or big-endian byte-order mark; FF FE 00 00 is UTF-32, which is left as binary.
export function hasUtf16Bom(buf: Uint8Array): boolean {
  if (buf.length < 2) return false;
  if (buf[0] === 0xfe && buf[1] === 0xff) return true;
  return buf[0] === 0xff && buf[1] === 0xfe && !(buf[2] === 0 && buf[3] === 0);
}

/** A cut can split a UTF-8 character at the end; that alone must not read as another encoding. */
function withoutSplitCharacter(buf: Buffer): Buffer {
  let start = buf.length - 1;
  while (start > 0 && buf.length - start < 4 && (buf[start] & 0xc0) === 0x80) start--;
  const lead = buf[start];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return start + need > buf.length ? buf.subarray(0, start) : buf;
}

/**
 * The text of a UTF-16 (with byte-order mark) or Windows-1252 file, or null when the bytes are
 * UTF-8 or not text. `cut` means `buf` is only the start of the file: it then ends at a line break.
 */
export function legacyText(buf: Buffer, cut = false): string | null {
  let text: string;
  if (hasUtf16Bom(buf)) {
    const body = Buffer.from(buf.subarray(2, buf.length - (buf.length % 2)));
    if (buf[0] === 0xfe) body.swap16();
    text = body.toString('utf16le');
  } else {
    if (looksBinary(buf) || isUtf8(cut ? withoutSplitCharacter(buf) : buf) || hasControlBytes(buf)) return null;
    text = buf.toString('latin1').replace(/[\x80-\x9f]/g, (c) => CP1252_HIGH[c.charCodeAt(0) - 0x80]);
  }
  const lineEnd = cut ? text.lastIndexOf('\n') : -1;
  return lineEnd > text.length / 2 ? text.slice(0, lineEnd + 1) : text;
}
