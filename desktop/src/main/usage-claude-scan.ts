// Claude Code's usage, read from the records it keeps itself (approved: usage-stats questions, Q-3), so work done
// in a terminal counts too. Only what was added since the last look is read.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { dayKey, dayStart, KEPT_DAYS, type UsageLedger } from './usage-store';
import { isPlaceholderModelId } from '../shared/model-ids';

interface Marks {
  /** Per record file: how far it has been read. */
  files: Record<string, { offset: number; size: number }>;
  /** Requests already counted, by the day they were made: id → output tokens counted so far. */
  seen: Record<string, Record<string, number>>;
}

const CHUNK = 256 * 1024;
const NEWLINE = 10;

async function recordFiles(dir: string, depth = 0): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return []; // benign: Claude Code never used here, or a folder that went away mid-walk
  }
  const out: string[] = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    // projects/<folder>/<chat>.jsonl, and helpers' files under <chat>/subagents/.
    if (e.isDirectory()) { if (depth < 5) out.push(...await recordFiles(full, depth + 1)); }
    else if (e.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

function countLine(
  text: string, ledger: UsageLedger, marks: Marks, counted: Map<string, string>, oldest: number,
): void {
  let line: any;
  try { line = JSON.parse(text); } catch { return; }
  const message = line?.message;
  const usage = message?.usage;
  if (line?.type !== 'assistant' || !usage || typeof message.id !== 'string') return;
  const model = typeof message.model === 'string' ? message.model : '';
  if (!model || isPlaceholderModelId(model)) return;
  const at = Date.parse(line.timestamp);
  if (!Number.isFinite(at) || at < oldest) return;

  const cr = count(usage.cache_read_input_tokens);
  const cw = count(usage.cache_creation_input_tokens);
  const input = count(usage.input_tokens) + cr + cw;
  const output = count(usage.output_tokens);
  if (input + output === 0) return;

  // WHY: Claude Code writes one line per part of a reply, each repeating the whole request's usage, and a resumed
  // chat copies old lines into a new file. A request counts once; a later line may only raise its output.
  const id = crypto.createHash('sha1').update(`${message.id}:${line.requestId ?? ''}`).digest('base64url').slice(0, 14);
  const day = counted.get(id) ?? dayKey(at);
  const already = marks.seen[day]?.[id];
  const base = { provider: 'claude-code' as const, model, at };
  if (already === undefined) {
    ledger.add({ ...base, inputTokens: input, outputTokens: output, cacheReadTokens: cr, cacheCreationTokens: cw });
  } else if (output > already) {
    ledger.add({ ...base, inputTokens: 0, outputTokens: output - already, cacheReadTokens: 0, cacheCreationTokens: 0 });
  } else {
    return;
  }
  (marks.seen[day] ??= {})[id] = output;
  counted.set(id, day);
}

/** Read `file` from `from`, a chunk at a time, handing whole lines on. `read` is told how far the whole lines
 *  reach after each chunk, in the same tick as their lines, so a saved total always matches its position. */
async function readFrom(
  file: string, from: number, line: (text: string) => void, read: (offset: number) => void,
): Promise<void> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let carry: Buffer[] = [];
    let position = from;
    let done = from;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, CHUNK, position);
      if (!bytesRead) return;
      const chunk = buf.subarray(0, bytesRead);
      let start = 0;
      for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
        const piece = chunk.subarray(start, end);
        const whole = carry.length ? Buffer.concat([...carry, piece]) : piece;
        carry = [];
        // Most bytes are pasted files and tool results; only a line naming usage is worth decoding.
        if (whole.includes('"usage"')) line(whole.toString('utf8'));
        start = end + 1;
        done = position + start;
      }
      if (start < bytesRead) carry.push(Buffer.from(chunk.subarray(start)));
      position += bytesRead;
      read(done);
    }
  } finally {
    await handle.close();
  }
}

export async function scanClaudeRecords(projectsDir: string, ledger: UsageLedger, now: number = Date.now()): Promise<void> {
  await ledger.ready();
  const marks = (ledger.marks as Marks | undefined) ?? { files: {}, seen: {} };
  ledger.setMarks(marks);
  const oldest = dayStart(now, KEPT_DAYS - 1);
  for (const day of Object.keys(marks.seen)) if (day < dayKey(oldest)) delete marks.seen[day];
  const counted = new Map<string, string>();
  for (const [day, ids] of Object.entries(marks.seen)) for (const id of Object.keys(ids)) counted.set(id, day);

  const present = new Set<string>();
  for (const file of await recordFiles(projectsDir)) {
    const rel = path.relative(projectsDir, file);
    try {
      const stat = await fs.promises.stat(file);
      if (stat.mtimeMs < oldest) continue;
      present.add(rel);
      const mark = marks.files[rel];
      if (mark && mark.size === stat.size) continue;
      // Shorter than before means rewritten: read it again from the top; counted requests are skipped.
      const from = mark && stat.size > mark.size ? mark.offset : 0;
      await readFrom(file, from,
        (text) => countLine(text, ledger, marks, counted, oldest),
        (offset) => {
          // An unfinished last line leaves `offset` short of `size`; it is read once it is complete.
          marks.files[rel] = { offset, size: offset };
          ledger.setMarks(marks);
        });
    } catch {
      continue; // benign: removed or unreadable right now; the next look tries again
    }
  }
  for (const rel of Object.keys(marks.files)) if (!present.has(rel)) delete marks.files[rel];
  ledger.setMarks(marks);
}
