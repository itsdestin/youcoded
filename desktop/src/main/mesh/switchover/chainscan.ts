// Reading a chat file's hash chain, and comparing two copies of one chat (Phase 7 groundwork: the inventory tool, the one-time import and the one-time restore all need it).
//
// WHAT IT DOES, in plain words. A chat is a file of lines. Its "chain" is the same running fingerprint the Mesh store keeps (store/chain.ts: each line is folded into the
// previous value), so a file's chain value after N lines is directly comparable with the store's own value after N lines. Two copies of a chat are then either the SAME,
// one is a PREFIX of the other (one is simply longer: nothing to decide), or they have DIVERGED (both changed: keep both, never merge). This is the "prefix rule" of
// design 7.3 and S11.
//
// Reading only: files are opened read-only and never followed through a link. Chat text is never returned, logged or kept: only counts and hashes leave this file.
import * as fsp from 'node:fs/promises';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { defaultChainSeeds, hex } from '../store/chain';

/** h[0] for a chat, exactly as the chat feed seeds it (chat-feed.ts `seedsFor`), so file values and store values line up. */
export const seedHash = (chatId: string): Buffer => defaultChainSeeds({ chatId, version: Buffer.alloc(0), segment: 0 }).raw;

export interface ScanResult {
  /** Whole lines (an unfinished last line is not counted: the chat feed does not copy it either). */
  lines: number;
  /** Chain value after `lines` lines, 64 hex. */
  hash: string;
  /** Bytes up to and including the last newline. */
  bytes: number;
  /** Bytes of an unfinished last line (0 when the file ends in a newline). */
  torn: number;
  /** The chain value after `stopAtLine` lines when the file has that many, else null. */
  atStop: string | null;
}

/**
 * Walk a chat file once, folding every whole line into the chain. `stopAtLine` makes it also remember the value after that many lines (and stop reading there when
 * `stopEarly`, which is how "is this shorter copy a prefix of that longer one" is answered without reading the whole longer file).
 * WHY streamed in 1 MiB pieces: chats reach hundreds of megabytes and the main process has one thread; nothing here holds a whole file.
 * Opened with O_NOFOLLOW like the adapter does: a planted link must never make the tool read some other file. Throws the OS error (the caller names it).
 */
export async function scanChain(file: string, chatId: string, o: { stopAtLine?: number; stopEarly?: boolean } = {}): Promise<ScanResult> {
  const C = fs.constants;
  const fh = await fsp.open(file, C.O_RDONLY | (C.O_NOFOLLOW ?? 0) | (C.O_NONBLOCK ?? 0));
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' });
    let prev = seedHash(chatId);
    let h = createHash('sha256').update(prev);
    let lines = 0; let bytes = 0; let torn = 0; let atStop: string | null = o.stopAtLine === 0 ? hex(prev) : null;
    if (o.stopAtLine === 0 && o.stopEarly) return { lines: 0, hash: hex(prev), bytes: 0, torn: 0, atStop };
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      // WHY a view of only the bytes just read: the buffer is reused and holds stale bytes past `bytesRead`; a newline found there would be a phantom line
      const chunk = buf.subarray(0, bytesRead);
      let start = 0; let nl: number;
      while ((nl = chunk.indexOf(0x0a, start)) !== -1) {
        h.update(chunk.subarray(start, nl + 1));
        prev = h.digest(); lines++; bytes += torn + (nl + 1 - start); torn = 0;
        h = createHash('sha256').update(prev);
        if (o.stopAtLine === lines) { atStop = hex(prev); if (o.stopEarly) return { lines, hash: hex(prev), bytes, torn: 0, atStop }; }
        start = nl + 1;
      }
      if (start < bytesRead) { h.update(chunk.subarray(start)); torn += bytesRead - start; }
    }
    return { lines, hash: hex(prev), bytes, torn, atStop };
  } finally { await fh.close(); }
}

/** What the comparison needs to know about one copy of a chat: its length, its chain value at the end, and (asked only when needed) its chain value after N lines. */
export interface ChainView { lines: number; hash: string; chainAt(n: number): Promise<string | null> }

export type Relation = 'same' | 'a-prefix-of-b' | 'b-prefix-of-a' | 'diverged';

/**
 * The prefix rule. WHY the longer copy is asked for its value at the SHORTER copy's length: if the shorter is really the start of the longer, the two values are equal;
 * anything else means both copies changed independently (kept as two versions by the callers, never merged).
 */
export async function relateCopies(a: ChainView, b: ChainView): Promise<Relation> {
  if (a.lines === b.lines) return a.hash === b.hash ? 'same' : 'diverged';
  const aShort = a.lines < b.lines;
  const [short, long] = aShort ? [a, b] : [b, a];
  const at = await long.chainAt(short.lines);
  if (at !== short.hash) return 'diverged';
  return aShort ? 'a-prefix-of-b' : 'b-prefix-of-a';
}

/** A chat file as a ChainView (one scan now; later questions about earlier lines scan again, stopping early). */
export async function fileView(file: string, chatId: string): Promise<ChainView> {
  const s = await scanChain(file, chatId);
  return { lines: s.lines, hash: s.hash, chainAt: async (n) => (n > s.lines ? null : n === s.lines ? s.hash : (await scanChain(file, chatId, { stopAtLine: n, stopEarly: true })).atStop) };
}
