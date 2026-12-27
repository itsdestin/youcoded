// Transcript movement between the device and the personal space. Both directions are add/update-only
// and size-gated: the space copy is durable (CC cleanup or /clear must never delete or shrink it),
// and local files are never deleted or overwritten by a smaller or equal copy.
import fs from 'node:fs';
import { isOldChatSyncOff } from './old-sync-flag';
import path from 'node:path';

export interface MirrorResult { copied: boolean; shrunk?: boolean }

// A crashed copy can orphan '<dest>.<pid>.<ts>.tmp' in the space dir, where it would sync forever;
// copyInto sweeps ones older than this.
const STALE_TMP_MS = 60 * 60 * 1000;

// Async: transcripts can be tens of MB, and a sync copy stalls every window.
const fsp = fs.promises;

async function sizeOf(p: string): Promise<number | null> {
  // null = missing. A missing local file must never mutate the space.
  try { return (await fsp.stat(p)).size; } catch { return null; }
}

// Best-effort: cleanup must never abort the copy.
async function sweepStaleTmp(dir: string, destBase: string): Promise<void> {
  try {
    const prefix = `${destBase}.`;
    const now = Date.now();
    for (const name of await fsp.readdir(dir)) {
      // Only this dest's tmp files.
      if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
      const full = path.join(dir, name);
      try {
        if (now - (await fsp.stat(full)).mtimeMs > STALE_TMP_MS) await fsp.unlink(full);
      } catch { /* vanished or unreadable — nothing to sweep */ }
    }
  } catch { /* dir unreadable — skip the sweep entirely */ }
}

// Two copies of one dest can start in the same millisecond. The pid stays in the name (ast-grep rule
// atomic-tmp-name-per-process).
let tmpSeq = 0;

// Does `next` carry on from `old`? Only old's last 64 KB are compared: this runs after every reply.
const TAIL_BYTES = 64 * 1024;
async function continues(old: string, next: string): Promise<boolean> {
  const size = await sizeOf(old);
  if (size === null) return true; // nothing to lose
  const length = Math.min(size, TAIL_BYTES);
  const tail = async (file: string) => {
    const handle = await fsp.open(file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, size - length);
      return buffer.subarray(0, bytesRead);
    } finally { await handle.close(); }
  };
  const [a, b] = await Promise.all([tail(old), tail(next)]);
  return a.equals(b);
}

/** Whether `part` is a prefix of `whole`. Any failure answers false. */
async function isContained(part: string, whole: string): Promise<boolean> {
  let a: Awaited<ReturnType<typeof fsp.open>> | undefined, b: typeof a;
  try {
    a = await fsp.open(part, 'r'); b = await fsp.open(whole, 'r');
    const size = (await a.stat()).size;
    if (size > (await b.stat()).size) return false;
    const x = Buffer.alloc(TAIL_BYTES), y = Buffer.alloc(TAIL_BYTES);
    for (let at = 0; at < size; at += TAIL_BYTES) {
      const n = Math.min(TAIL_BYTES, size - at);
      if ((await a.read(x, 0, n, at)).bytesRead !== n || (await b.read(y, 0, n, at)).bytesRead !== n) return false;
      if (!x.subarray(0, n).equals(y.subarray(0, n))) return false;
    }
    return true;
  } catch { return false; } finally { await a?.close(); await b?.close(); }
}

// Above KEPT_COPIES losing versions, drop the oldest that another file contains. A copy with unique
// content is never deleted: these are people's messages.
const KEPT_COPIES = 3;
async function pruneKeptCopies(dest: string): Promise<void> {
  try {
    const dir = path.dirname(dest);
    const prefix = `${path.basename(dest)}.diverged-`;
    const left = (await fsp.readdir(dir)).filter((n) => n.startsWith(prefix))
      .sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length))).map((n) => path.join(dir, n));
    for (const copy of [...left]) {
      if (left.length <= KEPT_COPIES) return;
      for (const other of [dest, ...left.filter((c) => c !== copy)]) {
        if (!(await isContained(copy, other))) continue;
        await fsp.unlink(copy); left.splice(left.indexOf(copy), 1);
        break;
      }
    }
  } catch { /* benign: an extra copy is harmless */ }
}

