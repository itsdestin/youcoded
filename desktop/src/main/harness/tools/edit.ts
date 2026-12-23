import * as fs from 'fs';
import * as path from 'path';
import { Worker } from 'worker_threads';
import { z } from 'zod';
import { structuredPatch } from 'diff';
import { defineTool } from './registry';
import { canonicalize, resolveP } from './guards';
import { fingerprintOf } from './file-fingerprint';
import { withPathLock } from './path-lock';
import { officeOverwriteRefusal } from '../office-text';
import { log } from '../../logger';
import type { DiffJob } from './diff-worker';
import type { ToolContext, ToolResultPayload } from './types';
import type { StructuredPatchHunk } from '../../../shared/types';

/** No lines, so nothing is counted; the card shows the call's own text and says it was a large change. */
export const LARGE_CHANGE: StructuredPatchHunk = { oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: [], tooLarge: true };

/** Cheap enough to hold the main process for (about 50 ms); past it a worker compares. */
const INLINE = { changed: 600, compared: 200_000 };
const WORKER_TIMEOUT_MS = 15_000;

export interface DiffWorkerLike {
  once(event: 'message' | 'error' | 'exit', cb: (value: any) => void): unknown;
  terminate(): unknown;
}
/** The compiled worker sits beside this file. */
const spawnDiffWorker = (job: DiffJob): DiffWorkerLike => new Worker(path.join(__dirname, 'diff-worker.js'), { workerData: job });

/** The changed lines of an edit. Off the main thread when large: comparing 5,000 rewritten lines takes seconds
 *  and froze the whole app. A comparison that does not finish, or is stopped, is reported as a large change. */
export function diffHunks(oldText: string, newText: string, filePath: string, spawn = spawnDiffWorker, signal?: AbortSignal): Promise<StructuredPatchHunk[]> {
  const quick = toHunksWithin(oldText, newText, filePath, INLINE);
  if (quick) return Promise.resolve(quick);
  if (signal?.aborted) return Promise.resolve([LARGE_CHANGE]);
  return new Promise((resolve) => {
    let worker: DiffWorkerLike | undefined;
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const stopped = () => finish([LARGE_CHANGE]);
    const finish = (hunks: StructuredPatchHunk[], failure?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stopped);
      if (failure) log('WARN', 'Diff', 'comparison did not finish; shown as a large change', { failure });
      void worker?.terminate();
      resolve(hunks);
    };
    try {
      worker = spawn({ oldText, newText, filePath });
    } catch (e) {
      finish([LARGE_CHANGE], String(e));
      return;
    }
    timer = setTimeout(() => finish([LARGE_CHANGE], 'timed out'), WORKER_TIMEOUT_MS);
    signal?.addEventListener('abort', stopped, { once: true });
    worker.once('message', (hunks) => finish(hunks));
    worker.once('error', (e) => finish([LARGE_CHANGE], String(e)));
    worker.once('exit', () => finish([LARGE_CHANGE], 'stopped without an answer'));
  });
}

/** The same, or null past either limit: big unlike files take minutes, and long
 *  runs of equal lines cost much with few changes. */
export function toHunksWithin(oldText: string, newText: string, filePath: string, limits: { changed: number; compared: number }): StructuredPatchHunk[] | null {
  let left = limits.compared;
  const over = new Error('over the limit');
  const comparator = (a: string, b: string): boolean => { if (left-- <= 0) throw over; return a === b; };
  // The library honours `comparator` for lines too, though its types say only lists (agy-tool-cards.test.tsx pins it).
  const options = { maxEditLength: limits.changed, comparator };
  try {
    const patch = structuredPatch(filePath, filePath, oldText, newText, undefined, undefined, options);
    return patch ? plainHunks(patch.hunks) : null;
  } catch (error) {
    if (error === over) return null;
    throw error;
  }
}

function plainHunks(hunks: StructuredPatchHunk[]): StructuredPatchHunk[] {
  return hunks.map((h) => ({
    oldStart: h.oldStart,
    oldLines: h.oldLines,
    newStart: h.newStart,
    newLines: h.newLines,
    lines: h.lines,
  }));
}

