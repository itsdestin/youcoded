/**
 * A long table that is still being typed is cut into finished row chunks plus a small live tail, the
 * way markdown-blocks.ts cuts a list: each chunk is drawn once, with the header above it so its
 * columns and alignment read the same, and only its rows are put into the live table.
 */
import { freezeChunks, holdsDefinition, resumeScan, standsAloneAfter, type OpenScanState } from './markdown-blocks';

export interface TableScan extends OpenScanState {
  kind: 'table';
  /** The header and delimiter lines. */
  head: string;
}

// A delimiter row; only rows starting with "|" are taken, so no other block can hide in one.
const DELIMITER = /^\|[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/** The header of a table that ENDS `source`, as [start, end of the delimiter line], or null. */
function openTableHead(source: string): [number, number] | null {
  // Only the last run of lines with no blank line can hold a table that is still growing.
  let from = 0;
  for (const m of source.matchAll(/\n[ \t]*(?=\n)/g)) from = m.index! + m[0].length + 1;
  for (let at = from; ;) {
    const headEnd = source.indexOf('\n', at);
    if (headEnd === -1) return null;
    const end = source.indexOf('\n', headEnd + 1);
    if (end === -1) return null;
    if (source[at] === '|' && DELIMITER.test(source.slice(headEnd + 1, end))) return [at, end + 1];
    at = headEnd + 1;
  }
}

/** A fresh scan of `source`, or `prev` carried forward when `source` only appends to it. */
export function scanOpenTable(source: string, prev?: TableScan | null): TableScan | null {
  let s = resumeScan(source, prev);
  if (s?.bad) return s;
  if (!s) {
    if (source.includes('\r') || !source.includes('|')) return null;
    const head = openTableHead(source);
    if (!head || !standsAloneAfter(source.slice(0, head[0]))) return null;
    s = {
      kind: 'table', source, at: head[0], bad: false, head: source.slice(head[0], head[1]),
      itemStarts: [], itemCount: 0, scanned: head[1], chunks: [], ends: [],
    };
    if (holdsDefinition(source.slice(head[0]))) return { ...s, bad: true };
  }
  // Every complete line after the delimiter must be a row, up to a blank line, which ends the table: what
  // follows is drawn with the live tail, and the finished rows stay as they are.
  for (let eol = source.indexOf('\n', s.scanned); eol !== -1; eol = source.indexOf('\n', s.scanned)) {
    if (source.slice(s.scanned, eol).trim() === '') break;
    if (source[s.scanned] !== '|') { s.bad = true; return s; }
    s.itemStarts.push(s.scanned);
    s.itemCount++;
    s.scanned = eol + 1;
  }
  freezeChunks(s);
  return s;
}

export interface OpenTableSplit {
  /** Everything before the table. */
  prefix: string;
  /** The header and delimiter lines, in front of every chunk and of the tail. */
  head: string;
  /** Finished rows, in chunks (without the header). */
  chunks: string[];
  /** The newest rows plus the line being typed (without the header). */
  tail: string;
}

/** The split for a scan already made, or null while the table is short or not one. */
export function tableSplitOf(whole: string, scan: TableScan | null): OpenTableSplit | null {
  if (!scan || scan.bad || scan.chunks.length === 0) return null;
  const tailAt = scan.itemStarts[scan.ends[scan.ends.length - 1]];
  return { prefix: whole.slice(0, scan.at), head: scan.head, chunks: scan.chunks, tail: whole.slice(tailAt) };
}
