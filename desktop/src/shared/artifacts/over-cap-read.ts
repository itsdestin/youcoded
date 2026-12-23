import { looksBinary, EDIT_MAX_BYTES } from './editable-path-policy';

/** How much of the window the newline rule must retain to be worth using. */
const NEWLINE_KEEP_RATIO = 0.5;

/**
 * Cuts a byte buffer to at most `maxBytes` of text for the partial view. Prefers the last newline (a half line looks like
 * corruption), unless it would throw away most of what was read; then cuts at the last complete UTF-8 character.
 * A non-UTF-8 file passes the binary sniff and decodes with replacement characters, as the under-cap read also does.
 */
export function textPrefix(buf: Uint8Array, maxBytes: number): string {
  const win = buf.subarray(0, Math.min(buf.length, maxBytes));
  if (win.length === 0) return '';
  const dec = new TextDecoder('utf-8');
  const nl = win.lastIndexOf(0x0a);
  if (nl >= 0 && nl + 1 >= win.length * NEWLINE_KEEP_RATIO) {
    return dec.decode(win.subarray(0, nl + 1));
  }
  // Walk back to the START of the last character, then keep it only if all of
  // its bytes are present. (0b10xxxxxx is a UTF-8 continuation byte.)
  let start = win.length - 1;
  while (start > 0 && (win[start] & 0xc0) === 0x80) start--;
  const lead = win[start];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  const end = start + need <= win.length ? win.length : start;
  return dec.decode(win.subarray(0, end));
}

/**
 * What `artifacts:get` answers above EDIT_MAX_BYTES. `head` is the first 8 KB; `window` is up to EDIT_MAX_BYTES of the file.
 * Both are needed first, because "is this text?" picks between two completely different responses.
 */
export function decideOverCapRead(head: Uint8Array, window: Uint8Array):
  { content: string | null; binary: boolean; truncated: boolean } {
  // Sniff the head first, so an over-cap image does not get the text editor's error.
  if (looksBinary(head)) return { content: null, binary: true, truncated: false };
  return { content: textPrefix(window, EDIT_MAX_BYTES), binary: false, truncated: true };
}
