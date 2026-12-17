// Which lines a finished edit changed. Antigravity sends the whole file before and after; the card and the chat's count of changed lines
// must hold only the difference. Pure.
import { toHunksWithin } from '../harness/tools/edit';
import type { StructuredPatchHunk } from '../../shared/types';

/** WHY limits, counted in steps: this runs in the app's main process, where every chat waits for it. (The app's comparison worker belongs
 *  to the window and draws cards; the count is needed here, in order with the chat's other events.) With all three at their limit it takes
 *  about a fifth of a second (measured). Past any of them the answer is "large change": never a guess. */
const LIMITS = { changed: 2_000, compared: 1_000_000 };
const MAX_CHARS = 4_000_000;
/** Unchanged lines kept on each side, as many as the app's own edits keep. */
const AROUND = 4;
/** Says only that the change was too large to compare. No lines, so nothing is counted; the card then shows the call's own text. */
const LARGE: StructuredPatchHunk = { oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: [], tooLarge: true };

/** WHY both line endings read the same, as in the app's own edits: otherwise one changed line in a Windows file marks every line. */
const plain = (text: string): string => {
  const lf = text.includes('\r') ? text.replace(/\r\n/g, '\n') : text;
  return lf === '' || lf.endsWith('\n') ? lf : `${lf}\n`; // a missing last line break is not a change worth a row
};

/** The changed lines with a few around them. No `before` = a new file, all of it added. */
export function changedLines(before: string | undefined, after: string, file: string): StructuredPatchHunk[] {
  const [from, to] = [plain(before ?? ''), plain(after)];
  if (from === to) return [];
  // WHY the identical start and end go first: what is left is usually a few lines, however long the file is.
  const start = sameStart(from, to);
  const end = sameEnd(from, to, start);
  const [fromEnd, toEnd] = [from.length - end, to.length - end];
  if (fromEnd - start + toEnd - start > MAX_CHARS) return [LARGE];
  const lead = linesBack(from, start, AROUND);
  const tail = linesOn(from, fromEnd, AROUND) - fromEnd;
  const skipped = countLines(from, lead);
  if (fromEnd === start || toEnd === start) { // only added or only removed: nothing to compare
    const marked = (text: string, mark: string) => text.split('\n').slice(0, -1).map((l) => mark + l);
    const [above, removed, added, below] = [marked(from.slice(lead, start), ' '), marked(from.slice(start, fromEnd), '-'), marked(to.slice(start, toEnd), '+'), marked(from.slice(fromEnd, fromEnd + tail), ' ')];
    const [oldLines, newLines] = [removed, added].map((changed) => above.length + changed.length + below.length);
    return [{ oldStart: oldLines ? skipped + 1 : 0, oldLines, newStart: newLines ? skipped + 1 : 0, newLines, lines: [...above, ...removed, ...added, ...below] }];
  }
  const hunks = toHunksWithin(from.slice(lead, fromEnd + tail), to.slice(lead, toEnd + tail), file, LIMITS);
  return hunks?.map((h) => ({ ...h, oldStart: h.oldStart + skipped, newStart: h.newStart + skipped })) ?? [LARGE];
}

const BLOCK = 4_096;
/** Where the first line that differs begins; the same place in both. WHY in blocks: comparing two slices is many times faster than two letters at a time. */
function sameStart(a: string, b: string): number {
  const most = Math.min(a.length, b.length);
  let at = 0;
  while (at + BLOCK <= most && a.slice(at, at + BLOCK) === b.slice(at, at + BLOCK)) at += BLOCK;
  while (at < most && a.charCodeAt(at) === b.charCodeAt(at)) at++;
  return at && a.lastIndexOf('\n', at - 1) + 1;
}

/** How long the identical end is, in whole lines, never reaching back past `start`. */
function sameEnd(a: string, b: string, start: number): number {
  const most = Math.min(a.length, b.length) - start;
  let n = 0;
  while (n + BLOCK <= most && a.slice(a.length - n - BLOCK, a.length - n) === b.slice(b.length - n - BLOCK, b.length - n)) n += BLOCK;
  while (n < most && a.charCodeAt(a.length - n - 1) === b.charCodeAt(b.length - n - 1)) n++;
  const beginsLine = (text: string) => text.length - n === start || text.charCodeAt(text.length - n - 1) === 10;
  return beginsLine(a) && beginsLine(b) ? n : a.length - (a.indexOf('\n', a.length - n) + 1);
}

function linesBack(text: string, at: number, lines: number): number {
  for (; lines > 0 && at > 0; lines--) at = at > 1 ? text.lastIndexOf('\n', at - 2) + 1 : 0;
  return at;
}
function linesOn(text: string, at: number, lines: number): number {
  for (; lines > 0 && at < text.length; lines--) at = text.indexOf('\n', at) + 1;
  return at;
}
function countLines(text: string, until: number): number {
  let n = 0;
  for (let at = text.indexOf('\n'); at >= 0 && at < until; at = text.indexOf('\n', at + 1)) n++;
  return n;
}