/** Preserve the original line endings and BOM. Write's overwrite uses the same rule. */
export function preserveFormat(original: string, edited: string): string {
  const hasBom = original.charCodeAt(0) === 0xfeff;
  // By majority: one stray CRLF must not turn every line of a Unix file into CRLF.
  const pairs = original.split('\r\n').length - 1;
  const crlf = pairs > original.split('\n').length - 1 - pairs;
  let out = edited;
  // A CRLF file stays uniformly CRLF: normalize to LF first, then expand, so a
  // new_string carrying \r\n cannot leave mixed endings.
  if (crlf) out = out.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  if (hasBom && out.charCodeAt(0) !== 0xfeff) out = '﻿' + out;
  return out;
}

/** Keeps what is about to be replaced, so the person can put it back. A failure never stops the write. */
export async function keepBefore(ctx: ToolContext, abs: string, before: Buffer, after: string): Promise<void> {
  if (!ctx.services?.fileVersions || before.equals(Buffer.from(after, 'utf8'))) return;
  await ctx.services.fileVersions.keep(abs, before, ctx.sessionId)
    .catch((e) => log('WARN', 'FileVersions', 'keeping a copy failed', { error: String(e) }));
}

// ── Normalised fallback for "old_string not found" ────────────────────────
// Small models loop on "not found" over curly quotes, Unicode dashes, NBSPs or
// trailing spaces. Both sides are folded the same way; a match counts only if it
// is the ONLY one (overlaps counted), and maps back to the exact original span.
const FOLD: Record<string, string> = {
  '‘': "'", '’': "'", '‚': "'", '‛': "'", '′': "'",
  '“': '"', '”': '"', '„': '"', '‟': '"', '″': '"',
  '‐': '-', '‑': '-', '‒': '-', '–': '-', '—': '-', '―': '-', '−': '-',
  ' ': ' ', ' ': ' ', ' ': ' ',
};
/** Above this the fallback is skipped: the fold runs on the main process once per
 *  failed Edit (~5 ms per MB). */
export const MAX_FOLD_CHARS = 2_000_000;
const isLineSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0xa0 || c === 0x2007 || c === 0x202f;

/** Folds `text`, recording each folded character's original index. Spaces before a
 *  newline are dropped; at end of text only when `dropAtEnd` (an old_string often
 *  ends mid-line). Slices and a typed array keep it cheap. */
function foldForMatch(text: string, dropAtEnd: boolean): { text: string; at: Int32Array } {
  const n = text.length;
  const at = new Int32Array(n);
  const parts: string[] = [];
  let kept = 0;       // folded characters so far
  let from = 0;       // start of the unchanged stretch not yet copied
  const cut = (end: number) => { if (end > from) parts.push(text.slice(from, end)); };
  const keep = (k: number) => {   // every FOLD key is >= U+00A0, and one character folds to one
    const r = text.charCodeAt(k) >= 0xa0 ? FOLD[text[k]] : undefined;
    if (r !== undefined) { cut(k); parts.push(r); from = k + 1; }
    at[kept++] = k;
  };
  let i = 0;
  while (i < n) {
    if (isLineSpace(text.charCodeAt(i))) {
      let j = i;
      while (j < n && isLineSpace(text.charCodeAt(j))) j++;
      const atLineEnd = j < n ? text.charCodeAt(j) === 0x0a : dropAtEnd;
      if (atLineEnd) { cut(i); from = j; } else for (let k = i; k < j; k++) keep(k);
      i = j;
      continue;
    }
    keep(i++);
  }
  cut(n);
  return { text: parts.join(''), at: at.subarray(0, kept) };
}

/** The original [start, end) of the ONE place `oldString` matches `body` after
 *  folding, or null when it matches nowhere, in more than one place, or the
 *  file is over MAX_FOLD_CHARS. */
