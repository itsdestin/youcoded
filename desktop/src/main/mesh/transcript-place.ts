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
export async function placeTranscript(fs: Fs, dest: string, feed: (write: (bytes: Buffer) => Promise<void>) => Promise<void>): Promise<void> {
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
