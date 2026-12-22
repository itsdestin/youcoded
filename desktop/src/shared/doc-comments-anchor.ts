// Document comments: where (if anywhere) a comment's quote still lives in the current text.
//
// No DOM and no Node APIs: main (ReadFileComments/MoveComment), the renderer and a hand-copy in the dependency-free
// Claude Code MCP script all use it.
import type { CellSelector, TextQuoteSelector } from './doc-comments-types';

/** A resolved text-quote anchor: character offsets into the `fullText` that
 *  was searched. `end` is exclusive, matching `String.prototype.slice`. */
export interface ResolvedRange {
  start: number;
  end: number;
}

/**
 * Strips all whitespace, mapping each compact index back to the original: a selection can carry a newline a
 * paragraph join lacks. Mirrors use-quote-marks.ts's `findQuote` over string offsets instead of DOM nodes.
 */
function compact(text: string): { compact: string; toOriginal: number[] } {
  let out = '';
  const toOriginal: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue;
    out += text[i];
    toOriginal.push(i);
  }
  return { compact: out, toOriginal };
}

/**
 * Every non-overlapping occurrence of `exact` in `fullText`, ignoring whitespace, as `[start, end)` offsets into the
 * original. `[]` when empty or absent (the 'detached' case, never an error).
 */
// One-entry cache: a highlight pass calls resolveSelector once per comment on the SAME text, and re-compacting it each
// time grew with comments × length. Results are identical, so the MCP hand-copy need not change.
let compactCache: { text: string; result: ReturnType<typeof compact> } | null = null;
function compactOnce(text: string): ReturnType<typeof compact> {
  if (compactCache?.text !== text) compactCache = { text, result: compact(text) };
  return compactCache.result;
}

function findAllOccurrences(fullText: string, exact: string): ResolvedRange[] {
  const needle = exact.replace(/\s+/g, '');
  if (!needle) return [];
  const { compact: hay, toOriginal } = compactOnce(fullText);
  const results: ResolvedRange[] = [];
  let searchFrom = 0;
  for (;;) {
    const idx = hay.indexOf(needle, searchFrom);
    if (idx === -1) break;
    const start = toOriginal[idx];
    // Last non-whitespace char's original index; +1 makes `end` exclusive.
    const end = toOriginal[idx + needle.length - 1] + 1;
    results.push({ start, end });
    searchFrom = idx + needle.length; // non-overlapping
  }
  return results;
}

/** Levenshtein edit distance, the single scoring metric. O(n·m) with rolling rows; inputs are short. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1, // deletion
        curr[j - 1] + 1, // insertion
        prev[j - 1] + cost, // substitution
      );
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[n];
}

/**
 * Two bounds keep scoring cheap (a 20 KB paragraph pasted 50 times would otherwise cost seconds on open):
 * only the first MAX_SCORED_OCCURRENCES in document order are scored, and `sampleEdges` compares only the ends of
 * `exact` (every candidate already matched its middle; prefix/suffix and edge whitespace are what differ).
 */
const MAX_SCORED_OCCURRENCES = 64;
const EXACT_SAMPLE_CHARS = 32;

/**
 * The first and last `n` characters of `text` (unchanged when short). Used on BOTH sides of a scoring comparison.
 */
function sampleEdges(text: string, n: number): string {
  if (text.length <= n * 2) return text;
  return text.slice(0, n) + text.slice(text.length - n);
}

/**
 * Finds where `sel` anchors in `fullText`, or reports it no longer does.
 * - No occurrence of `sel.exact` → 'detached' (the only way it happens).
 * - One → that's it; prefix/suffix only disambiguate, they never gate a unique match.
 * - Several → lowest Levenshtein distance of prefix+exact+suffix. `sel.occurrence` plays no part, so an
 *   out-of-range value never clamps. Ties go to the EARLIER position (only a strictly lower score replaces).
 */
export function resolveSelector(fullText: string, sel: TextQuoteSelector): ResolvedRange | 'detached' {
  const occurrences = findAllOccurrences(fullText, sel.exact);
  if (occurrences.length === 0) return 'detached';
  if (occurrences.length === 1) return occurrences[0];

  // Sample `exact`'s middle out once; every candidate gets the same treatment.
  const wanted = sel.prefix + sampleEdges(sel.exact, EXACT_SAMPLE_CHARS) + sel.suffix;
  // Only the first MAX_SCORED_OCCURRENCES are scored.
  const candidates = occurrences.length > MAX_SCORED_OCCURRENCES
    ? occurrences.slice(0, MAX_SCORED_OCCURRENCES)
    : occurrences;
  let best = candidates[0];
  let bestScore = Infinity;
  for (const occ of candidates) {
    const windowStart = Math.max(0, occ.start - sel.prefix.length);
    const windowEnd = Math.min(fullText.length, occ.end + sel.suffix.length);
    // Same shape as `wanted`, but from the MATCHED SPAN (whitespace drift and all), not `sel.exact`.
    const candidate =
      fullText.slice(windowStart, occ.start) +
      sampleEdges(fullText.slice(occ.start, occ.end), EXACT_SAMPLE_CHARS) +
      fullText.slice(occ.end, windowEnd);
    const score = levenshtein(wanted, candidate);
    if (score < bestScore) {
      bestScore = score;
      best = occ;
    }
  }
  return best;
}

/** ~32 chars of context before and after. */
const PREFIX_SUFFIX_CHARS = 32;

/**
 * The `prefix`/`suffix`/`occurrence` a TextQuoteSelector needs so a repeated phrase's Nth copy stays the Nth: once
 * stored empty it can never be recovered. `occurrence` counts `findAllOccurrences`' own matches (the scan that
 * re-finds it), not `indexOf`; not found falls back to 0.
 */
export function quoteContextAt(fullText: string, start: number, end: number): { prefix: string; suffix: string; occurrence: number } {
  const exact = fullText.slice(start, end);
  const prefix = fullText.slice(Math.max(0, start - PREFIX_SUFFIX_CHARS), start);
  const suffix = fullText.slice(end, Math.min(fullText.length, end + PREFIX_SUFFIX_CHARS));
  const occurrences = findAllOccurrences(fullText, exact);
  const occurrence = occurrences.findIndex((o) => o.start === start);
  return { prefix, suffix, occurrence: occurrence === -1 ? 0 : occurrence };
}

/** `sheet` + `cell` as one string, without DOM. `\u0000` cannot appear in either, so it never collides. */
export function cellSelectorKey(sel: CellSelector): string {
  return sel.sheet ? `${sel.sheet}\u0000${sel.cell}` : sel.cell;
}

/**
 * A cell is either in the sheet or not. "In the sheet" is a DOM fact, so the caller supplies the set of cell keys.
 */
export function resolveCellSelector(sel: CellSelector, presentCells: ReadonlySet<string>): 'anchored' | 'detached' {
  return presentCells.has(cellSelectorKey(sel)) ? 'anchored' : 'detached';
}
