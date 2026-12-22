import * as fs from 'node:fs';
import { analyseLine } from './classify';
import type { ChatStore } from './store';

/**
 * A message the person typed while Claude was still working: Claude Code records it ONLY as an `attachment` line of type `queued_command` (mode prompt), which the store's own
 * conversation chain does not count (transcript-watcher.ts shows it as a user message). WHY counted here (review of run 14): a copy that lacks one has lost something the person wrote.
 */
function isQueuedPrompt(line: Uint8Array): boolean {
  if (line.length > 4 << 20 || !Buffer.from(line.buffer, line.byteOffset, line.byteLength).includes('queued_command')) return false;
  try { const o = JSON.parse(Buffer.from(line.buffer, line.byteOffset, line.byteLength).toString('utf8')) as { type?: unknown; attachment?: { type?: unknown; commandMode?: unknown } }; return o?.type === 'attachment' && o.attachment?.type === 'queued_command' && o.attachment.commandMode === 'prompt'; }
  catch { return false; /* benign: a line that is not JSON is not a queued prompt (the store's own rules keep such lines as conversation) */ }
}
/** Queued prompts among the first `lines` lines of a stored version (0 when part of it has been evicted: nothing can be said, so nothing is claimed). */
export async function queuedPromptsInStore(store: ChatStore, version: Buffer, lines: number): Promise<number> {
  let n = 0;
  for (let from = 0; from < lines; from += 512) {
    const batch = await store.read(version, 0, from, Math.min(lines, from + 512));
    if (batch === 'evicted') return 0;
    for (const l of batch) if (isQueuedPrompt(l)) n++;
  }
  return n;
}

/**
 * Whole lines of a transcript file that are real conversation (a person's message, including one typed while Claude was working, or Claude's reply), read only.
 * WHY (run 14): the audit and the move's "is this copy behind the file" check counted EVERY line, so a single trailing bookkeeping line
 * (cost-state, last-prompt, a duration note) that one device had and the other lacked read as a difference, and flipped sides after a restart.
 * No message was ever missing. 0 when the file is gone or unreadable (then nothing is judged behind).
 */
export async function messageLinesOf(file: string, runtime: 'claude-code' = 'claude-code'): Promise<number> {
  let n = 0; let rest: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of fs.createReadStream(file)) {
      const b = Buffer.concat([rest, chunk as Buffer]); let from = 0;
      for (let i = b.indexOf(10, from); i >= 0; i = b.indexOf(10, from)) { if ((analyseLine(runtime, b.subarray(from, i + 1)).conversation || isQueuedPrompt(b.subarray(from, i + 1)))) n++; from = i + 1; }
      rest = b.subarray(from);
    }
  } catch { return 0; /* benign: an unreadable or missing file shows nothing missing; the older rule applies */ }
  return n;
}

/**
 * How many of the person's prompts a transcript file holds MORE THAN ONCE: the same line id twice, or the same text right after the same earlier line (a prompt written twice, once by Claude Code and once by a move,
 * a seal or a re-send). A person who types the same words again later is not counted (the earlier line differs). 0 when the file is gone or unreadable.
 * WHY (two-computer run 19): the audit compared counts and hashes between devices, so a duplicate on ONE side that the other side did not have was reported as a match only if the counts happened to agree, and it never looked inside a
 * single file at all. `last-prompt` lines and tool results are not prompts and are ignored (a `last-prompt` line repeats the text of the prompt it follows, which looked like a duplicate by eye).
 */
export async function repeatedPromptsOf(file: string): Promise<number> {
  const seen = new Set<string>(); let dup = 0; let rest: Buffer = Buffer.alloc(0);
  const look = (line: Buffer): void => {
    if (line.length > 4 << 20 || !line.includes('"user"')) return;
    let o: { type?: unknown; uuid?: unknown; parentUuid?: unknown; message?: { content?: unknown } };
    try { o = JSON.parse(line.toString('utf8')); } catch { return; /* benign: a line that is not JSON is not a prompt */ }
    if (o?.type !== 'user') return;
    const c = o.message?.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) && c.every((b) => (b as { type?: unknown })?.type === 'text') ? c.map((b) => String((b as { text?: unknown }).text ?? '')).join('') : null;
    if (text === null || text === '') return;   // a tool result or an empty line: not something the person typed
    const keys = [typeof o.uuid === 'string' ? `id:${o.uuid}` : '', `after:${String(o.parentUuid ?? '')}:${text}`].filter(Boolean);
    if (keys.some((k) => seen.has(k))) dup++;
    for (const k of keys) seen.add(k);
  };
  try {
    for await (const chunk of fs.createReadStream(file)) {
      const b = Buffer.concat([rest, chunk as Buffer]); let from = 0;
      for (let i = b.indexOf(10, from); i >= 0; i = b.indexOf(10, from)) { look(b.subarray(from, i)); from = i + 1; }
      rest = b.subarray(from);
    }
  } catch { return 0; /* benign: an unreadable or missing file shows nothing */ }
  return dup;
}

