// sheet-window — the arithmetic behind drawing only the part of a big spreadsheet that is on screen.
//
// Cells out of view are blank spacer space: drawing every cell of a big sheet freezes the
// window. Pure functions, 0-based, so the bound can be tested without drawing.

export const ROW_H = 24;          // a normal row, px. Fixed on purpose: the spacers need exact heights.
export const GUTTER_W = 38;       // the row-number column, px
export const HEADER_H = 24;       // the column-letter strip, px (the same height as a normal row)

// How far past the edge to draw, and how coarsely the window moves (no redraw per pixel).
const ROW_OVERSCAN = 20;
const ROW_STEP = 10;
const COL_OVERSCAN = 4;
const COL_STEP = 4;
// Used until the real viewport has been measured (and in tests, where nothing has a size).
export const FALLBACK_VIEW = { w: 1400, h: 900 };

/** A merged range: top-left (r0,c0) to bottom-right (r1,c1), inclusive. */
export interface MergeBox { r0: number; c0: number; r1: number; c1: number }
/** The drawn rectangle of the grid, inclusive. */
export interface Win { r0: number; r1: number; c0: number; c1: number }

/** offsets[i] = where item i starts; offsets[n] = the total. */
export function prefixSums(sizes: number[]): number[] {
  const out = new Array<number>(sizes.length + 1);
  out[0] = 0;
  for (let i = 0; i < sizes.length; i++) out[i + 1] = out[i] + sizes[i];
  return out;
}

/** The index of the item that contains `pos` (clamped to the first / last item). */
export function indexAt(offsets: number[], pos: number): number {
  const n = offsets.length - 1;
  if (n <= 0) return 0;
  let lo = 0, hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= pos) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** The window to draw for a scroller at (scrollTop, scrollLeft) showing (viewH x viewW) px. */
export function windowFor(
  rowOffsets: number[], colOffsets: number[],
  scrollTop: number, scrollLeft: number, viewH: number, viewW: number,
): Win {
  const nRows = rowOffsets.length - 1, nCols = colOffsets.length - 1;
  // Header strip and gutter sit INSIDE the scroller, offsetting the first data row and column.
  const rFirst = indexAt(rowOffsets, scrollTop - HEADER_H);
  const rLast = indexAt(rowOffsets, scrollTop + viewH - HEADER_H);
  const cFirst = indexAt(colOffsets, scrollLeft - GUTTER_W);
  const cLast = indexAt(colOffsets, scrollLeft + viewW - GUTTER_W);
  return {
    r0: Math.floor(Math.max(0, rFirst - ROW_OVERSCAN) / ROW_STEP) * ROW_STEP,
    r1: Math.min(nRows - 1, Math.ceil((rLast + ROW_OVERSCAN + 1) / ROW_STEP) * ROW_STEP - 1),
    c0: Math.floor(Math.max(0, cFirst - COL_OVERSCAN) / COL_STEP) * COL_STEP,
    c1: Math.min(nCols - 1, Math.ceil((cLast + COL_OVERSCAN + 1) / COL_STEP) * COL_STEP - 1),
  };
}

export const sameWin = (a: Win, b: Win) => a.r0 === b.r0 && a.r1 === b.r1 && a.c0 === b.c0 && a.c1 === b.c1;

/** Grow the window to hold every merge it touches: half a merged cell lays the table out
 *  wrong. Iterates because one merge can reach another. */
export function expandForMerges(win: Win, merges: MergeBox[]): Win {
  if (!merges.length) return win;
  let { r0, r1, c0, c1 } = win;
  for (let changed = true; changed;) {
    changed = false;
    for (const m of merges) {
      // A huge merge is drawn clipped (planGrid), not grown to.
      if ((m.r1 - m.r0 + 1) * (m.c1 - m.c0 + 1) > MAX_CLOSURE_AREA) continue;
      if (m.r1 < r0 || m.r0 > r1 || m.c1 < c0 || m.c0 > c1) continue; // does not touch the window
      if (m.r0 < r0) { r0 = m.r0; changed = true; }
      if (m.r1 > r1) { r1 = m.r1; changed = true; }
      if (m.c0 < c0) { c0 = m.c0; changed = true; }
      if (m.c1 > c1) { c1 = m.c1; changed = true; }
    }
  }
  return { r0, r1, c0, c1 };
}

