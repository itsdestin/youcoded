/**
 * chatsearch IO shell. ~/.youcoded/ is shared by the live app and every dev instance, so a refresh runs under a
 * mkdir build lock (two builders would double-index). State and meta are temp-then-rename; the turns file is
 * appended to, and rewritten only when a transcript shrank. A torn trailing line decodes to null.
 */

import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../atomic-write';
import { transcriptSkipReason } from '../conversations/lane-guards';
import { extractCcReplies, extractCcUserTurns, extractNativeReplies, extractNativeUserTurns, type IndexTurn } from './index-core';
import { AGY_IGNORE, ignoredInText } from '../agy/lane-file';
import {
  CHATSEARCH_FORMAT_VERSION,
  decodeTurnLine,
  encodeTurnLine,
  type ConversationStats,
  type TurnsStateFile,
} from './index-format';

/** A lock older than this is assumed abandoned (crashed builder). */
const BUILD_LOCK_STALE_MS = 5 * 60_000;
/** Read this much per conversation per cycle; the rest catches up next cycle. */
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;

export function chatsearchDir(homeRoot: string): string {
  return path.join(homeRoot, '.youcoded', 'chatsearch');
}

/** `replies`: the assistant's side, in files of its own (same format). */
export const turnsPath = (dir: string, provider: string, replies = false) => path.join(dir, `${provider}-${replies ? 'replies' : 'turns'}.jsonl`);
export const statePath = (dir: string, provider: string, replies = false) => path.join(dir, `${provider}-${replies ? 'replies' : 'turns'}.state.json`);
export const metaPath = (dir: string, provider: string) => path.join(dir, `${provider}-meta.json`);

/** One builder across processes. Returns a release fn, or null: the caller skips this cycle. */
export async function acquireBuildLock(dir: string): Promise<(() => void) | null> {
  const lock = path.join(dir, '.build-lock');
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.mkdirSync(lock);
  } catch {
    try {
      // lstat, never stat: the verdict feeds a recursive force-delete, which must not follow a symlink.
      const st = fs.lstatSync(lock);
      if (Date.now() - st.mtimeMs <= BUILD_LOCK_STALE_MS) return null;
      // Stale: take it over.
      //
      // Rename, not rm-then-mkdir: two builders can see the same stale lock, and rm could delete the winner's
      // new one. Only one rename of the source succeeds.
      const claim = `${lock}.stale-${process.pid}-${Date.now()}`;
      fs.renameSync(lock, claim);
      fs.rmSync(claim, { recursive: true, force: true });
      fs.mkdirSync(lock);
    } catch {
      return null;
    }
  }
  return () => { try { fs.rmSync(lock, { recursive: true, force: true }); } catch {} };
}

export function readState(dir: string, provider: string, replies = false): TurnsStateFile {
  const empty: TurnsStateFile = { v: CHATSEARCH_FORMAT_VERSION, provider, conversations: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(dir, provider, replies), 'utf8')) as TurnsStateFile;
    if (!parsed || parsed.v !== CHATSEARCH_FORMAT_VERSION) return empty;
    return { ...empty, ...parsed, conversations: parsed.conversations || {} };
  } catch {
    return empty;
  }
}

export interface RefreshTurnsOpts {
  dir: string;
  provider: string;
  /** Which extractor to use. Defaults to the CC one. */
  lane?: 'claude' | 'native' | 'antigravity';
  conversations: Array<{ id: string; transcriptPath: string }>;
  /** Index what the assistant said instead of what the person said. */
  replies?: boolean;
}

