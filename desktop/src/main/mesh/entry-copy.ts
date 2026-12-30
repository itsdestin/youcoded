// "Which stored copy does this mean?", answered in ONE place (move rebuild, after step 5). A device can hold several copies of a chat written by the same device (a
// line that lost, then the line it carried on with), so "the longest" or "the first one by that writer" picks the wrong one. A control entry names its line by a
// count of lines and the chain value there; only a copy that has them is that line.
import { countsForCombine, scanCombine, scanPrefix, type LineSource } from './control/combine-chain';
import type { ParsedEntry } from './control/fold';
import type { ChatStore } from './store';
import { kindOfChatId, writtenByYouCoded } from '../../shared/mesh-chat-kind';

export interface StoredCopy {
  /** Version id, hex. */
  id: string;
  writer: string;
  /** `<device>:<takeover entry>` for the copy a takeover made; null for the copy a device's own chat file is read into. */
  token: string | null;
  /** 0, or which rewrite of the writer's chat file this copy is (chat-feed.ts `feedGeneration`). */
  generation: number;
  local: Buffer;
  lines: number;
  /** The raw chain value at `lines`. */
  hash: string;
}
type Store = Pick<ChatStore, 'head' | 'hashAt' | 'read'>;

/** Longest first; a tie by id, so every device orders the same copies the same way. */
export const byLength = (a: { lines: number; id: string }, b: { lines: number; id: string }): number => b.lines - a.lines || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Remembered per store, so a big chat is not read again on every list: an answer stands while the part of `w` that was compared is unchanged. */
interface Memo { scans: Map<string, { hash: string; counted: number; value: string }>; pairs: Map<string, { x: string; rawLines: number; at: string; ok: boolean; short: boolean }> }
const memos = new WeakMap<object, Memo>();
const seen = new WeakMap<object, Map<string, { at: string; lines: number }>>();
const values = new WeakMap<object, Map<string, string>>();

/** The chain value of a copy at `n` lines. Remembered while the copy's head is unchanged: the chat list asks the same questions every time it is drawn. */
async function valueAt(store: Store, c: { local: Buffer; lines: number; hash: string }, n: number): Promise<string | null> {
  if (n === c.lines && c.hash) return c.hash;
  const m = values.get(store) ?? (values.set(store, new Map()), values.get(store) as Map<string, string>);
  const key = `${c.local.toString('hex')}|${c.hash}|${n}`;
  const have = m.get(key);
  if (have !== undefined) return have;
  const v = await store.hashAt(c.local, 0, n);
  if (v !== null) m.set(key, v);
  return v;
}

/** Line types that are neither a message, a reply or part of one, nor a tool call or its result. A type not named here counts. */
const HOUSEKEEPING: ReadonlySet<string> = new Set(['custom-title', 'agent-name', 'summary', 'turn-complete', 'subagent-usage', 'model-switch', 'agy-set', 'agy-ignore', 'data-flow-records']);
/** What Claude Code notes about a reply's end, and attaches to tell the model about itself. WHY named one by one: an attachment can also be a file or picture a person added, and a kind not named counts. */
const CC_SYSTEM: ReadonlySet<string> = new Set(['stop_hook_summary', 'turn_duration', 'away_summary']);
const CC_CONTEXT = /_reminder$|^hook_|^(prompt_snapshot|environment|model|auto_mode|skill_listing|agent_listing_delta|deferred_tools_delta|mcp_instructions_delta)$/;
/** Would nobody miss this line? Only where a copy ENDS: a copy that goes on past another in such lines alone is not a second version. WHY the deny-list of combine-chain.ts underneath: showing an extra version is acceptable, hiding one is not. */
function leftOver(line: Buffer): boolean {
  if (!countsForCombine(line)) return true;
  try {
    const o = JSON.parse(line.toString('utf8')) as { type?: unknown; subtype?: unknown; attachment?: { type?: unknown } };
    if (o.type === 'system') return CC_SYSTEM.has(o.subtype as string);
    if (o.type === 'attachment') return CC_CONTEXT.test(String(o.attachment?.type));
    return HOUSEKEEPING.has(o.type as string);
  } catch { return false; /* benign: a line that cannot be read counts */ }
}
/** Is this a message, a reply or part of one, a tool call or its result (or a line this build does not know)? */
export const wouldBeMissed = (line: Buffer): boolean => !leftOver(line);

