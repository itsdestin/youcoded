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

/** The tool-call ids a line opens and the ones it answers (Claude Code: `tool_use` / `tool_result` blocks of any assistant / user line; native: `tool-use` / `tool-result` lines carrying `data.toolUseId`). */
function toolIds(runtime: RuntimeKind, line: Uint8Array): { opens: string[]; answers: string[] } | null {
  const text = Buffer.from(line.buffer, line.byteOffset, line.byteLength).toString('utf8');
  // WHY a cheap look first: most lines have no tool block, and this walk reads a whole chat on the main process
  if (!text.includes('tool_use') && !text.includes('tool_result') && !text.includes('tool-use') && !text.includes('tool-result')) return null;
  let o: { type?: unknown; data?: { toolUseId?: unknown }; message?: { content?: unknown } };
  try { o = JSON.parse(text); } catch { return null; /* benign: a line that is not JSON carries no tool ids */ }
  const opens: string[] = []; const answers: string[] = [];
  if (runtime === 'native') {
    const id = o.data?.toolUseId;
    if (typeof id === 'string') { if (o.type === 'tool-use') opens.push(id); else if (o.type === 'tool-result') answers.push(id); }
  } else if (Array.isArray(o.message?.content)) {
    for (const b of o.message!.content as Array<{ type?: unknown; id?: unknown; tool_use_id?: unknown }>) {
      if (b?.type === 'tool_use' && typeof b.id === 'string') opens.push(b.id);
      else if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') answers.push(b.tool_use_id);
    }
  }
  return { opens, answers };
}

/** The number of lines to keep so the copy ends with its last real user prompt that comes after every tool call has its result (0: none). One forward walk in batches; throws 'checking' when lines are evicted.
 *  WHY every call needs its result, with no adjacency (review): the line before a prompt is usually bookkeeping (a snapshot, a queue line), assistant content is one block per line, and calls can run in parallel, so "the previous line
 *  is an open call" almost never fires. A cut after a prompt that still has an unanswered call anywhere before it would carry a call with no result. */
export async function keepThroughLastPrompt(store: Pick<ChatStore, 'read' | 'head'>, local: Buffer, runtime: RuntimeKind): Promise<number> {
  const total = (await store.head(local)).lines; const BATCH = 256;
  const open = new Set<string>(); let best = 0;
  for (let from = 0; from < total; from += BATCH) {
    const got = await store.read(local, 0, from, Math.min(total, from + BATCH));
    if (got === 'evicted') throw new Error('checking');
    for (let i = 0; i < got.length; i++) {
      const ids = toolIds(runtime, got[i]);
      if (ids) { for (const id of ids.opens) open.add(id); for (const id of ids.answers) open.delete(id); }
      // a prompt counts only when nothing before it is still waiting for its result (checked before this line's own ids, which are none for a prompt)
      if (open.size === 0 && isRealUserPrompt(runtime, got[i])) best = from + i + 1;
    }
  }
  return best;
}
