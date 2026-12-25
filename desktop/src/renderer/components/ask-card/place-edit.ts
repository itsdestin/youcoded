import { canDiffInline, diffRowsFromStrings } from '../diff/diff-rows';
import type { StructuredPatchHunk } from '../../../shared/types';

export interface EditPair { old: string; new: string }

/** Where the edits land in the file as it is now, with one unchanged line each side. Null when that is not certain:
 *  the text is missing, is there more than once, or is too long to compare here. */
export function placeEdits(file: string, pairs: EditPair[]): StructuredPatchHunk[] | null {
  let text = file.replace(/\r\n/g, '\n');
  const hunks: StructuredPatchHunk[] = [];
  for (const pair of pairs) {
    const [old, next] = [pair.old.replace(/\r\n/g, '\n'), pair.new.replace(/\r\n/g, '\n')];
    const at = old ? text.indexOf(old) : -1;
    if (at < 0 || text.indexOf(old, at + 1) >= 0) return null;
    // An edit can start or end mid-line; a diff shows whole lines.
    const from = text.lastIndexOf('\n', at - 1) + 1;
    const start = at === 0 ? 0 : from;
    // A deleted line break joins the next line on, unless whole lines go.
    const endsLine = old.endsWith('\n') && (next.endsWith('\n') || (next === '' && start === at));
    const lineEnd = endsLine ? at + old.length - 1 : text.indexOf('\n', at + old.length);
    const end = lineEnd < 0 ? text.length : lineEnd;
    const before = text.slice(start, end);
    const changed = text.slice(0, at) + next + text.slice(at + old.length);
    const newEnd = end + next.length - old.length;
    const after = changed.slice(start, Math.max(start, newEnd));
    if (!canDiffInline(before, after)) return null;
    const above = start > 0 ? [` ${text.slice(text.lastIndexOf('\n', start - 2) + 1, start - 1)}`] : [];
    const tail = end + 1 < text.length ? text.slice(end + 1).split('\n', 1)[0] : null;
    const lines = [
      ...above,
      ...diffRowsFromStrings(before, after).map((r) => `${r.kind === 'del' ? '-' : r.kind === 'add' ? '+' : ' '}${r.text}`),
      ...(tail === null ? [] : [` ${tail}`]),
    ];
    const first = text.slice(0, start).split('\n').length - above.length;
    hunks.push({
      oldStart: first, newStart: first,
      oldLines: lines.filter((l) => !l.startsWith('+')).length, newLines: lines.filter((l) => !l.startsWith('-')).length, lines,
    });
    text = changed;
  }
  return hunks;
}

export function countChanges(pairs: EditPair[]): { added: number; removed: number } | null {
  let [added, removed] = [0, 0];
  for (const p of pairs) {
    if (!canDiffInline(p.old, p.new)) return null;
    for (const r of diffRowsFromStrings(p.old, p.new)) if (r.kind === 'add') added++; else if (r.kind === 'del') removed++;
  }
  return { added, removed };
}