function findNormalisedSpan(body: string, oldString: string): { start: number; end: number } | null {
  if (body.length > MAX_FOLD_CHARS) return null;
  const needle = foldForMatch(oldString, false).text;
  if (!needle) return null;
  const hay = foldForMatch(body, true);
  const first = hay.text.indexOf(needle);
  if (first === -1 || hay.text.indexOf(needle, first + 1) !== -1) return null;
  return { start: hay.at[first], end: hay.at[first + needle.length - 1] + 1 };
}

/** Tells the model the file's characters differ from what it typed. */
const NORMALISED_MATCH_NOTE =
  'Note: old_string did not match exactly. It was matched after treating curly quotes, Unicode dashes and '
  + 'non-breaking spaces as plain ones and ignoring spaces at line ends, so the file\'s real characters differ '
  + 'from what you typed. new_string was inserted exactly as you wrote it.';

// Declared outside defineTool so editLocked can be typed from it.
const EDIT_INPUT = z.object({
  file_path: z.string().describe('Absolute or workspace-relative path of the file to edit'),
  // min(1): an empty old_string with replace_all inserts new_string between every
  // character and destroys the file.
  old_string: z.string().min(1, 'old_string must not be empty; use Write to create or replace a whole file').describe(
    'The exact text to replace. Must match exactly once in the file (or pass replace_all). '
    + 'Do NOT include the line-number prefix that Read prints (the number and the tab after it) — '
    + 'copy only the text after the tab. Keep it minimal: usually 1-3 lines, just enough to be unique.',
  ),
  new_string: z.string().describe('The replacement text (inserted literally, whitespace preserved)'),
  replace_all: z.boolean().optional().describe('Replace every occurrence instead of requiring a unique match'),
}).strict(); // .strict(): an unknown parameter is an error the model can fix, never silently dropped

export const EditTool = defineTool({
  name: 'Edit',
  // The description names what satisfies the read gate (and that `cat` does not):
  // its state is invisible, so models guess wrong at why an Edit was refused.
  description:
    'Replace an exact string in a file. old_string must match exactly once (or pass replace_all). '
    + 'This file must have been Read or Written by you in this session first, and not have changed on '
    + 'disk since — those tools record the file\'s contents, which is what detects a stale edit. '
    + 'Viewing the file another way (cat, grep) does not count: it records nothing.',
  // Compact form for small local models.
  shortDescription: 'Replace an exact string in a file with new text.',
  inputSchema: EDIT_INPUT,
  permissionSubject: (a) => a.file_path,
  refuseBeforeAsking: async (a, ctx) => (await officeRefusal(a.file_path, ctx.cwd))
    ?? (ctx.readRegistry.has(canonicalize(a.file_path, ctx.cwd)) ? null : unreadEdit(a.file_path)),
  async execute(args, ctx) {
    // Serialised per file: the async read-check-write would race (path-lock.ts).
    return withPathLock(canonicalize(args.file_path, ctx.cwd), () => editLocked(args, ctx));
  },
});

/** The read-before-edit refusal. */
function unreadEdit(filePath: string): string {
  // Name the tools that satisfy the gate, and that it resets on resume, or a
  // model that did Read the file argues instead of re-reading.
  return `Edit rejected: ${filePath} has not been Read or Written by you in this session `
    + '(this also happens after a session resume — earlier reads are forgotten). '
    + 'Read it first (a cat/grep does not count — the Read tool records the file\'s contents, '
    + 'which is what detects a later change), then retry.';
}

async function officeRefusal(filePath: string, cwd: string): Promise<string | null> {
  const office = await officeOverwriteRefusal(resolveP(filePath, cwd));
  return office ? `Edit rejected: ${filePath} ${office}` : null;
}

