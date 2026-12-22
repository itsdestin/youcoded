// The changed lines of a finished edit (agy sends whole files before and after). Pure.
import { toHunksWithin } from '../harness/tools/edit';
import type { StructuredPatchHunk } from '../../shared/types';

/** Limits in diff steps because this blocks the main process (about 0.2 s at all three). Past them: "large change". */
const LIMITS = { changed: 2_000, compared: 1_000_000 };
const MAX_CHARS = 4_000_000;
/** Unchanged lines kept each side, as the app's own edits do. */
const AROUND = 4;
/** No lines, so nothing is counted; the card shows the call's own text. */
const LARGE: StructuredPatchHunk = { oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: [], tooLarge: true };

/** Line endings read the same, or one change in a Windows file marks every line. */
const plain = (text: string): string => {
  const lf = text.includes('\r') ? text.replace(/\r\n/g, '\n') : text;
  return lf === '' || lf.endsWith('\n') ? lf : `${lf}\n`; // a missing last line break is not a change worth a row
};

/** No `before` = a new file. */
export function changedLines(before: string | undefined, after: string, file: string): StructuredPatchHunk[] {
  const [from, to] = [plain(before ?? ''), plain(after)];
  if (from === to) return [];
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
/** In blocks: comparing slices is much faster than letter by letter. */
function sameStart(a: string, b: string): number {
  const most = Math.min(a.length, b.length);
  let at = 0;
  while (at + BLOCK <= most && a.slice(at, at + BLOCK) === b.slice(at, at + BLOCK)) at += BLOCK;
  while (at < most && a.charCodeAt(at) === b.charCodeAt(at)) at++;
  return at && a.lastIndexOf('\n', at - 1) + 1;
}

/** Length of the identical end in whole lines, never reaching back past `start`. */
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
