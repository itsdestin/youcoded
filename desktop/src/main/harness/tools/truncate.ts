// ONE truncation policy for every tool: head+tail plus a notice, never a silent cut.
//
// Widening advice comes from the tool, never from here (offset/limit is wrong for Bash and
// WebSearch): `bounds.moreHint` per call, or the static `NativeTool.moreHint` for when only
// the pipeline cap fired.
import type { ResultBounds } from './types';

export interface TruncateOpts { maxChars: number; maxLines?: number }
export interface TruncateResult {
  text: string;
  truncated: boolean;
  /** Length of the ORIGINAL input. */
  totalChars: number;
}

// A cut must not split a surrogate pair: the lone half is stored in history and strict
// providers reject it with a 400.
export function sliceHead(s: string, n: number): string {
  let end = Math.min(n, s.length);
  if (end > 0 && end < s.length) {
    const a = s.charCodeAt(end - 1), b = s.charCodeAt(end);
    if (a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff) end--;
  }
  return s.slice(0, end);
}
export function sliceTail(s: string, n: number): string {
  let start = Math.max(0, s.length - n);
  if (start > 0 && start < s.length) {
    const a = s.charCodeAt(start - 1), b = s.charCodeAt(start);
    if (a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff) start++;
  }
  return s.slice(start);
}

export function truncateOutput(text: string, opts: TruncateOpts): TruncateResult {
  let out = text;
  let truncated = false;
  if (opts.maxLines) {
    const lines = out.split('\n');
    if (lines.length > opts.maxLines) {
      const head = lines.slice(0, Math.ceil(opts.maxLines * 0.8));
      // maxLines <= 4 gives tailN 0, and slice(-0) would return the WHOLE array.
      const tailN = Math.floor(opts.maxLines * 0.2);
      const tail = tailN > 0 ? lines.slice(-tailN) : [];
      out = [...head, `[... ${lines.length - opts.maxLines} lines omitted ...]`, ...tail].join('\n');
      truncated = true;
    }
  }
  if (out.length > opts.maxChars) {
    const head = sliceHead(out, Math.ceil(opts.maxChars * 0.8));
    // Same slice(-0) guard.
    const tailN = Math.floor(opts.maxChars * 0.2);
    const tail = tailN > 0 ? sliceTail(out, tailN) : '';
    out = `${head}\n[...]\n${tail}`;
    truncated = true;
  }
  return { text: out, truncated, totalChars: text.length };
}

/** At most ONE notice line for what the TOOL cut (`bounds`) and what the PIPELINE cap cut
 *  (`cap`). `fallbackHint` (the tool's static advice) is used only when `bounds` is absent. */
// Line-aware head/tail slicing, used only by bash.ts: a char cut through `seq` output turns
// one number into another. A partial line appears only when a single line exceeds the budget.
export interface LineSliceResult {
  text: string;
  /** Full lines kept (0 for the single-long-line fallback). */
  lines: number;
  /** Chars kept. */
  chars: number;
}

/** Lines from the START of `text` within both budgets, never cutting a kept line. */
export function takeHeadLines(text: string, maxChars: number, maxLines: number): LineSliceResult {
  if (text === '') return { text: '', lines: 0, chars: 0 };
  const lines = text.split('\n');
  let count = 0;
  let chars = 0;
  for (; count < lines.length && count < maxLines; count++) {
    const sep = count > 0 ? 1 : 0; // the '\n' that joins this line to the previous one
    const len = lines[count].length + sep;
    if (chars + len > maxChars) break;
    chars += len;
  }
  if (count === 0 && maxChars > 0) {
    // The first line alone exceeds the budget: a partial slice beats showing nothing.
    const slice = sliceHead(lines[0], maxChars);
    return { text: slice, lines: 0, chars: slice.length };
  }
  return { text: lines.slice(0, count).join('\n'), lines: count, chars };
}

/** Like takeHeadLines, from the END. */
export function takeTailLines(text: string, maxChars: number, maxLines: number): LineSliceResult {
  if (text === '') return { text: '', lines: 0, chars: 0 };
  const lines = text.split('\n');
  let count = 0;
  let chars = 0;
  for (; count < lines.length && count < maxLines; count++) {
    const idx = lines.length - 1 - count;
    const sep = count > 0 ? 1 : 0; // the '\n' that joins this line to the next one
    const len = lines[idx].length + sep;
    if (chars + len > maxChars) break;
    chars += len;
  }
  if (count === 0 && maxChars > 0) {
    const last = lines[lines.length - 1];
    const slice = sliceTail(last, maxChars);
    return { text: slice, lines: 0, chars: slice.length };
  }
  return { text: lines.slice(lines.length - count).join('\n'), lines: count, chars };
}

export function composeNotice(
  bounds: ResultBounds | undefined,
  cap: { shown: number; total: number } | null,
  fallbackHint?: string,
): string {
  if (!bounds && !cap) return '';
  if (!bounds) {
    // No bounds this call: use the tool's static advice. With none, say nothing rather than invent.
    const advice = fallbackHint ? ` — ${fallbackHint}` : '';
    return `\n[output truncated: showing ${cap!.shown} of ${cap!.total} chars${advice}]`;
  }
  // total === null means counting stopped: "N of at least N" would read as "that is all".
  const toolPart = bounds.total === null
    ? `${bounds.shown} ${bounds.unit} (more may exist — exact total unknown)`
    : `${bounds.shown} of ${bounds.total} ${bounds.unit}`;
  if (!cap) return `\n[showing ${toolPart} — ${bounds.moreHint}]`;
  return `\n[showing ${cap.shown} of ${cap.total} chars, and ${toolPart} — ${bounds.moreHint}]`;
}
