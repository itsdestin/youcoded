/**
 * chatsearch index: PURE turn extraction, no fs/path/os imports. Claude Code JSONL and native TranscriptEvents
 * differ in shape, so each has its own extractor; all emit IndexTurn. What the person said and what the assistant
 * answered go in separate files: the chatsearch tool reads only the first.
 */

/** One indexed message. Serialized to <provider>-turns.jsonl (the person) or -replies.jsonl by index-store. */
export interface IndexTurn {
  conversationId: string;
  /** 1-based ordinal among INDEXED turns (not among all JSONL lines). */
  turn: number;
  /** ISO-8601. Normalized across both lanes so date filters work uniformly. */
  ts: string;
  text: string;
}

export interface ExtractResult {
  turns: IndexTurn[];
  /** Byte offset past the last COMPLETE line, so a half-written line is re-read once finished. */
  consumedBytes: number;
}

/**
 * The "real prompt" gate, matching session-browser.ts. Tool-result lines PASS it; they are dropped later because
 * they have no `text` blocks. Do not "optimize" that second filter away.
 */
export function isRealUserTurn(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  const p = parsed as Record<string, unknown>;
  return p.type === 'user' && !p.isMeta && !!p.promptId && !!p.message;
}

/** Text of a CC user line: a string, or the `text` blocks of an array (tool results collapse to ''). */
// Not exported: its tests go through the extract functions (tests/searching-past-chats.test.ts).
function userTurnText(parsed: unknown, joiner: string = '\n'): string {
  if (!parsed || typeof parsed !== 'object') return '';
  const message = (parsed as Record<string, unknown>).message;
  if (!message || typeof message !== 'object') return '';
  const c = (message as Record<string, unknown>).content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .filter((b) => b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text')
      .map((b) => String((b as Record<string, unknown>).text ?? ''))
      .join(joiner);
  }
  return '';
}

/**
 * Drops text starting '<' (injected wrappers; a real pasted-HTML prompt too). Only for the index and title scan:
 * chat rendering must keep such a prompt.
 */
function isIndexableText(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && !t.startsWith('<');
}

/** ISO-8601 from either lane's timestamp format; '' when unparseable. */
function normalizeTimestamp(v: unknown): string {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString();
  if (typeof v === 'string') {
    const ms = Date.parse(v);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  return '';
}

/** Complete lines, plus the byte offset past the last one. */
function completeLines(chunk: string): { lines: string[]; consumedBytes: number } {
  const lastNewline = chunk.lastIndexOf('\n');
  if (lastNewline === -1) return { lines: [], consumedBytes: 0 };
  const complete = chunk.slice(0, lastNewline + 1);
  return {
    lines: complete.split('\n'),
    // BYTES, not characters: the caller seeks by bytes.
    consumedBytes: Buffer.byteLength(complete, 'utf8'),
  };
}

/** Blank or NUL-filled lines (NTFS pre-allocation gaps) are never parsed. */
function isParseableLine(line: string): boolean {
  return !!line.trim() && !line.includes('\x00');
}

/** Extract indexable user turns from a Claude Code transcript chunk. */
export function extractCcUserTurns(
  chunk: string,
  conversationId: string,
  startTurn: number
): ExtractResult {
  const { lines, consumedBytes } = completeLines(chunk);
  const turns: IndexTurn[] = [];
  let turn = startTurn;

  for (const line of lines) {
    if (!isParseableLine(line)) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (!isRealUserTurn(parsed)) continue;
    const text = userTurnText(parsed);
    if (!isIndexableText(text)) continue;
    turns.push({
      conversationId,
      turn: turn++,
      ts: normalizeTimestamp((parsed as Record<string, unknown>).timestamp),
      text: text.trim(),
    });
  }

  return { turns, consumedBytes };
}

/**
 * `isStartOfFile` only when reading from byte 0: line 1 is the session header. Skipping it on a resume would drop
 * a real message.
 */
function extractNative(
  type: 'user-message' | 'assistant-text',
  chunk: string,
  conversationId: string,
  startTurn: number,
  isStartOfFile: boolean,
  /** Messages a later line of the file withdraws (Antigravity, lane-file.ts). */
  ignored?: ReadonlySet<string>
): ExtractResult {
  const { lines, consumedBytes } = completeLines(chunk);
  const turns: IndexTurn[] = [];
  let turn = startTurn;
  let skipHeader = isStartOfFile;

  for (const line of lines) {
    if (!isParseableLine(line)) continue;
    if (skipHeader) { skipHeader = false; continue; }
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (!parsed || typeof parsed !== 'object') continue;
    const ev = parsed as Record<string, unknown>;
    if (ev.type !== type) continue;
    if (typeof ev.uuid === 'string' && ignored?.has(ev.uuid)) continue;
    const data = ev.data as Record<string, unknown> | undefined;
    const text = typeof data?.text === 'string' ? data.text : '';
    if (!isIndexableText(text)) continue;
    turns.push({
      conversationId,
      turn: turn++,
      ts: normalizeTimestamp(ev.timestamp),
      text: text.trim(),
    });
  }

  return { turns, consumedBytes };
}

export const extractNativeUserTurns = (chunk: string, id: string, startTurn: number, isStartOfFile: boolean, ignored?: ReadonlySet<string>): ExtractResult =>
  extractNative('user-message', chunk, id, startTurn, isStartOfFile, ignored);

/** The assistant's words only: reasoning and tool calls are other event types. */
export const extractNativeReplies = (chunk: string, id: string, startTurn: number, isStartOfFile: boolean, ignored?: ReadonlySet<string>): ExtractResult =>
  extractNative('assistant-text', chunk, id, startTurn, isStartOfFile, ignored);

/** The `text` blocks of Claude Code's replies: not thinking, tool calls, helpers' own chats or its error lines. */
export function extractCcReplies(chunk: string, conversationId: string, startTurn: number): ExtractResult {
  const { lines, consumedBytes } = completeLines(chunk);
  const turns: IndexTurn[] = [];
  let turn = startTurn;

  for (const line of lines) {
    if (!isParseableLine(line)) continue;
    let parsed: any;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (parsed?.type !== 'assistant' || parsed.isSidechain || parsed.isMeta || parsed.isApiErrorMessage) continue;
    const text = userTurnText(parsed).trim();
    if (!text) continue;
    turns.push({ conversationId, turn: turn++, ts: normalizeTimestamp(parsed.timestamp), text });
  }

  return { turns, consumedBytes };
}