// Copy via a unique tmp + rename so a crash never leaves a torn file (rename replaces atomically on
// POSIX and Windows). `shouldCommit` is checked after the copy, before the rename; false discards it.
async function copyInto(src: string, dest: string, shouldCommit?: () => boolean): Promise<boolean> {
  const dir = path.dirname(dest);
  await fsp.mkdir(dir, { recursive: true });
  await sweepStaleTmp(dir, path.basename(dest));
  const tmp = `${dest}.${process.pid}.${Date.now()}.${tmpSeq++}.tmp`;
  await fsp.copyFile(src, tmp);
  const diverged = !(await continues(dest, tmp));
  const discard = async (file: string) => { try { await fsp.unlink(file); } catch { /* benign: a leftover temp file is swept on the next copy */ } };
  if (shouldCommit && !shouldCommit()) { await discard(tmp); return false; }
  // Continued on two devices: the longer wins and the loser is kept beside it. Not ending in .jsonl,
  // or it would be listed as another conversation.
  const kept = diverged ? `${dest}.diverged-${Date.now()}` : null;
  if (kept) await fsp.copyFile(dest, kept);
  // Asked again: that copy takes time.
  if (kept && shouldCommit && !shouldCommit()) { await discard(tmp); await discard(kept); return false; }
  await fsp.rename(tmp, dest);
  if (kept) await pruneKeptCopies(dest);
  return true;
}

// WHY a per-destination chain: size check, copy and rename are separate awaits, so two callers on one
// dest could let an older, shorter copy rename last and shrink the durable file.
const destChain = new Map<string, Promise<unknown>>();
export function runSerializedTranscriptDestination<T>(dest: string, op: () => Promise<T>): Promise<T> {
  const prev = (destChain.get(dest) ?? Promise.resolve()) as Promise<unknown>;
  const settled = prev.then(op, op);
  // One failed copy must not wedge the chain.
  const tailForChain = settled.catch(() => undefined);
  destChain.set(dest, tailForChain);
  void tailForChain.finally(() => { if (destChain.get(dest) === tailForChain) destChain.delete(dest); });
  return settled;
}

// Local → space: only when strictly larger or absent.
export function mirrorIn(opts: { localJsonlPath: string; spaceTranscriptPath: string }): Promise<MirrorResult> {
  // WHY not gated by the switch-over flag any more: after the switch the GitHub backup (push-only) must keep receiving new chats; only the copy OUT of the space (materializeOut) stays off.
  return runSerializedTranscriptDestination(opts.spaceTranscriptPath, async () => {
    const localSize = await sizeOf(opts.localJsonlPath);
    // Local gone: never propagate deletion.
    if (localSize === null) return { copied: false };
    const spaceSize = await sizeOf(opts.spaceTranscriptPath);
    // Local shrank (/clear or truncation): keep the fuller history.
    if (spaceSize !== null && localSize < spaceSize) return { copied: false, shrunk: true };
    // Same size = already mirrored; stay quiet.
    if (spaceSize !== null && localSize === spaceSize) return { copied: false };
    const copied = await copyInto(opts.localJsonlPath, opts.spaceTranscriptPath);
    return { copied };
  });
}

// Space → local: only when the space copy is strictly larger or the local file is missing.
// WHY `shouldCommit`: a session can resume during the awaits, and renaming over a transcript CC is
// appending to loses turns.
export function materializeOut(opts: { spaceTranscriptPath: string; localJsonlPath: string; shouldCommit?: () => boolean }): Promise<MirrorResult> {
  if (isOldChatSyncOff()) return Promise.resolve({ copied: false });
  return runSerializedTranscriptDestination(opts.localJsonlPath, async () => {
    const spaceSize = await sizeOf(opts.spaceTranscriptPath);
    // Never delete the local one.
    if (spaceSize === null) return { copied: false };
    const localSize = await sizeOf(opts.localJsonlPath);
    // Leave newer or equal local work.
    if (localSize !== null && localSize >= spaceSize) return { copied: false };
    const copied = await copyInto(opts.spaceTranscriptPath, opts.localJsonlPath, opts.shouldCommit);
    return { copied };
  });
}
