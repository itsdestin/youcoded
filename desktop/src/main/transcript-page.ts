import * as fs from 'node:fs';
import { parseTranscriptLine, emptyTurnUsageTally } from './transcript-watcher';
import { SubagentIndex } from './subagent-index';
import { SubagentWatcher } from './subagent-watcher';
import { ignoredInText } from './agy/lane-file';
import type { PageCursor, TranscriptEvent, TranscriptPageResult } from '../shared/types';

/**
 * Paged history: the last page of turns before a byte offset, plus a cursor. Parsed with the live tailer's
 * parseTranscriptLine, so history cards match live ones.
 */

export const PAGE_TURNS = 30;
/** A turn-heavy page stops early. */
export const PAGE_MAX_BYTES = 2 * 1024 * 1024;

const NEWLINE = 0x0a;

export interface PageArgs {
  jsonlPath: string;
  sessionId: string;
  /** Read the turns ending strictly before this byte. null = end of file. */
  endOffset: number | null;
  /** `<transcriptDir>/<claudeSessionId>/subagents`. Omit for a session that has
   *  none (or in tests that do not care). */
  subagentsDir?: string;
  /** `claude` (default): Claude Code JSONL. `native`: a header line, then one TranscriptEvent per line. One pager,
   *  so the preview cannot drift from the chat. */
  format?: 'claude' | 'native';
}

/** True for a line that starts a user turn, as the parser sees it: a tool_result is also `type:"user"`, and
 *  cutting there would split a call from its result. */
function isTurnBoundary(line: string, sessionId: string, format: 'claude' | 'native'): boolean {
  if (format === 'native') return nativeLineEvents(line, sessionId)[0]?.type === 'user-message';
  // Cheap prefilter.
  if (!line.includes('"type":"user"') && !line.includes('"type": "user"')) return false;
  const parsed = parseTranscriptLine(line, sessionId);
  return parsed.length > 0 && parsed[0].type === 'user-message';
}

/** A native line → its event, or nothing for the header and junk (same filter as SessionStore.readEvents). */
function nativeLineEvents(line: string, sessionId: string): TranscriptEvent[] {
  if (!line.includes('"type"')) return [];
  let e: any;
  try { e = JSON.parse(line); } catch { return []; }
  if (!e || typeof e !== 'object' || typeof e.type !== 'string' || !e.data || typeof e.data !== 'object') return [];
  // Untrusted line: only `type` and `data` were checked, so readers keep their own defaults.
  return [{ ...e, sessionId } as TranscriptEvent];
}

export interface ScannedLine { offset: number; text: string }

/**
 * Where a page's lines come from: a transcript file (offsets are bytes), or the Mesh's stored copy of a chat with no file here
 * (mesh/preview-page.ts; offsets are line numbers). WHY one interface: both are paged and turned into events by the same code.
 */
export interface PageSource {
  /** Stamped on the cursor. */
  path: string;
  size: number;
  /** The newest complete lines ending before `end`, about PAGE_MAX_BYTES of them; `scanStart` is where that window begins (0 = it reaches the start). */
  window(end: number): Promise<{ lines: ScannedLine[]; scanStart: number }>;
  /** The text of the lines from `end` on, bounded. */
  after(end: number): Promise<string>;
}

/** Complete lines in [readFrom, end) with their offsets. Reads one byte earlier so the first segment can always
 *  be dropped. */
