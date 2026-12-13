// Putting a chat's transcript where the app's own runtime reads it (design 5.4 "Becoming host"; used by "Continue here" and by "Continue in a new chat").
//
// WHAT THIS IS, in plain words. The mesh store holds a chat's lines; the app's runtime (Claude Code, or YouCoded's own native chats) resumes a chat from a FILE in its own
// folder (`<projects folder>/<project>/<id>.jsonl` for Claude Code, `<sessions folder>/<project>/<id>.jsonl` for YouCoded's own chats). A device that is about to carry a chat on needs that file. This file writes it.
// It is the same kind of write the rollback export does (a whole new file next to the destination, fsynced, moved into place), but it goes through the store's `Fs` door so a
// test can kill it at every single disk operation (store/fault-fs.ts).
//
// WHY A KILL IS SAFE AT EVERY STEP. The new file is built under a temporary name the chat feed and the app both ignore (`<id>.jsonl.tmp-<pid>-<n>`: it does not end in
// `.jsonl`), fsynced, and then moved over the final name in ONE rename. So the app finds either no file, the old whole file, or the new whole file; never half a transcript.
// A kill leaves at most a stray temporary file, which the next run sweeps away before it starts (only temporaries of THIS chat file).
import * as nodePath from 'node:path';
import * as fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as fsNode from 'node:fs';
import { mkdirDurable, type Fs } from './store/fsio';
import type { RuntimeKind } from './store/chain';
import { ccProjectSlug, nativeStoreSlug } from '../slug-encoding';

export interface ChatRootLike { runtime: RuntimeKind; dir: string }

/** `claude-code:<id>` -> its runtime and the file's base name. Null for an id that is not shaped like a chat id or whose id could climb out of a folder. */
export function splitChatId(chat: string): { runtime: RuntimeKind; id: string } | null {
  const i = chat.indexOf(':'); if (i < 1) return null;
  const runtime = chat.slice(0, i); const id = chat.slice(i + 1);
  // WHY the pattern: the id becomes a file name inside the app's folder; it must never contain a separator, a dot-dot or an empty name
  if ((runtime !== 'claude-code' && runtime !== 'native') || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id.includes('..')) return null;
  return { runtime, id };
}

/** The chat's transcript file on THIS device, if the app has one: `<root>/<project folder>/<id>.jsonl` (the same shape the chat feed scans). First match wins. */
export async function findChatFile(fs: Fs, roots: ChatRootLike[], chat: string): Promise<string | null> {
  const p = splitChatId(chat); if (!p) return null;
  for (const r of roots) {
    if (r.runtime !== p.runtime) continue;
    for (const sub of await fs.readdir(r.dir)) {
      const f = nodePath.join(r.dir, sub, `${p.id}.jsonl`);
      if (await fs.exists(f)) return f;
    }
  }
  return null;
}

/** The folder name the app's runtime uses for a project folder (Claude Code's rule, or YouCoded's own for native chats). Null when the chat's project is not known. */
export function defaultProjectFolder(runtime: RuntimeKind, cwd: string | null): string | null {
  if (!cwd) return null;
  return runtime === 'claude-code' ? ccProjectSlug(cwd) : nativeStoreSlug(cwd);
}

/** Remove the leftovers of an earlier, interrupted placement of this file (only `<file>.tmp-<pid>-<n>` beside it). */
async function sweepOwnTemps(fs: Fs, dest: string): Promise<void> {
  const dir = nodePath.dirname(dest); const base = nodePath.basename(dest);
  for (const name of await fs.readdir(dir)) {
    // DESTRUCTIVE-OK(scratch): a temporary of an interrupted placement of THIS file; the real file is untouched
    if (name.startsWith(`${base}.tmp-`) && /\.tmp-\d+-\d+$/.test(name)) await fs.unlink(nodePath.join(dir, name));
  }
}

let seq = 0;
/**
 * Write `dest` whole and durably. `feed` hands over the file's bytes in order through `write`. When `dest` already exists it is REPLACED by the rename (the caller has proved the old file is
 * a prefix of the new one: nothing in it is lost). Throws on any failure; the old file (or none) is still there then.
 */
