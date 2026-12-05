// The COMBINE chain: the sequence of lines two devices' copies of one chat are compared by when the Mesh combines chats they both already hold.
//
// WHY this is its own chain and not the store's "conversation chain" (store/chain.ts, user/assistant lines only): the independent review (2026-12-05, F1) showed
// that chain SKIPS lines a person sees (a message typed while the assistant is busy, a finished background-task card, a rename, a model-switch marker ...), so a
// copy holding such a line could be called "identical" to one without it, absorbed, and shown nowhere. The principle here is the other way round:
//     wrongly showing "two versions" is acceptable; wrongly absorbing a copy never is.
// So EVERY line counts, in order, by its full bytes, EXCEPT an explicit short DENY-LIST of line types that are invisible plumbing a device adds by itself
// (below). A line type nobody has listed counts, so a future Claude Code line type can only cause a false "two versions", never a hidden line.
// The store's conversation chain keeps its meaning (replicator heads, reply ends, search); nothing there changes.
//
// The chain is computed by reading the copy's lines (a sequential pass), not stored per line: combining runs once per chat, at first run, and keeping a third
// chain in every index record would change the on-disk format for a one-time use. A copy whose lines are not all held (evicted) simply cannot be compared:
// the chat stays `checking`.
import { createHash } from 'node:crypto';

/**
 * The rule version. A claim's `combine.rule` must equal this for the claim to be compared at all; a claim under any other rule (older, newer, unknown) is
 * ignored by `decide` and stays `checking` or raw, never absorbed. BUMP IT whenever the deny-list, the seed or the step changes.
 */
export const COMBINE_RULE = 1;

/**
 * Line types that do NOT count. Each is (a) something a person never sees drawn in a chat and (b) appended by a device on its own when a chat is opened, run or
 * closed there, so two otherwise identical copies differ in it. The first group is exactly the "bookkeeping tail" the Phase 0 report T21 (finding 6A) measured
 * on real copies of the same chats on two computers (design 5.3); the second group is what the independent review's table adds.
 *   observed in real second-device tails: last-prompt, cost-state, mode, permission-mode, session-owner, atis-latch, tools-used, api-request*, bridge-session,
 *     file-history-snapshot (rewind data for the device's own files), queue-operation `dequeue` (the matching `enqueue` COUNTS: it carries a task notice),
 *     ai-title (the automatic title, rewritten when a chat is reopened; the person's own rename is `custom-title`, which COUNTS), pr-link.
 *   also invisible and per-run: progress (tool progress ticks), tag, system/turn_duration (a timing line that always follows assistant lines, which count),
 *     attachment/hook_success (the output of this device's own start-up hooks), native replay-complete (a marker written after replaying history).
 * Everything else counts, in particular: user and assistant lines of every kind, attachment (typed-while-busy prompt, task notices, @mention file content),
 * queue-operation enqueue, custom-title, summary, agent-name, system (compact_boundary, local_command, informational, api_error), native model-switch,
 * background-task, skill-invoked, subagent-usage, the native session header, unreadable and over-size lines, and any type not named here.
 */
const DENY_TYPES: ReadonlySet<string> = new Set([
  'last-prompt', 'cost-state', 'mode', 'permission-mode', 'session-owner', 'atis-latch', 'tools-used', 'bridge-session', 'file-history-snapshot',
  'ai-title', 'pr-link', 'progress', 'tag', 'replay-complete',
]);
/** `api-request` and `api-request-*` (design 5.3's `api-request*`). */
const isApiRequest = (t: string): boolean => t === 'api-request' || t.startsWith('api-request-');
/** Lines over this size are never parsed (they count). Matches store/classify.ts. */
const MAX_PARSE_BYTES = 64 * 1024 * 1024;