/** How many lines of `x` there are up to its last one that matters. */
async function toLastThatMatters(store: Store, x: StoredCopy): Promise<number> {
  const byCopy = seen.get(store) ?? (seen.set(store, new Map()), seen.get(store) as Map<string, { at: string; lines: number }>);
  const key = x.local.toString('hex');
  const have = byCopy.get(key);
  if (have && have.at === x.hash) return have.lines;
  let n = x.lines;
  while (n > 0) {
    const from = Math.max(0, n - 32);
    const batch = await store.read(x.local, 0, from, n);
    if (batch === 'evicted') return x.lines;
    let i = batch.length;
    while (i > 0 && leftOver(batch[i - 1])) i--;
    n = from + i;
    if (i > 0) break;
  }
  byCopy.set(key, { at: x.hash, lines: n });
  return n;
}
const sourceOf = (store: Store, local: Buffer): LineSource => ({ lines: async () => (await store.head(local)).lines, read: (a, b) => store.read(local, 0, a, b) });

/** Does copy `w` hold every line of copy `x` that matters (in order, from the start)? Judged only from lines THIS device holds: nothing another device SAYS can make it true. Unknown (bodies not here) is false. */
export async function containedIn(store: Store, chatId: string, x: StoredCopy, w: StoredCopy): Promise<boolean> {
  if (x.local.equals(w.local)) return false;
  const lines = await toLastThatMatters(store, x);
  if (lines < x.lines) x = { ...x, lines, hash: (await valueAt(store, x, lines)) ?? '' };
  if (w.lines >= x.lines && (x.lines === 0 || (await valueAt(store, w, x.lines)) === x.hash)) return true;
  // the raw lines differ; the conversation may still be the same (the assistant writes its own bookkeeping lines differently on each device)
  const m = memos.get(store) ?? (memos.set(store, { scans: new Map(), pairs: new Map() }), memos.get(store) as Memo);
  const xKey = x.local.toString('hex');
  let sc = m.scans.get(xKey);
  if (!sc || sc.hash !== x.hash) {
    const part = x.lines;
    const scan = await scanCombine(chatId, { lines: async () => part, read: (a, b) => store.read(x.local, 0, a, b) });
    if (!scan) return false;
    sc = { hash: x.hash, counted: scan.lines, value: scan.hash };
    m.scans.set(xKey, sc);
  }
  if (sc.counted === 0) return false;   // bookkeeping only, and not the same bytes: nothing shows the other copy has it
  const pk = `${xKey}|${w.local.toString('hex')}`;
  const have = m.pairs.get(pk);
  // WHY a "no" for too few lines stands only while `w` has not changed at all: it may be a copy still arriving
  if (have && have.x === x.hash && (have.short ? w.hash === have.at : (await valueAt(store, w, have.rawLines)) === have.at)) return have.ok;
  const got = await scanPrefix(chatId, sourceOf(store, w.local), sc.counted);
  if (!got) return false;
  const ok = got.value === sc.value;
  const short = got.value === null;
  const at = short ? w.hash : await store.hashAt(w.local, 0, got.rawLines);
  if (at !== null) m.pairs.set(pk, { x: x.hash, rawLines: got.rawLines, at, ok, short });
  return ok;
}

/**
 * The stored copy that IS the line a claim or takeover entry names, or undefined when no copy here has that line. Of the copies that have it: the one the takeover
 * itself made, else the longest the named device wrote, else the longest of all; a later rewrite of that device's chat file then wins over it.
 */