/** Read `[from, from+max)` bytes of a file as UTF-8. */
function readChunk(p: string, from: number, max: number): string {
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(max);
    const bytes = fs.readSync(fd, buf, 0, max, from);
    return buf.subarray(0, bytes).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Byte position just past the first newline at or after `from`, or -1 if none before EOF. */
function findNextNewlineEnd(p: string, from: number, size: number): number {
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let pos = from;
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (n <= 0) break;
      const i = buf.subarray(0, n).indexOf(0x0a);
      if (i !== -1) return pos + i + 1;
      pos += n;
    }
    return -1;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Drop these messages of these conversations and no others: a conversation can hold words from a file Claude Code has
 * since cleaned up, which could never be read back. `reread`: their file was replaced, so read it from the start when
 * there is one again (an offset into the old file would skip lines). False: a refresh holds the lock, try again.
 */
export async function dropTurns(dir: string, ids: ReadonlySet<string>, texts: ReadonlySet<string>, reread: boolean): Promise<boolean> {
  if ((!texts.size && !reread) || !(await fs.promises.stat(dir).catch(() => null /* benign: nothing indexed yet */))) return true;
  const release = await acquireBuildLock(dir);
  if (!release) return false;
  try {
    for (const [provider, replies] of ['claude', 'native', 'antigravity'].flatMap((p) => [[p, false], [p, true]] as const)) {
      const state = readState(dir, provider, replies);
      const file = turnsPath(dir, provider, replies);
      let raw: string;
      try { raw = await fs.promises.readFile(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e; }
      const lines = raw.split('\n').filter(Boolean);
      const stale = new Set<string>();
      const kept = lines.filter((line) => {
        const turn = decodeTurnLine(line);
        if (!turn || !ids.has(turn.conversationId) || !texts.has(turn.text)) return true;
        stale.add(turn.conversationId);
        return false;
      });
      if (reread) for (const id of ids) if (state.conversations[id]) stale.add(id);
      if (!stale.size) continue;
      if (kept.length !== lines.length) await atomicWrite(file, kept.length ? `${kept.join('\n')}\n` : '');
      // a size no file reaches reads as "shrunk", which is what makes the next refresh start over
      for (const id of stale) if (state.conversations[id]) state.conversations[id].size = Number.MAX_SAFE_INTEGER;
      state.turnsBytes = (await fs.promises.stat(file)).size;
      await atomicWrite(statePath(dir, provider, replies), JSON.stringify(state, null, 2));
    }
    return true;
  } finally { release(); }
}

/**
 * Appends from the recorded offset. A SHRUNK transcript (rewrite, compaction) is re-read from zero. A VANISHED
 * one keeps its indexed turns: tombstone, never prune.
 */
export async function refreshTurns(opts: RefreshTurnsOpts): Promise<Map<string, ConversationStats>> {
  const { dir, provider } = opts;
  const state = readState(dir, provider, opts.replies);
  const stats = new Map<string, ConversationStats>();
  const file = turnsPath(dir, provider, opts.replies);

  // Turns are written before state: a crash between would re-append forever, so truncate the tail past the last
  // committed size. Absent/0 turnsBytes is unknown: truncating would destroy a valid index.
  if (typeof state.turnsBytes === 'number' && state.turnsBytes > 0) {
    let turnsSize: number | undefined;
    try { turnsSize = fs.statSync(file).size; } catch { turnsSize = undefined; }
    if (turnsSize !== undefined && turnsSize > state.turnsBytes) {
      fs.truncateSync(file, state.turnsBytes);
    }
  }

  // Re-read conversations have their old lines dropped.
  const rewrite = new Set<string>();
  const appended: IndexTurn[] = [];
  // A skipped oversized line yields no turns, but its offset must still be saved.
  let skippedOversized = false;

  for (const conv of opts.conversations) {
    const prev = state.conversations[conv.id];

    let st: fs.Stats;
    try {
      st = fs.lstatSync(conv.transcriptPath);
    } catch {
      // Gone: keep what was indexed.
      if (prev) stats.set(conv.id, statsOf(prev));
      continue;
    }
    if (transcriptSkipReason(st)) continue; // symlink — never follow

    let from = prev?.offset ?? 0;
    let startTurn = (prev?.turnCount ?? 0) + 1;
    let firstTurnTs = prev?.firstTurnTs ?? '';
    let lastTurnTs = prev?.lastTurnTs ?? '';

    if (prev && st.size < prev.size) {
      // Rewritten under us — start over for this conversation.
      rewrite.add(conv.id);
      from = 0;
      startTurn = 1;
      firstTurnTs = '';
      lastTurnTs = '';
    }

    if (st.size === from && prev && !rewrite.has(conv.id)) {
      stats.set(conv.id, statsOf(prev));
      continue;
    }

    let chunk = readChunk(conv.transcriptPath, from, Math.min(MAX_CHUNK_BYTES, Math.max(0, st.size - from)));
    // A newly added "leave that message out" line may name one already indexed: read the file again from the start.
    let ignored: Set<string> | undefined;
    if (opts.lane === 'antigravity') {
      if (from > 0 && chunk.includes(AGY_IGNORE)) {
        rewrite.add(conv.id);
        from = 0; startTurn = 1; firstTurnTs = ''; lastTurnTs = '';
        chunk = readChunk(conv.transcriptPath, 0, Math.min(MAX_CHUNK_BYTES, st.size));
      }
      // The whole file: the withdrawing line can be in a later chunk than the message.
      ignored = ignoredInText(readChunk(conv.transcriptPath, 0, st.size));
    }
    const isStartOfFile = from === 0;
    const { turns, consumedBytes } =
      // AgyStore writes native-format lines.
      opts.lane === 'native' || opts.lane === 'antigravity'
        ? (opts.replies ? extractNativeReplies : extractNativeUserTurns)(chunk, conv.id, startTurn, isStartOfFile, ignored)
        : (opts.replies ? extractCcReplies : extractCcUserTurns)(chunk, conv.id, startTurn);

    // A line bigger than a chunk has no newline, so the offset would never move and later messages would never be
    // indexed: skip past it.
    let advance = consumedBytes;
    if (consumedBytes === 0 && chunk.length > 0 && !chunk.includes('\n') && st.size - from > MAX_CHUNK_BYTES) {
      const end = findNextNewlineEnd(conv.transcriptPath, from + MAX_CHUNK_BYTES, st.size);
      if (end !== -1) { advance = end - from; skippedOversized = true; }
    }

    appended.push(...turns);
    for (const t of turns) {
      if (!firstTurnTs) firstTurnTs = t.ts;
      lastTurnTs = t.ts;
    }

    const next = {
      offset: from + advance,
      size: st.size,
      turnCount: startTurn - 1 + turns.length,
      firstTurnTs,
      lastTurnTs,
    };
    state.conversations[conv.id] = next;
    stats.set(conv.id, statsOf(next));
  }

  if (appended.length === 0 && rewrite.size === 0 && !skippedOversized) return stats;

  // Rewrite only when a transcript was re-read from zero; otherwise append.
  const newLines = appended.map(encodeTurnLine);

  if (rewrite.size > 0) {
    let kept: string[] = [];
    try {
      kept = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).filter((line) => {
        // Cheap prefix test avoids parsing every line just to check ownership.
        const m = line.match(/^\{"c":"([^"]+)"/);
        return !(m && rewrite.has(m[1]));
      });
    } catch { kept = []; }
    await atomicWrite(file, [...kept, ...newLines].join('\n') + '\n');
  } else {
    fs.mkdirSync(dir, { recursive: true });
    // An empty append still creates the file for the stat below.
    fs.appendFileSync(file, newLines.length > 0 ? newLines.join('\n') + '\n' : '', 'utf8');
  }

  // Written LAST, from a fresh stat: what actually landed on disk.
  state.turnsBytes = fs.statSync(file).size;
  await atomicWrite(statePath(dir, provider, opts.replies), JSON.stringify(state, null, 2));
  return stats;
}

function statsOf(s: {
  offset: number; size: number; turnCount: number; firstTurnTs: string; lastTurnTs: string;
}): ConversationStats {
  return {
    // offset (bytes indexed so far), not size: a large transcript catches up over several cycles.
    sizeBytes: s.offset,
    turnCount: s.turnCount,
    firstTurnTs: s.firstTurnTs,
    lastTurnTs: s.lastTurnTs,
  };
}
