// When a phone's terminal may resize Claude Code, and how far its grid slides up when not.
// Every resize makes Claude Code redraw, and lines scrolled off get duplicated or lost, so on
// touch only a real window, column or character-size change resizes it; chrome growing over
// the terminal slides the grid up instead.

export interface SizeBasis {
  winW: number; winH: number;
  cellW: number; cellH: number;
  cols: number;
}

/** True when a fit must NOT resize the program: same window, cell size and columns. The first
 *  fit (no basis) always resizes. */
export function keepProgramSize(prev: SizeBasis | null, now: SizeBasis): boolean {
  return !!prev
    && prev.winW === now.winW && prev.winH === now.winH
    && prev.cellW === now.cellW && prev.cellH === now.cellH
    && prev.cols === now.cols;
}

/** How far the grid slides up so the last row is inside its box (CSS px, whole). */
export function gridOverflow(rows: number, cellH: number, padY: number, boxHeight: number): number {
  if (!(cellH > 0) || !(rows > 0)) return 0;
  return Math.max(0, Math.ceil(rows * cellH + padY - boxHeight));
}