/** The Edit tool's body, run under the per-path lock. */
async function editLocked(args: z.infer<typeof EDIT_INPUT>, ctx: ToolContext): Promise<ToolResultPayload> {
    const abs = resolveP(args.file_path, ctx.cwd);
    const canonical = canonicalize(args.file_path, ctx.cwd);
    const office = await officeRefusal(args.file_path, ctx.cwd);
    if (office) return { text: office, isError: true };
    // Read-before-edit gate: the single rule that prevents blind overwrites.
    const readFingerprint = ctx.readRegistry.get(canonical);
    if (readFingerprint === undefined) return { text: unreadEdit(args.file_path), isError: true };
    // Fingerprint the raw bytes before decoding, as Read does (file-fingerprint.ts).
    const originalBuf = await fs.promises.readFile(abs); // off the main thread (C4)
    if (fingerprintOf(originalBuf) !== readFingerprint) {
      return {
        text: `Edit rejected: ${args.file_path} changed on disk since you last Read or Wrote it `
          + '(its contents no longer match what you read), so your old_string may be stale. '
          + 'Read it again, then retry.',
        isError: true,
      };
    }
    // Decoding non-UTF-8 as UTF-8 turns every bad byte into U+FFFD and we write it
    // back, destroying characters file-wide. Refuse instead.
    let original: string;
    try {
      original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(originalBuf);
    } catch {
      return {
        text: `Edit rejected: ${args.file_path} is not valid UTF-8 text (it looks like Latin-1, Windows-1252 or another legacy encoding), `
          + 'and editing it would corrupt its non-UTF-8 bytes. The file was left unchanged. Convert it to UTF-8 or change it with a shell command that preserves its bytes.',
        isError: true,
      };
    }
    // Strip a BOM for matching so old_string anchors don't mysteriously miss at byte 0.
    const body = original.charCodeAt(0) === 0xfeff ? original.slice(1) : original;
    // Match in LF space: Read shows no \r, so a multi-line old_string would never
    // match a CRLF file. preserveFormat restores endings and BOM. A mixed-endings
    // file may keep LF in the edited region.
    const lfBody = body.replace(/\r\n/g, '\n');
    const count = lfBody.split(args.old_string).length - 1;
    if (count === 0) {
      // One normalised retry, never for replace_all.
      const span = args.replace_all ? null : findNormalisedSpan(lfBody, args.old_string);
      if (!span)
        return {
          text: 'Edit failed: old_string not found. Re-Read the file and copy the exact text, including whitespace.',
          isError: true,
        };
      // Only the original span is replaced; new_string goes in as written.
      const edited = lfBody.slice(0, span.start) + args.new_string + lfBody.slice(span.end);
      if (edited === lfBody) return nothingChanged(args.file_path);
      const final = preserveFormat(original, edited);
      await keepBefore(ctx, abs, originalBuf, final);
      await fs.promises.writeFile(abs, final);
      ctx.readRegistry.set(canonical, fingerprintOf(final)); // our own write stays "read"
      return { text: `Edited ${args.file_path}. ${NORMALISED_MATCH_NOTE}`, structuredPatch: await diffHunks(lfBody, edited, args.file_path, undefined, ctx.signal) };
    }
    if (count > 1 && !args.replace_all) {
      return {
        text: `Edit failed: old_string matches ${count} times. Add surrounding context to make it unique, or pass replace_all: true.`,
        isError: true,
      };
    }
    // Function replacer (and split/join): String.replace would expand `$&`/`$1` in
    // new_string and corrupt it.
    const edited = args.replace_all
      ? lfBody.split(args.old_string).join(args.new_string)
      : lfBody.replace(args.old_string, () => args.new_string);
    // A no-op edit (identical output) says so in the text and skips the write.
    if (edited === lfBody) return nothingChanged(args.file_path);
    const final = preserveFormat(original, edited);
    await keepBefore(ctx, abs, originalBuf, final);
    await fs.promises.writeFile(abs, final);
    ctx.readRegistry.set(canonical, fingerprintOf(final)); // our own write stays "read"
    // WHY compared after the write: it can take seconds, and nothing may change the file between the check and the write.
    // The LF pair, so hunks show only the real change, not a whole-file \r\n churn.
    return { text: `Edited ${args.file_path}.`, structuredPatch: await diffHunks(lfBody, edited, args.file_path, undefined, ctx.signal) };
}

function nothingChanged(filePath: string): ToolResultPayload {
  return { text: `Edited ${filePath}: 0 replacements — old_string and new_string are identical, nothing changed.`, structuredPatch: [] };
}