/** Thrown by a placement whose last check before the rename said the old file is no longer what was proved a prefix (it grew, or the app opened it). Nothing was replaced. */
export class PlacementRefused extends Error { constructor(readonly why: string) { super(`placement refused: ${why}`); this.name = 'PlacementRefused'; } }

export async function placeTranscript(fs: Fs, dest: string, feed: (write: (bytes: Buffer) => Promise<void>) => Promise<void>, guard?: () => Promise<string | null>): Promise<void> {
  const dir = nodePath.dirname(dest);
  await mkdirDurable(fs, dir);
  await sweepOwnTemps(fs, dest);
  const tmp = `${dest}.tmp-${process.pid}-${seq++}`;
  const f = await fs.open(tmp, { create: true });
  try {
    let pos = 0;
    await feed(async (bytes) => { await f.write(bytes, pos); pos += bytes.length; });
    await f.sync();
  } finally { await f.close(); }
  // WHY a last look immediately before the swap (strict: this is the one place the mesh writes into the app's own chat folders): the old file may have grown, or a session may have opened it, since it
  // was checked (the copy took time). `guard` answers null when replacing is still safe, else the reason; the temporary file is removed and the old file is untouched.
  if (guard) {
    const why = await guard();
    if (why) {
      // DESTRUCTIVE-OK(scratch): our own temporary file of this placement
      await fs.unlink(tmp);
      throw new PlacementRefused(why);
    }
  }
  // WHY a tiny window remains and is accepted: between the guard's last look and this rename the old file could still grow by one write. The file system offers no "replace only if unchanged", and the
  // app's runtime is not open on it (the in-use check above), so the only writer that could land here is a program that appends to a closed chat file in those microseconds. Everything before this point is checked twice.
  // DESTRUCTIVE-OK(prefix-replace): the rename swaps in a file that begins with every byte of the old one (checked by the caller), so a kill leaves the old whole file or the new whole file
  await fs.rename(tmp, dest);
  await fs.fsyncDir(dir);
}

/** The whole lines of an ordinary file as a stream of buffers (read-only, never follows a link): what "Continue in a new chat" copies when the app's own file holds more than the store. */
export async function readFileLines(file: string, throughBytes: number, write: (bytes: Buffer) => Promise<void>): Promise<void> {
  const C = fsNode.constants;
  const fh = await fsp.open(file, C.O_RDONLY | (C.O_NOFOLLOW ?? 0));
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let pos = 0;
    while (pos < throughBytes) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, throughBytes - pos), pos);
      if (bytesRead === 0) break;
      await write(Buffer.from(buf.subarray(0, bytesRead)));
      pos += bytesRead;
    }
  } finally { await fh.close(); }
}

/** Can this device write to the file (owner write bit)? A read-only chat file is never replaced. */
export async function isWritable(file: string): Promise<boolean> {
  try { await fsp.access(file, fsNode.constants.W_OK); return true; } catch { return false; /* benign: not writable (or gone): the caller treats it as "do not replace" */ }
}

/** A line that cannot be copied under a new session id exactly. Named, so a caller can return it as a refusal that changes nothing. */
export class RewriteRefused extends Error { constructor(readonly why: string) { super(`session id rewrite refused: ${why}`); this.name = 'RewriteRefused'; } }

const WS = new Set([0x20, 0x09, 0x0a, 0x0d]);
/** The end (exclusive) of the JSON string starting at `i` (a quote), over BYTES (so invalid UTF-8 inside a string is simply skipped), or -1. */
function stringEnd(b: Buffer, i: number): number {
  for (let k = i + 1; k < b.length; k++) { if (b[k] === 0x5c) { k++; continue; } if (b[k] === 0x22) return k + 1; }
  return -1;
}
/** The end (exclusive) of the JSON value starting at `i`, or -1. Objects and arrays are skipped by depth, strings by their quotes; numbers and words by their characters. */
function valueEnd(b: Buffer, i: number): number {
  const c = b[i];
  if (c === 0x22) return stringEnd(b, i);
  if (c === 0x7b || c === 0x5b) {
    let depth = 0;
    for (let k = i; k < b.length; k++) {
      const d = b[k];
      if (d === 0x22) { const e = stringEnd(b, k); if (e < 0) return -1; k = e - 1; continue; }
      if (d === 0x7b || d === 0x5b) depth++;
      else if (d === 0x7d || d === 0x5d) { depth--; if (depth === 0) return k + 1; }
    }
    return -1;
  }
  let k = i; while (k < b.length && !WS.has(b[k]) && b[k] !== 0x2c && b[k] !== 0x7d) k++;
  return k > i ? k : -1;
}

