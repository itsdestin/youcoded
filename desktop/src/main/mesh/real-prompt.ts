// Where a chat can be cut when it has no finished reply: right after the LAST REAL USER PROMPT (the person's own message), so only what the person wrote, and what came before it, crosses to a new host.
// WHY not "the last whole line": that can carry a half-written assistant reply or a tool call without its result, which the device that still runs the chat may be writing at this very moment; the takeover point exists to keep that out.
import type { RuntimeKind } from './store/chain';
import type { ChatStore } from './store';

/** A person's own message: Claude Code `user` line that is not a tool result, not the interrupt marker and not a meta line; native `user-message`. */
export function isRealUserPrompt(runtime: RuntimeKind, line: Uint8Array): boolean {
  let o: { type?: unknown; isMeta?: unknown; message?: { content?: unknown } } | null;
  try { o = JSON.parse(Buffer.from(line.buffer, line.byteOffset, line.byteLength).toString('utf8')) as typeof o; } catch { return false; /* benign: a line that is not JSON is not a prompt */ }
  if (!o || typeof o !== 'object') return false;
  if (runtime === 'native') return o.type === 'user-message';
  if (o.type !== 'user' || o.isMeta === true) return false;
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
    for (let i = got.length - 1; i >= 0; i--) if (isRealUserPrompt(runtime, got[i])) return from + i + 1;
  }
  return 0;
}