async function readLines(handle: fs.promises.FileHandle, readFrom: number, end: number): Promise<ScannedLine[]> {
  const from = readFrom > 0 ? readFrom - 1 : 0;
  const span = end - from;
  if (span <= 0) return [];
  const buf = Buffer.alloc(span);
  // Reads can return short. If the file shrank, the leftover zeros are dropped below.
  let filled = 0;
  while (filled < span) {
    const { bytesRead } = await handle.read(buf, filled, span - filled, from + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  const lines: ScannedLine[] = [];
  let start = 0;
  for (let i = buf.indexOf(NEWLINE, start); i !== -1; i = buf.indexOf(NEWLINE, start)) {
    lines.push({ offset: from + start, text: buf.toString('utf8', start, i) });
    start = i + 1;
  }
  // A trailing fragment is a line mid-write: never parsed.
  if (from > 0) lines.shift();
  return lines;
}

/** The window is at most PAGE_MAX_BYTES, so it is read in one go: no chunk-edge arithmetic. */
export async function readTranscriptPage(args: PageArgs): Promise<TranscriptPageResult> {
  const { jsonlPath } = args;
  // Only an ABSENT format means Claude's; any other value is refused.
  const format = args.format ?? 'claude';
  if (format !== 'claude' && format !== 'native') throw new Error(`Unsupported transcript format: ${String(format)}`);
  const empty: TranscriptPageResult = { events: [], cursor: null, hasMore: false };

  let handle: fs.promises.FileHandle;
  try { handle = await fs.promises.open(jsonlPath, 'r'); } catch (err) {
    // Only a MISSING file means no history. Other failures (Windows locks, EMFILE) are `unresolved`, which callers
    // retry; an empty page would leave the chat blank.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return empty;
    return { ...empty, unresolved: true };
  }

  try {
    const size = (await handle.stat()).size;
    return await pageOf({
      path: jsonlPath,
      size,
      window: async (end) => { const scanStart = Math.max(0, end - PAGE_MAX_BYTES); return { lines: await readLines(handle, scanStart, end), scanStart }; },
      after: async (end) => {
        const buf = Buffer.alloc(Math.max(0, Math.min(size - end, 256 * 1024)));
        if (buf.length) await handle.read(buf, 0, buf.length, end);
        return buf.toString('utf8');
      },
    }, args);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The page of `source` that ends before `args.endOffset`. */
export async function pageOf(source: PageSource, args: Pick<PageArgs, 'sessionId' | 'endOffset' | 'subagentsDir' | 'format'>): Promise<TranscriptPageResult> {
  const { sessionId } = args;
  const format = args.format ?? 'claude';
  const { size } = source;
  const empty: TranscriptPageResult = { events: [], cursor: null, hasMore: false };
  // A cursor past the end predates a /clear or /compact rewrite: history is over.
  if (args.endOffset != null && args.endOffset > size) return empty;

  const end = args.endOffset == null ? size : Math.min(args.endOffset, size);
  if (end <= 0) return empty;

  // --- 1. Find the page's start byte ------------------------------------
  const { lines, scanStart } = await source.window(end);
  const boundaries: number[] = []; // ascending absolute offsets
  for (const { offset, text } of lines) {
    if (!text.trim()) continue;
    if (isTurnBoundary(text, sessionId, format)) boundaries.push(offset);
  }

  let startByte: number;
  if (boundaries.length >= PAGE_TURNS) {
    startByte = boundaries[boundaries.length - PAGE_TURNS];
  } else if (scanStart === 0) {
    startByte = 0; // the whole remaining file is fewer than PAGE_TURNS turns
  } else {
    // Byte cap hit: start at the oldest boundary; with none (one colossal turn), at the first WHOLE line, so the
    // line lying across the window edge is read by the next page. A window with no whole line starts at its edge.
    startByte = boundaries.length ? boundaries[0] : (lines[0]?.offset ?? scanStart);
  }
  const hasMore = startByte > 0;

  // Antigravity's add-only files withdraw a message with a later line, which can sit just past an older page's end.
  let ignored = new Set<string>();
  // AGY-SILENT-DEFAULT: a file format, not a provider: Antigravity's saved file is read as 'native', and agy has no other
  if (format === 'native') {
    ignored = ignoredInText(`${lines.map((l) => l.text).join('\n')}\n${await source.after(end)}`);
  }

  // --- 2. Parse [startByte, end) forward --------------------------------
  // Dedup as the live tailer does: CC rewrites a uuid as a message grows, so repeats skip assistant-text only.
  const events: TranscriptEvent[] = [];
  const seenUuids = new Set<string>();
  // One usage tally per page, as live; isTurnBoundary must not share it or lines are counted twice.
  const pageUsage = emptyTurnUsageTally();
  for (const { offset, text } of lines) {
    if (offset < startByte) {
      // A page can start between a compact boundary and its summary; without the boundary no divider is drawn.
      if (format === 'claude' && /"subtype":"compact_boundary"|"isCompactSummary":true/.test(text)) parseTranscriptLine(text.trim(), sessionId, pageUsage, 'recorded');
      continue;
    }
    const line = text.trim();
    if (!line) continue;
    // 'recorded': history keeps its own times, not the read time.
    const parsed = format === 'native' ? nativeLineEvents(line, sessionId) : parseTranscriptLine(line, sessionId, pageUsage, 'recorded');
    if (parsed.length === 0 || ignored.has(parsed[0].uuid)) continue;
    const lineUuid = parsed[0].uuid;
    const isRepeat = !!lineUuid && seenUuids.has(lineUuid);
    // A repeated native line is a duplicate write.
    if (isRepeat && format === 'native') continue;
    if (lineUuid) seenUuids.add(lineUuid);
    for (const ev of parsed) {
      if (isRepeat && ev.type === 'assistant-text') continue;
      if (ev.type === 'user-message') ev.data.offset = offset;
      events.push(ev);
    }
  }

  // --- 3. Subagent files, ONLY for Agent tool_uses inside this page ------
  // An index with only this page's parents, so older helpers are never read.
  if (args.subagentsDir) {
    const replayIndex = new SubagentIndex();
    for (const ev of events) {
      if (ev.type === 'tool-use' && ev.data.toolName === 'Agent' && ev.data.toolUseId) {
        replayIndex.recordParentAgentToolUse(
          ev.data.toolUseId,
          (ev.data.toolInput?.description as string) || '',
          (ev.data.toolInput?.subagent_type as string) || '',
        );
      }
    }
    const watcher = new SubagentWatcher({
      sessionId,
      subagentsDir: args.subagentsDir,
      index: replayIndex,
      emit: () => { /* replay-only: this watcher never starts, so it never emits */ },
    });
    for (const ev of await watcher.getHistory(replayIndex)) events.push(ev);
  }

  const cursor: PageCursor | null = hasMore
    ? { path: source.path, offset: startByte, sizeAtRead: size }
    : null;
  return { events, cursor, hasMore };
}