/** Merges larger than this many cells are never drawn whole just because the window touches them. */
const MAX_CLOSURE_AREA = 4000;

/** One piece of a drawn row, left to right: blank space for `span` columns, or a real cell. */
export type RowItem =
  | { kind: 'gap'; span: number }
  // `from`: this cell stands for a merged cell whose top-left is not drawn — it shows THAT cell's text and look
  | { kind: 'cell'; c: number; colSpan: number; rowSpan: number; from?: readonly [number, number] };
/** One piece of the grid, top to bottom: blank space `height` px tall, or a drawn row. */
export type GridPiece =
  | { kind: 'gap'; height: number }
  | { kind: 'row'; r: number; items: RowItem[] };

export interface MergeIndex {
  /** top-left cell → its box, keyed r * KEY + c */
  masters: Map<number, MergeBox>;
  /** every other cell inside a box (they are drawn by the master), keyed r * KEY + c */
  covered: Set<number>;
  /** the box a covered cell belongs to, keyed r * KEY + c */
  boxOf: Map<number, MergeBox>;
}
const KEY = 4096; // > any column count (the viewers cap at 100)
export const keyOf = (r: number, c: number) => r * KEY + c;

export function indexMerges(merges: MergeBox[]): MergeIndex {
  const masters = new Map<number, MergeBox>();
  const covered = new Set<number>();
  const boxOf = new Map<number, MergeBox>();
  for (const m of merges) {
    masters.set(keyOf(m.r0, m.c0), m);
    for (let r = m.r0; r <= m.r1; r++) {
      for (let c = m.c0; c <= m.c1; c++) if (r !== m.r0 || c !== m.c0) { covered.add(keyOf(r, c)); boxOf.set(keyOf(r, c), m); }
    }
  }
  return { masters, covered, boxOf };
}

/** The spans a merged cell is actually drawn with, and the slots (key r*KEY+c) it reserves besides its own. */
interface Reserved { spans: Map<number, { rs: number; cs: number; from?: readonly [number, number] }>; covered: Set<number> }

/**
 * Decide how much of each drawn merged cell is drawn. A slot is skipped only when a DRAWN
 * merged cell reserves it, or later cells slide left under the wrong column letter.
 */
function reserveMerges(rowCols: Map<number, number[]>, idx: MergeIndex): Reserved {
  const spans = new Map<number, { rs: number; cs: number; from?: readonly [number, number] }>();
  const covered = new Set<number>();
  if (!idx.masters.size) return { spans, covered };
  const colSets = new Map<number, Set<number>>();
  const setOf = (r: number) => colSets.get(r) ?? colSets.set(r, new Set(rowCols.get(r))).get(r)!;
  const anchored = new Set<MergeBox>(); // merges whose top-left is NOT drawn but that have a drawn stand-in
  for (const [r, cols] of rowCols) {
    for (const c of cols) {
      let box = idx.masters.get(keyOf(r, c));
      let from: readonly [number, number] | undefined;
      if (!box) {
        // Top-left not drawn: the first drawn cell of the merge stands in and shows its text.
        const b = idx.boxOf.get(keyOf(r, c));
        if (!b || anchored.has(b) || setOf(b.r0).has(b.c0) && rowCols.has(b.r0)) continue;
        box = b; from = [b.r0, b.c0]; anchored.add(b);
      }
      const here = setOf(r);
      let cs = 1;
      while (c + cs <= box.c1 && here.has(c + cs)) cs++;
      let rs = 1;
      outer: while (r + rs <= box.r1 && rowCols.has(r + rs)) {
        const below = setOf(r + rs);
        for (let k = 0; k < cs; k++) if (!below.has(c + k)) break outer;
        rs++;
      }
      spans.set(keyOf(r, c), { rs, cs, from });
      for (let i = 0; i < rs; i++) for (let j = 0; j < cs; j++) if (i || j) covered.add(keyOf(r + i, c + j));
    }
  }
  return { spans, covered };
}