/**
 * The chat's own id inside a copied line, rewritten over BYTES. WHAT IT TOUCHES: only the value of the line's TOP-LEVEL `sessionId` key, and only when that value is the old id; the scan walks the line's own
 * structure (whitespace around the key and the colon is fine), so a nested `sessionId`, text that merely mentions the id, key order, number formatting, escapes and bytes that are not valid UTF-8 elsewhere in the
 * line are all kept exactly (the replaced byte range is the only change, and the result is checked to be exactly the old line with that range swapped).
 * WHY at all: Claude Code's own fork-on-resume rewrites `sessionId` on every earlier line (design 5.3, Phase 0 T3 F3); nothing else in the app copies a chat under a new id, so there is no helper to reuse. cwd, uuids and
 * bookkeeping lines are NOT touched (the fork rewrites those too; this copy does not need them to resume it).
 * A line without the old id's bytes is returned as it is. A line that holds them but whose top level cannot be read (not an object, not valid JSON structure), or whose top-level `sessionId` is the old id written some
 * other way (escapes), is REFUSED by name: never half copied.
 */
export function rewriteSessionId(line: Buffer, oldId: string, newId: string): Buffer {
  const needle = Buffer.from(oldId, 'utf8');
  // (a line with neither the id's bytes nor any escape cannot hold the id in any spelling: copied as it is)
  if (line.indexOf(needle) === -1 && line.indexOf(0x5c) === -1) return line;
  let i = 0; while (i < line.length && WS.has(line[i])) i++;
  if (line[i] !== 0x7b) return line;                                      // not an object: no top-level key to rewrite (the id is only inside some text)
  i++;
  const edits: Array<[number, number]> = []; let idKeys = 0;
  const bad = (why: string): never => { throw new RewriteRefused(why); };
  for (;;) {
    while (i < line.length && WS.has(line[i])) i++;
    if (line[i] === 0x7d) break;
    if (line[i] !== 0x22) bad('a line\'s top level is not readable');
    const ke = stringEnd(line, i); if (ke < 0) bad('a line\'s key is not closed');
    const keyRaw = line.subarray(i, ke); i = ke;
    while (i < line.length && WS.has(line[i])) i++;
    if (line[i] !== 0x3a) bad('a line has a key without a value'); i++;
    while (i < line.length && WS.has(line[i])) i++;
    const ve = valueEnd(line, i); if (ve < 0) bad('a line\'s value is not readable');
    // WHY the key is compared as written: the id key is spelled `sessionId` by every writer of these files; a differently escaped spelling is not guessed at
    if (keyRaw.equals(Buffer.from('"sessionId"'))) {
      idKeys++;
      const valRaw = line.subarray(i, ve);
      if (valRaw.equals(Buffer.from(`"${oldId}"`))) edits.push([i, ve]);
      else if (valRaw[0] === 0x22) { let dec: unknown; try { dec = JSON.parse(valRaw.toString('utf8')); } catch { dec = null; /* benign: not a readable string: left as it is, it is not this chat's id as far as can be told */ } if (dec === oldId) bad('a line\'s session id is the old id written another way'); }
    }
    i = ve;
    while (i < line.length && WS.has(line[i])) i++;
    if (line[i] === 0x2c) { i++; continue; }
    if (line[i] === 0x7d) break;
    bad('a line\'s top level is not readable');
  }
  // WHY refused: a line that names its session id twice at the top level means different things to different readers (most take the last); which one to change cannot be known, and a half change would be a quiet wrong answer
  if (idKeys > 1 && edits.length > 0) bad('a line has its session id twice');
  if (edits.length === 0) return line;
  const parts: Buffer[] = []; let at = 0; const repl = Buffer.from(`"${newId}"`);
  for (const [a, b] of edits) { parts.push(line.subarray(at, a), repl); at = b; }
  parts.push(line.subarray(at));
  const out = Buffer.concat(parts);
  // proof of exactness: swapping the replaced ranges back gives the old line byte for byte
  const back: Buffer[] = []; let cur = 0; let delta = 0; const oldQ = Buffer.from(`"${oldId}"`);
  for (const [x, y] of edits) { const nx = x + delta; back.push(out.subarray(cur, nx), oldQ); cur = nx + repl.length; delta += repl.length - (y - x); }
  back.push(out.subarray(cur));
  if (!Buffer.concat(back).equals(line)) bad('the rewritten line could not be proved exact');
  return out;
}

