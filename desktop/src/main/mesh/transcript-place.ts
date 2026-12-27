// Putting a chat's transcript where the app's own runtime reads it (design 5.4 "Becoming host"; used by "Continue here").
//
// WHAT THIS IS, in plain words. The mesh store holds a chat's lines; the app's runtime (Claude Code, or YouCoded's own native chats) resumes a chat from a FILE in its own
// folder (`<projects folder>/<project>/<id>.jsonl` for Claude Code, `<sessions folder>/<project>/<id>.jsonl` for YouCoded's own chats). A device that is about to carry a chat on needs that file. This file writes it.
// It is the same kind of write the rollback export does (a whole new file next to the destination, fsynced, moved into place), but it goes through the store's `Fs` door so a
// test can kill it at every single disk operation (tests/mesh/support/store/fault-fs.ts).
//
// WHY A KILL IS SAFE AT EVERY STEP. The new file is built under a temporary name the chat feed and the app both ignore (`<id>.jsonl.tmp-<pid>-<n>`: it does not end in
// `.jsonl`), fsynced, and then moved over the final name in ONE rename. So the app finds either no file, the old whole file, or the new whole file; never half a transcript.
// A kill leaves at most a stray temporary file, which the next run sweeps away before it starts (only temporaries of THIS chat file).
import * as nodePath from 'node:path';
import * as fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as fsNode from 'node:fs';
import { isRecordKey } from './control/settings';
import { mkdirDurable, type Fs } from './store/fsio';
import type { RuntimeKind } from './store/chain';
import { ccProjectSlug, nativeStoreSlug } from '../slug-encoding';
import { byKind, isMeshChatKind } from '../../shared/mesh-chat-kind';

export interface ChatRootLike { runtime: RuntimeKind; dir: string }

/** `claude-code:<id>` -> its runtime and the file's base name. Null for an id that is not shaped like a chat id or whose id could climb out of a folder. */
export function splitChatId(chat: string): { runtime: RuntimeKind; id: string } | null {
  const i = chat.indexOf(':'); if (i < 1) return null;
  const runtime = chat.slice(0, i); const id = chat.slice(i + 1);
  // WHY the pattern: the id becomes a file name inside the app's folder; it must never contain a separator, a dot-dot or an empty name
  if (!isMeshChatKind(runtime) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id.includes('..')) return null;
  return { runtime, id };
}

/** What the chat log takes from another device (the records log has the other keys). */
export const isChatLogKey = (key: string): boolean => !isRecordKey(key) && splitChatId(key) !== null;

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
  const folder = byKind(runtime, { 'claude-code': ccProjectSlug, native: nativeStoreSlug, antigravity: nativeStoreSlug })(cwd);
  return folder === '.' || folder === '..' ? null : folder;   // the recorded folder can come from another device
}

/** The working folders named inside a few of the transcripts in one transcript folder (the first lines hold them). Reads the first 64 KB of at most `files` of them. */
export async function transcriptCwds(dir: string, files = 3): Promise<string[]> {
  const out = new Set<string>();
  const names = (await fsp.readdir(dir).catch(() => [] as string[] /* benign: unreadable means no evidence */)).filter((n) => n.endsWith('.jsonl')).slice(0, files);
  for (const n of names) {
    const fh = await fsp.open(nodePath.join(dir, n), 'r').catch(() => null /* benign: unreadable means no evidence */); if (!fh) continue;
    try {
      const buf = Buffer.alloc(64 * 1024); const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      for (const line of buf.subarray(0, bytesRead).toString('utf8').split('\n')) {
        try { const j = JSON.parse(line) as { cwd?: unknown }; if (typeof j.cwd === 'string' && nodePath.isAbsolute(j.cwd)) { out.add(j.cwd); break; } } catch { /* benign: a cut or non-JSON line carries no folder */ }
      }
    } finally { await fh.close().catch(() => { /* benign: nothing more to do with a file that will not close */ }); }
  }
  return [...out];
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

/** Can this device write to the file (owner write bit)? A read-only chat file is never replaced. */
export async function isWritable(file: string): Promise<boolean> {
  try { await fsp.access(file, fsNode.constants.W_OK); return true; } catch { return false; /* benign: not writable (or gone): the caller treats it as "do not replace" */ }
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
