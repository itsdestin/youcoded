// Where a chat can be cut when it has no finished reply: right after the LAST REAL USER PROMPT (the person's own message), so only what the person wrote, and what came before it, crosses to a new host.
// WHY not "the last whole line": that can carry a half-written assistant reply or a tool call without its result, which the device that still runs the chat may be writing at this very moment; the takeover point exists to keep that out.
import type { RuntimeKind } from './store/chain';
import type { ChatStore } from './store';
import { stoppedTurnEnd } from './store/file-messages';
import { byKind, writtenByYouCoded } from '../../shared/mesh-chat-kind';

type Parsed = { type?: unknown; isMeta?: unknown; isSidechain?: unknown; isCompactSummary?: unknown; data?: { toolUseId?: unknown }; message?: { content?: unknown } };
const parseLine = (line: Uint8Array): Parsed | null => {
  try { const o = JSON.parse(Buffer.from(line.buffer, line.byteOffset, line.byteLength).toString('utf8')) as Parsed | null; return o && typeof o === 'object' ? o : null; } catch { return null; /* benign: a line that is not JSON is not a prompt and carries no tool ids */ }
};
/** A person's own message: Claude Code `user` line that is not a tool result, not the interrupt marker and not a meta line; native `user-message`. */
export function isRealUserPrompt(runtime: RuntimeKind, line: Uint8Array): boolean { const o = parseLine(line); return !!o && isPromptObject(runtime, o); }
function isPromptObject(runtime: RuntimeKind, o: Parsed): boolean {
  if (writtenByYouCoded(runtime)) return o.type === 'user-message';
  // WHY sidechain and compact-summary lines are not prompts (review S3): a helper agent's own conversation and the summary Claude Code writes when it compacts are `user` lines the person never typed
  if (o.type !== 'user' || o.isMeta === true || o.isSidechain === true || o.isCompactSummary === true) return false;
  const c = o.message?.content;
  if (Array.isArray(c)) {
    if (c.some((b) => !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_result')) return false;
    const text = c.map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).join('');
    if (text.startsWith('[Request interrupted by user')) return false;
  } else if (typeof c === 'string' && c.startsWith('[Request interrupted by user')) return false;
  return true;
}

/** The tool-call ids a parsed Antigravity line opens and answers (`tool-use` / `tool-result` lines); no other kind's are asked. */
function toolIds(o: Parsed): { opens: string[]; answers: string[] } {
  const id = o.data?.toolUseId;
  return typeof id === 'string' ? { opens: o.type === 'tool-use' ? [id] : [], answers: o.type === 'tool-result' ? [id] : [] } : { opens: [], answers: [] };
}
/** WHY a big line is parsed UNLESS it is known bookkeeping (review F4; an earlier version skipped unless it looked like a message, which fails open: a key order nobody expected meant a tool call or its result was missed, and the cut came out wrong or the move was refused for ever).
 *  A line over 64 KiB is nearly always a tool result, a long reply or an attachment. It is left unparsed only when its own top-level type says it is bookkeeping: a type that starts the line (`{"type":"file-history-snapshot"`, queue-operation, last-prompt, mode, permission-mode, summary, titles, api-request...),
 *  or a type right before `uuid` and `timestamp` at its end (attachment, system, progress: real key orders). A type nested deeper (inside a tool result's own data) never has that uuid/timestamp pair after it, so it cannot hide a real line. Short lines are judged by their whole text. */
const BOOKKEEPING_FIRST = /^\{"type":"(?:file-history-snapshot|queue-operation|last-prompt|mode|permission-mode|summary|custom-title|ai-title|agent-name|pr-link|api-request[a-z-]*)"/;
const BOOKKEEPING_LAST = /"type":"(?:attachment|system|progress)","uuid":"[^"]*","timestamp":"/;
function mightMatter(line: Uint8Array): boolean {
  const buf = Buffer.from(line.buffer, line.byteOffset, line.byteLength);
  if (buf.length <= 65_536) return MIGHT_MATTER.test(buf.toString('latin1'));
  return !(BOOKKEEPING_FIRST.test(buf.subarray(0, 256).toString('latin1')) || BOOKKEEPING_LAST.test(buf.subarray(buf.length - 16_384).toString('latin1')));
}
const MIGHT_MATTER = /tool_use|tool_result|tool-use|tool-result|"type"\s*:\s*"user(-message)?"/;

/** The number of lines to keep so the copy ends with its last real user prompt (0: none). One forward walk in batches.
 *  WHY a tool call with no result does not hold a message back for Claude Code or the built-in assistant: both resume such a history (Claude Code leaves the call out of what it sends: test-conpty/probe-resume-endings.mjs; history-rebuild.ts
 *  writes a "completion unknown" result), and leaving the message behind took the person's last words out of the chat they were reading.
 *  WHY it still does for Antigravity: that its program accepts one is not verified. There the rest stays in the old host's copy.
 *  WHY lines that are not here (evicted) are skipped, treated as "nothing open": the walk starts at the first held line; throwing would leave a chat with an evicted head unable to be taken over for ever.
 *  WHY the walk gives the loop back every few milliseconds: it can cover a whole chat on the main process. */
export async function keepThroughLastPrompt(store: Pick<ChatStore, 'read' | 'head'>, local: Buffer, runtime: RuntimeKind, carried = 0): Promise<number> {
  const head = await store.head(local) as { lines: number; evictedLines?: number };
  const total = head.lines; const BATCH = 256;
  const open = new Set<string>(); let best = 0; let sliceStart = Date.now(); let past = carried <= 0;
  const mends = byKind(runtime, { 'claude-code': true, native: true, antigravity: false });
  for (let from = head.evictedLines ?? 0; from < total; from += BATCH) {
    const got = await store.read(local, 0, from, Math.min(total, from + BATCH));
    if (got === 'evicted') throw new Error('checking');
    for (let i = 0; i < got.length; i++) {
      const line = got[i];
      // a call inside the part that crosses anyway (a finished reply came after it) holds nothing back
      if (!past && from + i >= carried) { past = true; open.clear(); }
      // a cheap look at the text first; most lines are neither a prompt nor carry a tool block, and a line is parsed once for both questions
      if (!mightMatter(line)) continue;
      const o = parseLine(line); if (!o) continue;
      if (!mends) { const ids = toolIds(o); for (const id of ids.opens) open.add(id); for (const id of ids.answers) open.delete(id); }
      if (open.size === 0 && isPromptObject(runtime, o)) best = from + i + 1;
      if (Date.now() - sliceStart > 8 || line.byteLength > 1_000_000) { await new Promise<void>((r) => setImmediate(r)); sliceStart = Date.now(); }
    }
  }
  return best;
}

// The reply tracker counts a reply only once a later line shows its message is complete, and a copy can end before any does (the computer switched off, no next message). The line says it itself: Claude Code
// marks every block of a message with its stop reason (what `pending` holds), and the written answer is the message's last block, so a copy ending on it holds a finished answer.
async function answerAtEnd(store: Pick<ChatStore, 'read'>, local: Buffer, pending: number | null): Promise<number> {
  if (pending === null) return 0;
  const got = await store.read(local, 0, pending, pending + 1);
  if (got === 'evicted' || !got[0]) return 0;
  const content = (parseLine(got[0])?.message as { content?: Array<{ type?: string }> } | undefined)?.content;
  return Array.isArray(content) && content.at(-1)?.type === 'text' ? pending + 1 : 0;
}

/**
 * HOW MUCH of a copy a new host starts with, as a count of lines: the one rule, for taking a chat over and for placing an entry an older build signed with no point.
 *  1. A SEALED head (the holder named its complete chat: no reply was running) is taken whole. Nothing is judged from the lines.
 *  2. Else it is kept through the LATEST of: what the current holder was HANDED when it took the chat (`handed`), the last confirmed reply, a stopped turn that ends the copy, and the person's LAST REAL MESSAGE.
 *     So a question always comes along and an unfinished reply never does. If the old holder finishes that reply later, it comes back as the labelled second version, like any late lines.
 * WHY the message even while a reply was being written: in the file it looks like a message stopped before anything came back, and leaving it behind put the person's own words on no screen (the old device then shows
 * the new one's chat). Claude Code sends nothing by itself on resume (test-conpty/probe-resume-endings.mjs). For Antigravity a message after a tool call that never got its result stays behind (keepThroughLastPrompt).
 * WHY whole ranges and no looking for a turn's end inside them (two-computer runs, two losses): each guess at where a finished turn ends cut off something the person had seen. 0 = nothing to continue.
 */
export async function pointToKeep(store: Pick<ChatStore, 'read' | 'head' | 'replyEnds'>, local: Buffer, runtime: RuntimeKind, o: { handed: number | null }): Promise<number> {
  const head = (await store.head(local)).lines;
  const { confirmed: ends, pending } = await store.replyEnds(local);
  // WHY +1: a reply end is the 0-based POSITION of its last line, the point is a COUNT of lines kept
  const finished = Math.max(ends.length ? Math.max(...ends) + 1 : 0, o.handed === null ? 0 : Math.min(o.handed, head));
  // (looked for from the FINISHED part, not from the last message: the stopped turn's own prompt is what tells it from a marker left over from before)
  const stopped = await stoppedTurnEnd(store as ChatStore, local, finished, head, runtime);
  const last = await answerAtEnd(store, local, pending);
  return Math.max(finished, last, await keepThroughLastPrompt(store, local, runtime, finished), stopped === null ? 0 : stopped + 1);
}