/** A `write` that passes whole lines through `rewriteSessionId` (holding back a partial last line until the rest arrives). Call `.end()` after the last write. */
export function rewritingWriter(write: (bytes: Buffer) => Promise<void>, oldId: string, newId: string): { write: (b: Buffer) => Promise<void>; end: () => Promise<void> } {
  let carry = Buffer.alloc(0);
  return {
    async write(bytes) {
      let buf = Buffer.concat([carry, bytes]); const out: Buffer[] = []; let nl: number;
      while ((nl = buf.indexOf(0x0a)) !== -1) { out.push(rewriteSessionId(buf.subarray(0, nl), oldId, newId), Buffer.from('\n')); buf = buf.subarray(nl + 1); }
      carry = Buffer.from(buf);
      if (out.length) await write(Buffer.concat(out));
    },
    async end() { if (carry.length) { const rest = carry; carry = Buffer.alloc(0); await write(rewriteSessionId(rest, oldId, newId)); } },
  };
}

/**
 * Is `b` a resume of `a`? Real Claude Code resumes (runs 10-12 transcripts) copy the resumed file's lines UNCHANGED (old session id and uuids kept) and then add their own; but the copy can stop short of the start file's
 * trailing lines (the unfinished tail after the resume point: attachment, stop-hook and duration lines, bookkeeping), so the two agree on most of `a` and then differ. So: the leading lines of `a` must be byte-identical in `b`,
 * and those identical lines must be at least half of `a`'s lines (measured: 42 of 53, 41 of 45, 79 of 87). Another conversation differs from its first line. Streams both files, so a first line of any length still compares.
 */
export async function descendsFrom(a: string, b: string): Promise<boolean> {
  // WHY streamed and compared by fingerprint (review): the old version read only the first MiB of each file, so a first line longer than that (a pasted document as the opening prompt) made every file look unrelated and the
  // chat was silently left unbound. Now each whole line is fingerprinted as it streams past, however long, and memory stays flat. A line without its newline yet is not whole and is not counted.
  const lines = async function* (f: string): AsyncGenerator<string> {
    let h = createHash('sha1'); let size = 0;
    try {
      for await (const chunk of fsNode.createReadStream(f)) {
        const buf = chunk as Buffer; let from = 0;
        for (let i = buf.indexOf(10, from); i >= 0; i = buf.indexOf(10, from)) { h.update(buf.subarray(from, i)); size += i - from; yield size === 0 ? '' : h.digest('hex'); h = createHash('sha1'); size = 0; from = i + 1; }
        if (from < buf.length) { h.update(buf.subarray(from)); size += buf.length - from; }
      }
    } catch { return; /* benign: a file that cannot be read is not a parent of anything; nothing is bound */ }
  };
  const ia = lines(a); const ib = lines(b);
  let total = 0; let same = 0; let diverged = false; let first = true;
  for await (const x of ia) {
    if (first) { if (x === '') return false; first = false; }
    total++;
    if (!diverged) { const y = await ib.next(); if (!y.done && y.value === x) same++; else diverged = true; }
    // WHY stop early (review): once the files part, the matching lines are fixed and the total only grows, so as soon as more than twice as many lines have passed as matched, half can never be reached; the rest of a big file is not read
    else if (total > 2 * same) { await ib.return(undefined); await ia.return(undefined); return false; }
  }
  await ib.return(undefined);
  return total > 0 && same >= Math.ceil(total / 2);
}
