// Putting a chat's transcript where the app's own runtime reads it (design 5.4 "Becoming host"; used by "Continue here" and by "Continue in a new chat").
//
// WHAT THIS IS, in plain words. The mesh store holds a chat's lines; the app's runtime (Claude Code, or YouCoded's own native chats) resumes a chat from a FILE in its own
// folder (`~/.claude/projects/<project>/<id>.jsonl`, `~/.youcoded/sessions/<project>/<id>.jsonl`). A device that is about to carry a chat on needs that file. This file writes it.
// It is the same kind of write the rollback export does (a whole new file next to the destination, fsynced, moved into place), but it goes through the store's `Fs` door so a
// test can kill it at every single disk operation (store/fault-fs.ts).
//
// WHY A KILL IS SAFE AT EVERY STEP. The new file is built under a temporary name the chat feed and the app both ignore (`<id>.jsonl.tmp-<pid>-<n>`: it does not end in
// `.jsonl`), fsynced, and then moved over the final name in ONE rename. So the app finds either no file, the old whole file, or the new whole file; never half a transcript.
// A kill leaves at most a stray temporary file, which the next run sweeps away before it starts (only temporaries of THIS chat file).
import * as nodePath from 'node:path';
import * as fsp from 'node:fs/promises';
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

/**
 * The chat's own id inside a copied line. A COPY OF A CHAT UNDER A NEW ID ("Continue in a new chat") must carry the new id, because that is what Claude Code itself does when it copies a chat under a new id
 * (its fork-on-resume rewrites `sessionId` on EVERY earlier line: design 5.3, Phase 0 T3 F3, 0 of 77 lines byte-identical). Nothing else in the app copies a chat under a new id (the mirror, the hand-off and the
 * rollback export all keep the id and the file name), so there is no existing helper to reuse; this does the one thing the fork does that matters for resuming: the top-level `sessionId`. Everything else in
 * the line is kept byte for byte (cwd, uuids and bookkeeping lines are NOT touched: Claude Code's fork also rewrites those, which this copy does not need to resume it and which would change more than the id).
 * A line whose top-level `sessionId` is the old id gets the new one; a line without one is copied as it is; a line that is not an object, or where the replacement cannot be proved exact, stops the copy (loud).
 */
export function rewriteSessionId(line: Buffer, oldId: string, newId: string): Buffer {
  const text = line.toString('utf8');
  if (!text.includes(oldId)) return line;
  let obj: unknown;
  try { obj = JSON.parse(text); } catch (e) { throw new Error(`a chat line is not readable JSON, so its session id cannot be rewritten (${e instanceof Error ? e.message.slice(0, 60) : 'error'})`); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return line;
  const rec = obj as Record<string, unknown>;
  if (rec.sessionId !== oldId) return line;                                   // the id appears only inside some text: not the line's own id
  const needle = `"sessionId":"${oldId}"`;
  // WHY every textual match is tried: the first match may be a nested object's field; the one that is accepted is the one whose result is exactly the old line with ONLY the top-level field changed
  let out: string | null = null; let ok = false;
  for (let at = text.indexOf(needle); at >= 0 && !ok; at = text.indexOf(needle, at + 1)) {
    const cand = text.slice(0, at) + `"sessionId":"${newId}"` + text.slice(at + needle.length);
    try { const back = JSON.parse(cand) as Record<string, unknown>; if (back.sessionId === newId && JSON.stringify({ ...back, sessionId: oldId }) === JSON.stringify(rec)) { out = cand; ok = true; } } catch { /* benign: this match was not the field; the next one is tried, and none matching ends in the loud refusal below */ }
  }
  if (!ok) throw new Error('a chat line\'s session id could not be rewritten exactly; nothing was copied');
  return Buffer.from(out as string, 'utf8');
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
