// Which lines a finished edit changed. Antigravity sends the whole file before and after; the card and the chat's count of changed lines
// must hold only the difference. Pure.
import { toHunksWithin } from '../harness/tools/edit';
import type { StructuredPatchHunk } from '../../shared/types';

/** WHY a limit: this runs in the app's main process and the time grows with the square of the number of changed lines. Measured: a
 *  60,000-line file takes about 0.1 s at 1,000 changed lines and over a second at 4,000. */
const MAX_CHANGED = 1_000;
/** Unchanged lines kept on each side, as many as the app's own edits keep. */
const AROUND = 4;

/** WHY both line endings read the same, as in the app's own edits: otherwise one changed line in a Windows file marks every line. */
const plain = (text: string): string => {
  const lf = text.replace(/\r\n/g, '\n');
  return lf === '' || lf.endsWith('\n') ? lf : `${lf}\n`; // a missing last line break is not a change worth a row
};

/** The changed lines with a few around them. No `before` = a new file, all of it added. */
export function changedLines(before: string | undefined, after: string, file: string): StructuredPatchHunk[] {
  const [from, to] = [plain(before ?? ''), plain(after)];
  if (from === to) return [];
  return (from && toHunksWithin(from, to, file, MAX_CHANGED)) || [oneBlock(from.split('\n').slice(0, -1), to.split('\n').slice(0, -1))];
}

/** Too much changed to compare line by line: everything between the unchanged start and the unchanged end, as one replaced block. */
function oneBlock(from: string[], to: string[]): StructuredPatchHunk {
  const shorter = Math.min(from.length, to.length);
  let start = 0;
  while (start < shorter && from[start] === to[start]) start++;
  let end = 0;
  while (end < shorter - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end++;
  const lead = Math.max(0, start - AROUND);
  const tail = Math.min(end, AROUND);
  const [oldLines, newLines] = [from.length - end + tail - lead, to.length - end + tail - lead];
  return {
    oldStart: oldLines ? lead + 1 : 0, oldLines, newStart: newLines ? lead + 1 : 0, newLines,
    lines: [
      ...from.slice(lead, start).map((l) => ` ${l}`),
      ...from.slice(start, from.length - end).map((l) => `-${l}`),
      ...to.slice(start, to.length - end).map((l) => `+${l}`),
      ...from.slice(from.length - end, from.length - end + tail).map((l) => ` ${l}`),
    ],
  };
}
