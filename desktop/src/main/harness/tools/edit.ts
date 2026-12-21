import * as fs from 'fs';
import { z } from 'zod';
import { structuredPatch } from 'diff';
import { defineTool } from './registry';
import { canonicalize, resolveP, lunaPathRefused } from './guards';
import { fingerprintOf } from './file-fingerprint';
import { withPathLock } from './path-lock';
import type { ToolContext, ToolResultPayload } from './types';
import type { StructuredPatchHunk } from '../../../shared/types';

/** jsdiff → the reducer's StructuredPatchHunk shape (same fields; keep explicit). */
export function toHunks(oldText: string, newText: string, filePath: string): StructuredPatchHunk[] {
  return plainHunks(structuredPatch(filePath, filePath, oldText, newText).hunks);
}

/** The same, or null once more than `changed` lines differ or `compared` pairs of lines were looked at.
 *  WHY both: two big unlike files take minutes, and long runs of equal lines (blank ones, say) cost much with few changes. */
export function toHunksWithin(oldText: string, newText: string, filePath: string, limits: { changed: number; compared: number }): StructuredPatchHunk[] | null {
  let left = limits.compared;
  const over = new Error('over the limit');
  const comparator = (a: string, b: string): boolean => { if (left-- <= 0) throw over; return a === b; };
  // WHY a name for it: the library uses `comparator` for lines too, its types say so only for lists. agy-tool-cards.test.tsx ("long runs of
  // blank lines") fails if an update stops using it.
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

/** Detect and preserve line endings + BOM (Windows repos — spec §2.3).
 *  Exported (D-5, 2026-08-26) so Write's overwrite path applies the SAME rule —
 *  before that a Write over a CRLF file silently converted it to LF. */
export function preserveFormat(original: string, edited: string): string {
  const hasBom = original.charCodeAt(0) === 0xfeff;
  const crlf = original.includes('\r\n');
  let out = edited;
  // A CRLF file stays UNIFORMLY CRLF regardless of what the model puts in
  // new_string. We normalize any \r\n back to \n first, then expand every \n —
  // so a new_string that itself contains \r\n (or one that's pure \n) both land
  // as clean CRLF. The old `!out.includes('\r\n')` guard skipped re-expansion
  // whenever new_string carried even one \r\n, leaving the unchanged lines as LF
  // (a mixed, corrupted file). Matching already happens in LF space (see execute).
  if (crlf) out = out.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  if (hasBom && out.charCodeAt(0) !== 0xfeff) out = '﻿' + out;
  return out;
}

// ── Normalised fallback for "old_string not found" (card #66 item c) ────────
// Small models loop on "not found" when the file holds curly quotes, Unicode
// dashes, non-breaking spaces or trailing spaces where they typed plain ones
// (or the reverse). Both sides are folded the same way: these characters map
// to their plain form, and spaces/tabs at a line's end are dropped. A match is
// accepted only if it is the ONLY place the folded old_string occurs (overlaps
// counted), and it is mapped back to the exact original characters it covers.
const FOLD: Record<string, string> = {
  '‘': "'", '’': "'", '‚': "'", '‛': "'", '′': "'",
  '“': '"', '”': '"', '„': '"', '‟': '"', '″': '"',
  '‐': '-', '‑': '-', '‒': '-', '–': '-', '—': '-', '―': '-', '−': '-',
  ' ': ' ', ' ': ' ', ' ': ' ',
};
/** Above this many characters (~2 MB of text) the fallback is skipped and Edit
 *  answers a plain "not found", exactly as before the fallback existed. WHY: the
 *  fold runs on the main process once per failed Edit; measured ~5 ms per MB
 *  (the first version's per-character arrays took ~60 ms per MB, ~440 ms at
 *  10 MB), so the cap keeps the worst case near 10-15 ms. Files this big are
 *  generated, minified or logs, where a typed-quote mismatch is not the likely miss. */
export const MAX_FOLD_CHARS = 2_000_000;
const isLineSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0xa0 || c === 0x2007 || c === 0x202f;

/** Folds `text` and records, for each folded character, its index in `text`.
 *  Spaces/tabs immediately before a newline are dropped; at the very end of
 *  the text only when `dropAtEnd` (the file's last line ends there, but the
 *  END of an old_string is mid-line as often as not, so its spaces are kept).
 *  WHY slices and a typed array: unchanged stretches are copied whole and the
 *  index map is one allocation, not a growing per-character array. */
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

/** Appended to a successful normalised edit so the model knows the file's real
 *  characters differ from what it typed (and does not keep typing the same). */
const NORMALISED_MATCH_NOTE =
  'Note: old_string did not match exactly. It was matched after treating curly quotes, Unicode dashes and '
  + 'non-breaking spaces as plain ones and ignoring spaces at line ends, so the file\'s real characters differ '
  + 'from what you typed. new_string was inserted exactly as you wrote it.';

// G-4 (2026-08-26 tools investigation): these were bare. Every peer harness
// describes them, and the two rules that matter most live on old_string —
// Read prints a `%6d\t` line-number prefix that a small model copies verbatim
// into old_string and then gets "not found" with no hint why; and a huge
// old_string wastes output tokens for no extra precision.
// Hoisted out of defineTool so editLocked (below) can be typed from it.
const EDIT_INPUT = z.object({
  file_path: z.string().describe('Absolute or workspace-relative path of the file to edit'),
  // WHY .min(1) (2026-12-07 harness review): an EMPTY old_string with replace_all
  // made `split('')` match between every character, so "abc" became "aXbXc" and
  // the file was silently destroyed while the result said "Edited". Creating or
  // overwriting a file whole is Write's job.
  old_string: z.string().min(1, 'old_string must not be empty; use Write to create or replace a whole file').describe(
    'The exact text to replace. Must match exactly once in the file (or pass replace_all). '
    + 'Do NOT include the line-number prefix that Read prints (the number and the tab after it) — '
    + 'copy only the text after the tab. Keep it minimal: usually 1-3 lines, just enough to be unique.',
  ),
  new_string: z.string().describe('The replacement text (inserted literally, whitespace preserved)'),
  replace_all: z.boolean().optional().describe('Replace every occurrence instead of requiring a unique match'),
}).strict(); // .strict(): an unknown parameter is an error the model can fix, never silently dropped (ledger D-2)

export const EditTool = defineTool({
  name: 'Edit',
  // WHY the gate is spelled out rather than stated as a rule (2026-08-11 review
  // round 8): four of six reviewing models misdiagnosed this gate, and each
  // blamed something different — "Edit doesn't enforce read-first" (it had
  // Written the file, which counts), "the gate is Grep-transparent" (it had Read
  // the file earlier), "enforcement is inconsistent — priority fix" (it had Read
  // a slice, which counts). The gate was correct every time; its STATE is
  // invisible, so a model cannot predict whether an Edit will be accepted and
  // guesses at why one was refused. Naming what satisfies it — and that a
  // `cat` does not, because the stamp is a content fingerprint and only the
  // tools record one — is the whole fix.
  description:
    'Replace an exact string in a file. old_string must match exactly once (or pass replace_all). '
    + 'This file must have been Read or Written by you in this session first, and not have changed on '
    + 'disk since — those tools record the file\'s contents, which is what detects a stale edit. '
    + 'Viewing the file another way (cat, grep) does not count: it records nothing.',
  // Compact form for small local models (simplified presentation, spec §4.2).
  shortDescription: 'Replace an exact string in a file with new text.',
  // G-4 (2026-08-26 tools investigation): these were bare. Every peer harness
  // describes them, and the two rules that matter most live on old_string —
  // Read prints a `%6d\t` line-number prefix that a small model copies verbatim
  // into old_string and then gets "not found" with no hint why; and a huge
  // old_string wastes output tokens for no extra precision.
  inputSchema: EDIT_INPUT,
  permissionSubject: (a) => a.file_path,
  async execute(args, ctx) {
    if (lunaPathRefused(resolveP(args.file_path, ctx.cwd))) return { text: 'Edit rejected: path is outside the Luna experiment fixture.', isError: true };
    // Serialised per file (2026-09-16 C4): the read-check-write below is async
    // now, so two parallel Edits of ONE file must queue — see path-lock.ts.
    return withPathLock(canonicalize(args.file_path, ctx.cwd), () => editLocked(args, ctx));
  },
});

/** The Edit tool's body, run under the per-path lock. */
async function editLocked(args: z.infer<typeof EDIT_INPUT>, ctx: ToolContext): Promise<ToolResultPayload> {
    const abs = resolveP(args.file_path, ctx.cwd);
    const canonical = canonicalize(args.file_path, ctx.cwd);
    // Read-before-edit gate: the single rule that prevents blind overwrites.
    const readFingerprint = ctx.readRegistry.get(canonical);
    if (readFingerprint === undefined) {
      // Says WHICH tools satisfy the gate and why a shell view doesn't — the
      // old message named only Read, and a model that had `cat`'d the file read
      // the refusal as arbitrary. See the WHY above the description.
      // D-4: the registry RESETS on resume (types.ts readRegistry), so this is
      // also the first thing a model sees after resuming a session where it
      // genuinely did Read the file — say so, or it argues instead of re-reading.
      return {
        text: `Edit rejected: ${args.file_path} has not been Read or Written by you in this session `
          + '(this also happens after a session resume — earlier reads are forgotten). '
          + 'Read it first (a cat/grep does not count — the Read tool records the file\'s contents, '
          + 'which is what detects a later change), then retry.',
        isError: true,
      };
    }
    // Fingerprinted from the raw bytes, BEFORE decoding: Read fingerprints the
    // buffer it got from disk, so a file that is not valid UTF-8 must be
    // compared the same way or the decode→encode round trip would read as a
    // change that never happened. See tools/file-fingerprint.ts for why the
    // gate compares contents rather than modification times (2026-09-16).
    const originalBuf = await fs.promises.readFile(abs); // off the main thread (C4)
    if (fingerprintOf(originalBuf) !== readFingerprint) {
      return {
        text: `Edit rejected: ${args.file_path} changed on disk since you last Read or Wrote it `
          + '(its contents no longer match what you read), so your old_string may be stale. '
          + 'Read it again, then retry.',
        isError: true,
      };
    }
    // WHY: decoding non-UTF-8 bytes (Latin-1, Windows-1252, Shift-JIS) as UTF-8
    // swaps every bad byte for U+FFFD, and we write the decoded text back — so
    // an edit to one line silently destroyed accented characters all over the
    // file. We can't edit such a file faithfully as text, so refuse and leave
    // it untouched.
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
    // Fix (CRLF defect): match in LF space. Read output shows LF only — the model
    // literally cannot see (and so cannot reproduce) the invisible \r in a CRLF
    // file, so a multi-line old_string with \n would ALWAYS miss a \r\n file and
    // fail "old_string not found". We normalize the body to LF for matching +
    // replacement (old_string/new_string stay literal); preserveFormat(original,…)
    // then re-expands the all-LF result back to the file's real endings and
    // restores the BOM. Caveat: a MIXED-endings file that still contains a \r\n
    // after editing skips re-expansion (preserveFormat's `!out.includes('\r\n')`
    // guard), leaving the edited region LF — acceptable, mixed files are already broken.
    const lfBody = body.replace(/\r\n/g, '\n');
    const count = lfBody.split(args.old_string).length - 1;
    if (count === 0) {
      // Card #66 (c): one normalised retry, ONLY here and never for
      // replace_all (an exact-match edit and every replace_all are untouched).
      const span = args.replace_all ? null : findNormalisedSpan(lfBody, args.old_string);
      if (!span)
        return {
          text: 'Edit failed: old_string not found. Re-Read the file and copy the exact text, including whitespace.',
          isError: true,
        };
      // Exactly the ORIGINAL span is replaced; every other character of the
      // file stays as it was. new_string goes in exactly as the model wrote it
      // — if the file used curly quotes and the model typed straight ones, we
      // do not guess which the model meant for the new text (it may be fixing
      // them), and the result says the file's characters differ so it can look.
      const edited = lfBody.slice(0, span.start) + args.new_string + lfBody.slice(span.end);
      const hunks = toHunks(lfBody, edited, args.file_path);
      if (hunks.length === 0) {
        return {
          text: `Edited ${args.file_path}: 0 replacements — old_string and new_string are identical, nothing changed.`,
          structuredPatch: hunks,
        };
      }
      const final = preserveFormat(original, edited);
      await fs.promises.writeFile(abs, final);
      ctx.readRegistry.set(canonical, fingerprintOf(final)); // our own write stays "read"
      return { text: `Edited ${args.file_path}. ${NORMALISED_MATCH_NOTE}`, structuredPatch: hunks };
    }
    if (count > 1 && !args.replace_all) {
      return {
        text: `Edit failed: old_string matches ${count} times. Add surrounding context to make it unique, or pass replace_all: true.`,
        isError: true,
      };
    }
    // Fix (flagged bug): split/join for replace_all AND a REPLACER FUNCTION for the
    // single-replace path — String.prototype.replace treats `$&`/`$1`/`$$` in the
    // replacement string as special patterns, which would corrupt new_string. A
    // function replacer (and split/join) inserts new_string literally.
    const edited = args.replace_all
      ? lfBody.split(args.old_string).join(args.new_string)
      : lfBody.replace(args.old_string, () => args.new_string);
    // Diff the LF pair so hunks show only the real change, not a whole-file \r\n churn.
    const hunks = toHunks(lfBody, edited, args.file_path);
    // WHY (2026-08-10 review, Claim 6): old_string === new_string (or any
    // replacement that happens to produce byte-identical output) used to write
    // the file anyway and return the same generic "Edited X." text a real edit
    // gets -- Grok hit this exact shape (old_string: 'shared token', new_string:
    // 'shared token', replace_all: true) and got no signal anything was wrong.
    // `hunks` already carries the true empty-diff signal (structuredPatch), but
    // that's a side-channel the model doesn't read as prose. Surface it in the
    // text explicitly instead, and skip the pointless identical-bytes rewrite.
    if (hunks.length === 0) {
      return {
        text: `Edited ${args.file_path}: 0 replacements — old_string and new_string are identical, nothing changed.`,
        structuredPatch: hunks,
      };
    }
    const final = preserveFormat(original, edited);
    await fs.promises.writeFile(abs, final);
    ctx.readRegistry.set(canonical, fingerprintOf(final)); // our own write stays "read"
    return { text: `Edited ${args.file_path}.`, structuredPatch: hunks };
}