export async function copyFor(store: Store, chatId: string, entryId: string, entries: ReadonlyMap<string, ParsedEntry>, copies: readonly StoredCopy[]): Promise<StoredCopy | undefined> {
  const body = entries.get(entryId)?.body;
  if (!body || (body.kind !== 'claim' && body.kind !== 'takeover')) return undefined;
  const host = body.kind === 'claim' ? body.host : body.to;
  const point = body.kind === 'claim' ? body.head : { lines: body.atLines, hash: body.atHash };
  const has = async (c: StoredCopy): Promise<boolean> => c.lines >= point.lines && (point.lines === 0 || (await valueAt(store, c, point.lines)) === point.hash);
  const holders: StoredCopy[] = [];
  for (const c of [...copies].sort(byLength)) if (await has(c)) holders.push(c);
  const token = `${host}:${entryId}`;
  let found = holders.find((c) => c.token === token);
  found ??= holders.find((c) => c.writer === host);
  found ??= holders[0];
  // WHY a later rewrite of the device's chat file wins although it may not have the entry's line: the feed reads a rewritten file into a new copy and writes there
  // from then on (two-computer run 11: the takeover's own copy was the shorter, older one and the chat resumed without the newest turns).
  // WHY only one KNOWN to be later: a long rewrite from before the line was written would otherwise stand in for it
  const rewrite = copies.filter((c) => c.writer === host && c.generation > 0).sort((a, b) => b.generation - a.generation)[0];
  if (!rewrite || !found || rewrite.lines <= found.lines) return found;
  // the device's own file is read into one rewrite after another, so a higher number is later
  if (found.writer === host && found.token === null && rewrite.generation > found.generation) return rewrite;
  // otherwise: it was made from a file that already had the line, so it has the line's last row
  return (await hasLastRow(store, chatId, rewrite, found, point.lines)) ? rewrite : found;
}

/** The row types that carry what was said, for the lines the app writes itself and for Claude Code's. */
const SAID = { ours: ['user-message', 'assistant-text'], cc: ['user', 'assistant'] };
const rows = new WeakMap<object, Map<string, boolean>>();
/** Something a person or the assistant said, under its own id. WHY so strict: bookkeeping rows (mode, title, agent name) have none and an old file holds identical ones. */
function saidRow(types: readonly string[], line: Buffer): boolean {
  if (!countsForCombine(line)) return false;
  try { const o = JSON.parse(line.toString('utf8')) as { type?: unknown; uuid?: unknown }; return types.includes(o.type as string) && typeof o.uuid === 'string'; }
  catch { return false; }
}
/** Is the last conversation row of `from`'s first `lines` lines anywhere in `copy`? Searched from the end, where it usually is. */
async function hasLastRow(store: Store, chatId: string, copy: StoredCopy, from: StoredCopy, lines: number): Promise<boolean> {
  if (lines === 0) return true;
  const m = rows.get(store) ?? (rows.set(store, new Map()), rows.get(store) as Map<string, boolean>);
  const key = `${copy.local.toString('hex')}|${copy.hash}|${from.local.toString('hex')}|${from.hash}|${lines}`;
  const have = m.get(key);
  if (have !== undefined) return have;
  let want: Buffer | undefined;
  const types = writtenByYouCoded(kindOfChatId(chatId)) ? SAID.ours : SAID.cc;
  for (let end = lines; end > 0 && !want; end -= 32) {
    const batch = await store.read(from.local, 0, Math.max(0, end - 32), end);
    if (batch === 'evicted') return false;
    want = [...batch].reverse().find((l) => saidRow(types, l));
  }
  if (!want) return false;
  const row = want;
  let found = false;
  for (let end = copy.lines; end > 0 && !found; end -= 512) {
    const batch = await store.read(copy.local, 0, Math.max(0, end - 512), end);
    if (batch === 'evicted') return false;
    found = batch.some((l) => l.equals(row));
  }
  m.set(key, found);
  return found;
}

/** For a chat whose device was removed: the longest copy that holds all of `from`. WHY: the removed device can hand over nothing more, so a copy that carries its lines on (the same device paired again) IS the chat. */
export async function carriedForward(store: Store, chatId: string, from: StoredCopy, copies: readonly StoredCopy[]): Promise<StoredCopy> {
  for (const c of [...copies].sort(byLength)) if (c.lines > from.lines && (await containedIn(store, chatId, from, c))) return c;
  return from;
}
