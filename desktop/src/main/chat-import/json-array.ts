// Hands out the items of one very large JSON array, one at a time, without ever holding the whole file: a heavy
// user's conversations.json is hundreds of megabytes, more than a single string may be.
import { ImportError } from './zip-reader';

/** One chat. A larger one is counted as unreadable rather than buffered. */
export const MAX_ITEM_BYTES = 64 * 1024 * 1024;

const QUOTE = 0x22, BACKSLASH = 0x5c, OPEN_OBJECT = 0x7b, OPEN_ARRAY = 0x5b, CLOSE_OBJECT = 0x7d, CLOSE_ARRAY = 0x5d;

/** Yields each object in the top-level array, or `undefined` for one that does not parse or is too large.
 *  Scans bytes: every character that matters is ASCII, and no byte of a multi-byte UTF-8 character is. */
export async function* jsonArrayItems(source: AsyncIterable<Buffer>, maxItemBytes = MAX_ITEM_BYTES): AsyncGenerator<unknown> {
  let depth = 0;            // 0 before the array, 1 between items, 2+ inside an item
  let inString = false;
  let escaped = false;
  let closed = false;
  let parts: Buffer[] = [];
  let length = 0;
  let oversize = false;
  let first = true;
  for await (let chunk of source) {
    if (first) { first = false; if (chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) chunk = chunk.subarray(3); }
    let from = depth >= 2 ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === BACKSLASH) escaped = true;
        else if (c === QUOTE) inString = false;
        continue;
      }
      if (depth === 0) {
        if (c === OPEN_ARRAY && !closed) depth = 1;
        else if (c > 0x20) throw new ImportError('not-export');
      } else if (c === QUOTE) {
        if (depth === 1) throw new ImportError('not-export'); // a list of words is not a list of chats
        inString = true;
      } else if (c === OPEN_OBJECT || c === OPEN_ARRAY) {
        if (depth === 1) from = i;
        depth++;
      } else if (c === CLOSE_OBJECT || c === CLOSE_ARRAY) {
        depth--;
        if (depth === 0) { closed = true; continue; }
        if (depth === 1) {
          length += i + 1 - from;
          let item: unknown;
          if (!oversize && length <= maxItemBytes) {
            parts.push(chunk.subarray(from, i + 1));
            try { item = JSON.parse(Buffer.concat(parts, length).toString('utf8')); }
            catch { item = undefined; } // benign: counted as an unreadable chat
          }
          parts = []; length = 0; oversize = false; from = -1;
          yield item;
        }
      }
    }
    if (depth >= 2 && from >= 0) {
      length += chunk.length - from;
      if (length > maxItemBytes) { oversize = true; parts = []; }
      else if (!oversize) parts.push(Buffer.from(chunk.subarray(from)));
    }
  }
  if (depth !== 0) throw new ImportError('damaged');
  if (!closed) throw new ImportError('not-export');
}