/** Walk one row's included columns left to right, filling skipped stretches with gaps. */
function rowItems(r: number, cols: number[], colCount: number, res: Reserved): RowItem[] {
  const items: RowItem[] = [];
  let cursor = 0; // the next column slot not yet accounted for
  for (const c of cols) {
    if (c < cursor) continue; // already inside a wide merged cell drawn earlier in this row
    if (c > cursor) items.push({ kind: 'gap', span: c - cursor });
    cursor = c;
    // Held by a drawn merged cell (reaching down from a row above): the browser reserves the slot.
    if (res.covered.has(keyOf(r, c))) { cursor = c + 1; continue; }
    const span = res.spans.get(keyOf(r, c));
    items.push({ kind: 'cell', c, colSpan: span?.cs ?? 1, rowSpan: span?.rs ?? 1, ...(span?.from ? { from: span.from } : null) });
    cursor = c + (span?.cs ?? 1);
  }
  if (cursor < colCount) items.push({ kind: 'gap', span: colCount - cursor });
  return items;
}

/**
 * What to draw: the window PLUS `pins`, cells that must exist off screen (commented or matched
 * cells, found by looking in the page). The rest is blank space of the right size.
 */
export function planGrid(args: {
  win: Win; rowCount: number; colCount: number; rowOffsets: number[];
  merges: MergeBox[]; mergeIndex: MergeIndex; pins: ReadonlyArray<readonly [number, number]>;
}): GridPiece[] {
  const { win, rowCount, colCount, rowOffsets, mergeIndex, pins } = args;
  const extra = new Map<number, Set<number>>();
  for (const [r, c] of pins) {
    if (r < 0 || r >= rowCount || c < 0 || c >= colCount) continue;
    if (r >= win.r0 && r <= win.r1 && c >= win.c0 && c <= win.c1) continue;
    if (mergeIndex.covered.has(keyOf(r, c))) continue; // a covered cell holds no text of its own
    (extra.get(r) ?? extra.set(r, new Set()).get(r)!).add(c);
  }

  const winCols: number[] = [];
  for (let c = win.c0; c <= win.c1; c++) winCols.push(c);

  const rows = new Set<number>(extra.keys());
  for (let r = win.r0; r <= win.r1; r++) rows.add(r);
  const sorted = [...rows].sort((a, b) => a - b);
  const rowCols = new Map<number, number[]>();
  for (const r of sorted) {
    const ex = extra.get(r);
    rowCols.set(r, ex ? [...new Set([...winCols, ...ex])].sort((a, b) => a - b) : winCols);
  }
  const res = reserveMerges(rowCols, mergeIndex);

  const pieces: GridPiece[] = [];
  let next = 0; // the next row index not yet accounted for (drawn or blank)
  for (const r of sorted) {
    if (r > next) pieces.push({ kind: 'gap', height: rowOffsets[r] - rowOffsets[next] });
    pieces.push({ kind: 'row', r, items: rowItems(r, rowCols.get(r)!, colCount, res) });
    next = r + 1;
  }
  if (next < rowCount) pieces.push({ kind: 'gap', height: rowOffsets[rowCount] - rowOffsets[next] });
  return pieces;
}

/** The column-letter strip: the window's columns with blank stretches between. */
export function headerItems(win: Win, colCount: number): RowItem[] {
  const items: RowItem[] = [];
  if (win.c0 > 0) items.push({ kind: 'gap', span: win.c0 });
  for (let c = win.c0; c <= win.c1; c++) items.push({ kind: 'cell', c, colSpan: 1, rowSpan: 1 });
  if (win.c1 < colCount - 1) items.push({ kind: 'gap', span: colCount - 1 - win.c1 });
  return items;
}