/** Does this raw line (bytes through the newline) count in the combine chain? Pure, never throws; anything it cannot read counts. */
export function countsForCombine(line: Uint8Array): boolean {
  if (line.length > MAX_PARSE_BYTES) return true;
  let o: unknown;
  try { o = JSON.parse(Buffer.from(line.buffer, line.byteOffset, line.byteLength).toString('utf8')); } catch { return true; /* unreadable counts: fails toward "two versions" */ }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return true;
  const r = o as Record<string, unknown>;
  const type = typeof r.type === 'string' ? r.type : null;
  if (type === null) return true;   // an object with no type (the native session header, an unknown shape) counts
  if (DENY_TYPES.has(type) || isApiRequest(type)) return false;
  if (type === 'queue-operation' && r.operation === 'dequeue') return false;
  if (type === 'system' && r.subtype === 'turn_duration') return false;
  if (type === 'attachment' && (r.attachment as { type?: unknown } | null | undefined)?.type === 'hook_success') return false;
  return true;
}

/** c[0] for one chat. Same on every device (it depends only on the chat id and the rule), and domain-separated from every other hash in the Mesh. */
export function combineSeed(chatId: string): string {
  return createHash('sha256').update(`youcoded-mesh/v1/combine-chain/${COMBINE_RULE}\0`).update(chatId, 'utf8').digest('hex');
}
export const combineStep = (prev: string, line: Uint8Array): string => createHash('sha256').update(Buffer.from(prev, 'hex')).update(line).digest('hex');

/** What the scan needs from a store: how many lines the copy has and a range of them. `'evicted'` = the bodies are not here. */
export interface LineSource {
  lines(): Promise<number>;
  read(from: number, to: number): Promise<Buffer[] | 'evicted'>;
}

export interface CombineScan {
  /** counted lines in the whole copy */
  lines: number;
  /** chain value after all of them */
  hash: string;
  /** chain value after n counted lines, for each n asked for (null when the copy has fewer) */
  at: Map<number, string | null>;
}

/**
 * One sequential pass over a copy: its combine head, and the chain value at each of `wanted` counts. Returns null when some line body is not held here
 * (evicted): nothing can be signed about a copy that cannot be read in full. Lines are read in batches, so a 300 MB chat never sits in memory.
 */
export async function scanCombine(chatId: string, src: LineSource, wanted: readonly number[] = [], batch = 512): Promise<CombineScan | null> {
  const total = await src.lines();
  const want = new Set(wanted);
  const at = new Map<number, string | null>();
  let h = combineSeed(chatId); let counted = 0;
  if (want.has(0)) at.set(0, h);
  for (let from = 0; from < total; from += batch) {
    const rows = await src.read(from, Math.min(total, from + batch));
    if (rows === 'evicted') return null;
    for (const line of rows) {
      if (!countsForCombine(line)) continue;
      h = combineStep(h, line); counted++;
      if (want.has(counted)) at.set(counted, h);
    }
  }
  for (const n of want) if (!at.has(n)) at.set(n, null);
  return { lines: counted, hash: h, at };
}

/** The `combine` to put on a claim for a copy, or null when the copy cannot be read in full (the claim is then written without one and is compared by the raw chain). */
export async function combineHeadFor(chatId: string, src: LineSource): Promise<{ rule: number; lines: number; hash: string } | null> {
  const s = await scanCombine(chatId, src);
  return s ? { rule: COMBINE_RULE, lines: s.lines, hash: s.hash } : null;
}

/**
 * The chain value after the first `n` COUNTED lines of a copy, reading only as far as that, plus how many raw lines that took (so a caller can later check
 * cheaply, by the store's raw hash at that line, that the part it read has not changed). `value` is null when the copy has fewer counted lines;
 * the whole result is null when some body is not held (evicted). WHY it exists: the chat list confirms an absorbed copy against the winner's OWN lines; it must not rescan
 * the whole winner every time the winner grows.
 */
export async function scanPrefix(chatId: string, src: LineSource, n: number, batch = 512): Promise<{ value: string | null; rawLines: number } | null> {
  const total = await src.lines();
  let h = combineSeed(chatId); let counted = 0;
  if (n === 0) return { value: h, rawLines: 0 };
  for (let from = 0; from < total; from += batch) {
    const rows = await src.read(from, Math.min(total, from + batch));
    if (rows === 'evicted') return null;
    for (let i = 0; i < rows.length; i++) {
      if (!countsForCombine(rows[i])) continue;
      h = combineStep(h, rows[i]); counted++;
      if (counted === n) return { value: h, rawLines: from + i + 1 };
    }
  }
  return { value: null, rawLines: total };
}