/**
 * The last line in [from, to) that finishes a Claude Code reply, read from the lines themselves whether or not the store has CONFIRMED it; null when there is none, 'evicted' when the lines cannot be read.
 * WHY (two-computer run 19c, a turn lost): the store confirms a reply only once a LATER line shows it is complete (the turn-time line, or the next message). A move keeps the lines up to the reply itself, so on the
 * device that received the chat the last reply stays unconfirmed until the person writes again; moving on before that read the chat as ending one turn earlier and dropped the person's last message and its reply.
 * ONLY for a range already known to be complete (a sealed head, or what the current host was handed when it took over): on lines still being written, the newest block may not be the reply's last.
 */
export async function lastReplyLine(store: ChatStore, version: Buffer, from: number, to: number, runtime: 'claude-code' | 'native' = 'claude-code'): Promise<number | null | 'evicted'> {
  if (runtime !== 'claude-code' || to <= from) return null;   // (a native turn's end is confirmed by its own line)
  // WHY from the END backwards: the last reply is almost always within a few lines of `to`; reading forwards went through the whole chat first (about a second for 60 MB)
  for (let b = to; b > from; b -= 512) {
    const a = Math.max(from, b - 512);
    const batch = await store.read(version, 0, a, b);
    if (batch === 'evicted') return 'evicted';
    for (let i = batch.length - 1; i >= 0; i--) if (analyseLine(runtime, batch[i]).endLooking) return a + i;
  }
  return null;
}

/**
 * How far a stored copy is made of FINISHED turns, as a count of lines: all of them when nothing was said after the last finished reply (bookkeeping such as the turn-time line does not count), else through that reply.
 * The chat summary's `replyEndLines`: "there are lines past this" means a turn was left open.
 * WHY it exists: the number of replies was saved there, so nearly every chat read as cut off mid-reply.
 */
export async function finishedThroughOf(store: ChatStore, version: Buffer, lines: number, runtime: 'claude-code' | 'native' = 'claude-code'): Promise<number> {
  const ends = (await store.replyEnds(version)).confirmed;
  let done = ends.length ? Math.min(lines, Math.max(...ends) + 1) : 0;
  let open = false;
  for (let a = done; a < lines; a += 512) {
    const batch = await store.read(version, 0, a, Math.min(lines, a + 512));
    if (batch === 'evicted') return lines;   // (what cannot be read is not reported as an open turn)
    for (let i = 0; i < batch.length; i++) {
      const info = analyseLine(runtime, batch[i]);
      if (info.endLooking || info.nativeEnd || info.interrupt) { done = a + i + 1; open = false; }
      else if (info.conversation) open = true;
    }
  }
  return open ? done : lines;
}

/**
 * Where a STOPPED turn ends in lines [from, to) of a stored version, or null. A stopped turn is the person's prompt, Claude's cut-off reply (maybe nothing) and the interrupt line Claude Code writes when Stop is pressed: the
 * last conversation line in the range is that interrupt. The store cannot confirm such a reply end (nothing follows it), yet it is the end of a turn the person has seen and stopped. Returns the 0-based position of the interrupt line.
 * WHY (Destin, Dec 17: a stopped message stays in the chat after a move): a move's point is the last CONFIRMED reply end, which dropped this turn; the point now reaches through it.
 */
export async function stoppedTurnEnd(store: ChatStore, version: Buffer, from: number, to: number, runtime: 'claude-code' | 'native' = 'claude-code'): Promise<number | null> {
  if (runtime !== 'claude-code' || to <= from) return null;
  let last: number | null = null; let sawPrompt = false; let lastIsInterrupt = false;
  for (let a = from; a < to; a += 512) {
    const batch = await store.read(version, 0, a, Math.min(to, a + 512));
    if (batch === 'evicted') return null;
    for (let i = 0; i < batch.length; i++) {
      const info = analyseLine(runtime, batch[i]);
      if (!info.conversation) continue;
      last = a + i; lastIsInterrupt = !!info.interrupt; if (info.kind === 'user' && !info.interrupt) sawPrompt = true;
    }
  }
  return last !== null && lastIsInterrupt && sawPrompt ? last : null;
}
