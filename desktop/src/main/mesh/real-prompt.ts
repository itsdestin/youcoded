// Where a chat can be cut when it has no finished reply: right after the LAST REAL USER PROMPT (the person's own message), so only what the person wrote, and what came before it, crosses to a new host.
// WHY not "the last whole line": that can carry a half-written assistant reply or a tool call without its result, which the device that still runs the chat may be writing at this very moment; the takeover point exists to keep that out.
import type { RuntimeKind } from './store/chain';
import type { ChatStore } from './store';

/** A person's own message: Claude Code `user` line that is not a tool result, not the interrupt marker and not a meta line; native `user-message`. */
export function isRealUserPrompt(runtime: RuntimeKind, line: Uint8Array): boolean {
  let o: { type?: unknown; isMeta?: unknown; isSidechain?: unknown; isCompactSummary?: unknown; message?: { content?: unknown } } | null;
  try { o = JSON.parse(Buffer.from(line.buffer, line.byteOffset, line.byteLength).toString('utf8')) as typeof o; } catch { return false; /* benign: a line that is not JSON is not a prompt */ }
  if (!o || typeof o !== 'object') return false;
  if (runtime === 'native') return o.type === 'user-message';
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

/** The number of lines to keep so the copy ends with its last real user prompt (0: it holds none). Reads from the end in batches. Throws when lines are not on this device (evicted). */
export async function keepThroughLastPrompt(store: Pick<ChatStore, 'read' | 'head'>, local: Buffer, runtime: RuntimeKind): Promise<number> {
  const total = (await store.head(local)).lines; const BATCH = 256;
  for (let to = total; to > 0; to -= BATCH) {
    const from = Math.max(0, to - BATCH);
    const got = await store.read(local, 0, from, to);
    if (got === 'evicted') throw new Error('checking');
    for (let i = got.length - 1; i >= 0; i--) {
      if (!isRealUserPrompt(runtime, got[i])) continue;
      // WHY a prompt straight after an open tool call is skipped (review S3): a cut after it would carry a tool call whose result is not there. (A message typed while a reply runs is recorded as a queued attachment, never as a user line, so it is not a candidate at all.)
      const prev = from + i > 0 ? (i > 0 ? got[i - 1] : await store.read(local, 0, from + i - 1, from + i).then((r) => (r === 'evicted' ? null : r[0] ?? null))) : null;
      if (prev && endsInOpenToolUse(runtime, prev)) continue;
      return from + i + 1;
    }
  }
  return 0;
}

/** An assistant line whose last block is a tool call (Claude Code `tool_use`): the call has no result yet when the next line is not a result. */
function endsInOpenToolUse(runtime: RuntimeKind, line: Uint8Array): boolean {
  if (runtime === 'native') return false;
  try {
    const o = JSON.parse(Buffer.from(line.buffer, line.byteOffset, line.byteLength).toString('utf8')) as { type?: unknown; message?: { content?: unknown } };
    const c = o.message?.content;
    return o.type === 'assistant' && Array.isArray(c) && c.length > 0 && (c[c.length - 1] as { type?: unknown })?.type === 'tool_use';
  } catch { return false; /* benign: a line that is not JSON ends nothing */ }
}
