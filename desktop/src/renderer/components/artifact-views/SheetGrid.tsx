// The spreadsheet grid CsvView and XlsxView share. It draws only the visible rows and columns
// plus a margin (sheet-window.ts), with blank spacers of exact size for the rest, so
// scrollbar, sticky headers and merges match a fully drawn sheet. Still a real <table>:
// comment highlighting finds `[data-cell]` and the right-click menu reads the <td>.
import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { colLetter } from './exceljs-cell';
import { GRID, GUTTER_BG, GUTTER_FG, SEL } from './sheet-theme';
import {
  FALLBACK_VIEW, GUTTER_W, HEADER_H, ROW_H, expandForMerges, headerItems, indexAt, indexMerges, keyOf, planGrid, prefixSums, sameWin,
  windowFor, type GridPiece, type MergeBox, type MergeIndex, type RowItem, type Win,
} from './sheet-window';
import { rangeToTsv } from './sheet-copy';
import { notifySheetDrawn, registerSheetSelection } from './artifact-find-bridge';
import { Tooltip } from '../ui';

/** What one cell shows. `style` is the cell's complete look (border, padding, alignment...) except the selection ring. */
export interface GridCell {
  text: string;
  style: CSSProperties;
  title?: string;
  /** The `data-cell` address ("C4") the comment highlighter and right-click menu look for. */
  addr?: string;
}

export interface SheetGridModel {
  rowCount: number;
  colCount: number;
  /** px, one per column / row (0-based). Fixed: the blank space stands in for them by exact size. */
  colWidths: number[];
  rowHeights: number[];
  merges: MergeBox[];
  /** The cell at (r, c), 0-based. Called only for cells actually drawn. */
  cell: (r: number, c: number) => GridCell;
  /** The shown text of a cell, 0-based (copy and find read this, never the page). */
  text: (r: number, c: number) => string;
  /** Rows / columns that hold data (the viewers pad the drawn grid past them with blank cells). */
  usedRows: number;
  usedCols: number;
  /** Rows (0-based) holding a wrapped cell: their real height is measured once drawn, whatever the estimate. */
  wrapRows?: ReadonlySet<number>;
  /** Cells whose shown text contains `qLower` (lower-case), in reading order — for find-in-document. */
  findCells: (qLower: string) => Array<[number, number]>;
}

/** What the viewers can ask of the grid: scroll to a cell and get its drawn <td>. */
export interface SheetGridHandle {
  reveal: (r: number, c: number) => Promise<HTMLElement | null>;
}

interface CellRange { r0: number; c0: number; r1: number; c1: number }
const RANGE_BG = 'rgba(33, 115, 70, 0.16)'; // the selection ring's green, as a wash

export interface Selection { r: number; c: number }

interface Props {
  model: SheetGridModel;
  sel: Selection | null;
  onSelect: (r: number, c: number) => void;
  /** Cells to keep in the page even when scrolled far away (a cell with a comment). 0-based [row, col]. */
  pins?: ReadonlyArray<readonly [number, number]>;
  /** Extra attributes for the scrolling box (XlsxView stamps data-sheet on it). */
  scrollerProps?: Record<string, string | number>;
  /** Shown under the grid inside the scroller (the "Large sheet" note). */
  footer?: ReactNode;
  /** A right-click also selects the cell (XlsxView: so the formula bar names the cell "Add comment" will use). */
  selectOnContextMenu?: boolean;
}

const NO_PINS: ReadonlyArray<readonly [number, number]> = [];

const gutterBase: CSSProperties = {
  background: GUTTER_BG, color: GUTTER_FG, fontWeight: 500, textAlign: 'center',
  border: `1px solid ${GRID}`, userSelect: 'none', padding: 0, lineHeight: '16px',
};
// Stable (module-level) so the scroller's style object is not rebuilt per render.
const SCROLLER_STYLE = { position: 'relative', outline: 'none', '--scroll-mask-over': `${HEADER_H}px`, '--scroll-mask-start': `${GUTTER_W}px` } as CSSProperties;
const gutterTopStyle: CSSProperties = { ...gutterBase, position: 'sticky', top: 0, zIndex: 3, height: HEADER_H };
const gutterCornerStyle: CSSProperties = { ...gutterBase, position: 'sticky', top: 0, left: 0, zIndex: 4, width: GUTTER_W, minWidth: GUTTER_W, height: HEADER_H };
const gutterLeftStyle: CSSProperties = { ...gutterBase, position: 'sticky', left: 0, zIndex: 2, width: GUTTER_W, minWidth: GUTTER_W };
// Blank stand-in for cells and rows that are not drawn. No border, padding or content, so it adds nothing
// to the size it is told to be.
const gapCell: CSSProperties = { padding: 0, border: 0, lineHeight: 0, fontSize: 0 };

interface RowProps {
  r: number;
  height: number;
  items: RowItem[];
  /** The selected column when this row holds the selection, else -1 — so only that row redraws on a click. */
  selCol: number;
  /** The selected rectangle's columns when this row is inside it, else -1 / -1. */
  rc0: number;
  rc1: number;
  model: SheetGridModel;
}

// One drawn row. Memoised: scrolling adds rows at the edge but leaves the others alone, and a click redraws only
// the row losing the ring and the row gaining it (renderer-lists.md: a memoised row gets stable props).
const Row = memo(function Row({ r, height, items, selCol, rc0, rc1, model }: RowProps) {
  return (
    // data-tall: a taller-than-normal (wrapped) row, whose real height is measured after drawing
    <tr style={{ height }} aria-rowindex={r + 2} data-r={r} data-tall={model.rowHeights[r] > ROW_H || model.wrapRows?.has(r) ? '' : undefined}>
      <th style={gutterLeftStyle} aria-colindex={1}>{r + 1}</th>
      {items.map((it, i) => {
        // keyed by position for a gap (two gaps in a row can be the same width), by column for a cell
        if (it.kind === 'gap') return <td key={`g${i}`} colSpan={it.span} style={gapCell} aria-hidden />;
        // `from`: a stand-in for a merged cell whose top-left is not drawn shows that cell's text and look
        const cell = it.from ? model.cell(it.from[0], it.from[1]) : model.cell(r, it.c);
        let style: CSSProperties = cell.style;
        if (it.c >= rc0 && it.c <= rc1) style = { ...style, backgroundColor: RANGE_BG };
        if (it.c === selCol) style = { ...style, outline: `2px solid ${SEL}`, outlineOffset: -2 };
        return (
          <Tooltip key={it.c} text={cell.title ?? ''}>
            <td
              colSpan={it.colSpan > 1 ? it.colSpan : undefined}
              rowSpan={it.rowSpan > 1 ? it.rowSpan : undefined}
              style={style}
              data-r={r}
              data-c={it.c}
              data-cell={cell.addr}
              aria-colindex={it.c + 2}
            >
              {cell.text}
            </td>
          </Tooltip>
        );
      })}
    </tr>
  );
}, (a, b) => a.r === b.r && a.height === b.height && a.selCol === b.selCol && a.rc0 === b.rc0 && a.rc1 === b.rc1 && a.model === b.model
  && a.items.length === b.items.length
  && a.items.every((x, i) => {
    const y = b.items[i];
    return x.kind === y.kind && (x.kind === 'gap' ? x.span === (y as typeof x).span
      : x.c === (y as typeof x).c && x.colSpan === (y as typeof x).colSpan && x.rowSpan === (y as typeof x).rowSpan);
  }));

const NO_FIX: ReadonlyMap<number, number> = new Map();

export const SheetGrid = forwardRef<SheetGridHandle, Props>(function SheetGrid(
  { model, sel, onSelect, pins = NO_PINS, scrollerProps, footer, selectOnContextMenu = false }, handleRef,
) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const { rowCount, colCount, colWidths, merges } = model;

    // A row's estimated height is only a guess for wrapped text: the measured height feeds the
    // offsets too. Kept with its model, so another sheet starts clean.
  const [fixed, setFixed] = useState<{ model: SheetGridModel; map: ReadonlyMap<number, number> }>({ model, map: NO_FIX });
  const fix = fixed.model === model ? fixed.map : NO_FIX;
  const setFix = useCallback((map: ReadonlyMap<number, number>) => setFixed({ model, map }), [model]);
  const rowHeights = useMemo(
    () => (fix.size ? model.rowHeights.map((h, r) => fix.get(r) ?? h) : model.rowHeights),
    [model, fix],
  );

    // Only when the sheet itself changes: positions and merge lookups.
  const geo = useMemo(() => ({
    rowOffsets: prefixSums(rowHeights),
    colOffsets: prefixSums(colWidths),
    mergeIndex: indexMerges(merges) as MergeIndex,
  }), [rowHeights, colWidths, merges]);

    // ResizeObserver for the viewport size, so scrolling does no layout reads.
  const view = useRef({ w: FALLBACK_VIEW.w, h: FALLBACK_VIEW.h });
  const [win, setWin] = useState<Win>(() => windowFor(geo.rowOffsets, geo.colOffsets, 0, 0, FALLBACK_VIEW.h, FALLBACK_VIEW.w));

  const recompute = useCallback(() => {
    const el = scrollerRef.current;
    const next = windowFor(geo.rowOffsets, geo.colOffsets, el?.scrollTop ?? 0, el?.scrollLeft ?? 0, view.current.h, view.current.w);
        // Same window → same state → no redraw.
    setWin((prev) => (sameWin(prev, next) ? prev : next));
  }, [geo]);

    // A tab switch can leave the scroller below the end of a shorter sheet.
  useLayoutEffect(() => { recompute(); }, [recompute]);

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => {
            // A display:none pane reports 0 × 0: keep the last real size.
      if (el.clientHeight > 0 && el.clientWidth > 0) { view.current = { w: el.clientWidth, h: el.clientHeight }; recompute(); }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [recompute]);

    // For one render after a sheet swap `win` is the old sheet's; do not index past the end.
  const drawn = useMemo(() => {
    const w = expandForMerges(win, merges);
    const r1 = Math.min(w.r1, rowCount - 1), c1 = Math.min(w.c1, colCount - 1);
    return { r0: Math.min(w.r0, r1), r1, c0: Math.min(w.c0, c1), c1 };
  }, [win, merges, rowCount, colCount]);
  const pieces = useMemo(
    () => planGrid({ win: drawn, rowCount, colCount, rowOffsets: geo.rowOffsets, merges, mergeIndex: geo.mergeIndex, pins }),
    [drawn, rowCount, colCount, geo, merges, pins],
  );
  const header = useMemo(() => headerItems(drawn, colCount), [drawn, colCount]);

    // Measure wrapped rows with their height released (so a second pass reads the same number
    // and cannot oscillate).
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    let next: Map<number, number> | null = null;
        // Release all, read all, restore all: one layout, not one per row.
    const rows = [...el.querySelectorAll<HTMLElement>('tr[data-tall]')];
    const kept = rows.map((tr) => tr.style.height);
    for (const tr of rows) tr.style.height = 'auto';
    const natural = rows.map((tr) => Math.max(ROW_H, Math.ceil(tr.getBoundingClientRect().height)));
    rows.forEach((tr, i) => {
      tr.style.height = kept[i];
      const r = Number(tr.getAttribute('data-r'));
      if (Math.abs(natural[i] - rowHeights[r]) > 1) (next ??= new Map(fix)).set(r, natural[i]);
    });
    if (next) setFix(next);
        // The find bar re-marks its matches (artifact-find-bridge.ts).
    notifySheetDrawn();
  }, [pieces, rowHeights, fix, setFix]);

    // The cell-range selection is by index, not the browser's text selection: cells a drag
    // started from can leave the page. Kept with its model, so a new sheet never shows it.
  const [ranged, setRanged] = useState<{ model: SheetGridModel; range: CellRange | null }>({ model, range: null });
  const range = ranged.model === model ? ranged.range : null;
  const setRange = useCallback((r: CellRange | null) => setRanged({ model, range: r }), [model]);
  const rangeRef = useRef(range); rangeRef.current = range;
  const selRef = useRef(sel); selRef.current = sel;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

    // The scroller's box is read once per drag.
  const cellAtPoint = useCallback((box: DOMRect, clientX: number, clientY: number): { r: number; c: number } | null => {
    const el = scrollerRef.current;
    if (!el) return null;
    const x = clientX - box.left + el.scrollLeft - GUTTER_W;
    const y = clientY - box.top + el.scrollTop - HEADER_H;
    return { r: indexAt(geo.rowOffsets, Math.max(0, y)), c: indexAt(geo.colOffsets, Math.max(0, x)) };
  }, [geo]);

  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => { endDrag.current?.(); }, []);

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const td = (e.target as Element).closest?.('td[data-r]');
    if (!td) return;
    const cell = { r: Number(td.getAttribute('data-r')), c: Number(td.getAttribute('data-c')) };
    scrollerRef.current?.focus({ preventScroll: true });
    // Shift+click: the rectangle from the selected cell to this one.
    if (e.shiftKey && selRef.current) {
      e.preventDefault();
      const a = selRef.current;
      setRange({ r0: Math.min(a.r, cell.r), c0: Math.min(a.c, cell.c), r1: Math.max(a.r, cell.r), c1: Math.max(a.c, cell.c) });
      return;
    }
    endDrag.current?.();
    setRange(null);
    const el = scrollerRef.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    const d = { anchor: cell, moved: false, x: e.clientX, y: e.clientY, raf: null as number | null };
    const extend = () => {
      const at = cellAtPoint(box, d.x, d.y);
      if (!at) return;
      if (!d.moved && at.r === d.anchor.r && at.c === d.anchor.c) return;
      if (!d.moved) {
                // Left the first cell: a rectangle drag now, not text selection.
        d.moved = true;
        onSelectRef.current(d.anchor.r, d.anchor.c);
        window.getSelection()?.removeAllRanges();
        el.style.userSelect = 'none';
      }
      setRange({ r0: Math.min(d.anchor.r, at.r), c0: Math.min(d.anchor.c, at.c), r1: Math.max(d.anchor.r, at.r), c1: Math.max(d.anchor.c, at.c) });
    };
        // Own edge-scrolling: the browser's stops once text selection is cancelled.
    const tick = () => {
      d.raf = null;
      const edge = 36;
      const dy = d.y < box.top + HEADER_H + edge ? d.y - (box.top + HEADER_H + edge) : d.y > box.bottom - edge ? d.y - (box.bottom - edge) : 0;
      const dx = d.x < box.left + GUTTER_W + edge ? d.x - (box.left + GUTTER_W + edge) : d.x > box.right - edge ? d.x - (box.right - edge) : 0;
      if (d.moved && (dx || dy)) {
        el.scrollTop += Math.max(-60, Math.min(60, dy / 2));
        el.scrollLeft += Math.max(-60, Math.min(60, dx / 2));
        extend();
      }
      d.raf = requestAnimationFrame(tick);
    };
        // Also stop on blur or a buttonless move: a mouse-up the page never saw.
    const stop = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', stop);
      window.removeEventListener('blur', stop);
      if (d.raf != null) cancelAnimationFrame(d.raf);
      d.raf = null;
      el.style.userSelect = '';
      endDrag.current = null;
    };
    function move(ev: MouseEvent) {
      if (ev.buttons === 0) { stop(); return; }
      d.x = ev.clientX; d.y = ev.clientY; extend();
    }
    endDrag.current = stop;
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', stop);
    window.addEventListener('blur', stop);
    d.raf = requestAnimationFrame(tick);
  }, [cellAtPoint, setRange]);

  const copyText = useCallback((): string | null => {
    const isCovered = (r: number, c: number) => geo.mergeIndex.covered.has(keyOf(r, c));
    const rg = rangeRef.current;
    if (rg) return rangeToTsv(model, isCovered, rg.r0, rg.c0, rg.r1, rg.c1);
    if (selRef.current) return rangeToTsv(model, isCovered, selRef.current.r, selRef.current.c, selRef.current.r, selRef.current.c);
    return null;
  }, [model, geo]);

  const copy = useCallback((e: React.ClipboardEvent) => {
        // The user's own text selection wins over an older range.
    if (window.getSelection()?.toString()) return;
    const text = copyText();
    if (text == null) return;
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
  }, [copyText]);

    // The right-click Copy (build-menu.ts) asks for the range's text.
  useEffect(() => {
    if (!range) return undefined;
    return registerSheetSelection(() => rangeToTsv(model, (r, c) => geo.mergeIndex.covered.has(keyOf(r, c)), range.r0, range.c0, range.r1, range.c1));
  }, [range, model, geo]);

  const onKeyDown = useCallback((e: React.KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setRange({ r0: 0, c0: 0, r1: model.rowCount - 1, c1: model.colCount - 1 });
    } else if (e.key === 'Escape' && rangeRef.current) {
      setRange(null);
    }
  }, [model]);

    // Find: scroll to a cell and hand back its <td> (artifact-find-bridge.ts).
  useImperativeHandle(handleRef, () => ({
    reveal: (r, c) => {
      const el = scrollerRef.current;
      if (!el) return Promise.resolve(null);
      const top = geo.rowOffsets[r] + HEADER_H, left = geo.colOffsets[c] + GUTTER_W;
      const h = rowHeights[r], w = colWidths[c];
      const { h: vh, w: vw } = view.current;
      const seen = top - el.scrollTop >= HEADER_H && top + h - el.scrollTop <= vh && left - el.scrollLeft >= GUTTER_W && left + w - el.scrollLeft <= vw;
      if (!seen) {
        el.scrollTop = Math.max(0, top - vh / 2);
        el.scrollLeft = Math.max(0, left - vw / 2);
      }
      recompute();
      return new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(() => {
        res(el.querySelector<HTMLElement>(`td[data-r="${r}"][data-c="${c}"]`));
      })));
    },
  }), [geo, rowHeights, colWidths, recompute]);

    // One delegated handler keeps the memoised rows' props stable.
  const pick = useCallback((e: React.MouseEvent) => {
    const td = (e.target as Element).closest?.('td[data-r]');
    if (!td) return;
    onSelectRef.current(Number(td.getAttribute('data-r')), Number(td.getAttribute('data-c')));
  }, []);

  const totalW = GUTTER_W + geo.colOffsets[colCount];

  return (
    <div
            // The insets keep the sticky headers solid: the fade starts just past them.
      className="scroll-mask flex-1 overflow-auto" ref={scrollerRef} onScroll={recompute} tabIndex={0}
      onKeyDown={onKeyDown} onCopy={copy} style={SCROLLER_STYLE} {...scrollerProps}
    >
      <table
        style={{ borderCollapse: 'collapse', tableLayout: 'fixed', fontSize: 13, width: totalW }}
        aria-rowcount={rowCount + 1} aria-colcount={colCount + 1}
      >
        <colgroup>
          <col style={{ width: GUTTER_W }} />
          {colWidths.map((w, i) => <col key={i} style={{ width: w }} />)}
        </colgroup>
        <thead>
          <tr style={{ height: HEADER_H }} aria-rowindex={1}>
            <th style={gutterCornerStyle} aria-colindex={1} />
            {header.map((it, i) => it.kind === 'gap'
              ? <th key={`g${i}`} colSpan={it.span} style={{ ...gapCell, background: GUTTER_BG, position: 'sticky', top: 0, zIndex: 3 }} aria-hidden />
              : <th key={it.c} style={gutterTopStyle} aria-colindex={it.c + 2}>{colLetter(it.c + 1)}</th>)}
          </tr>
        </thead>
        <tbody onClick={pick} onMouseDown={onMouseDown} onContextMenu={selectOnContextMenu ? pick : undefined}>
          {pieces.map((p: GridPiece, i) => {
            if (p.kind === 'gap') return <tr key={`gap${i}`} aria-hidden style={{ height: p.height }}><td colSpan={colCount + 1} style={{ ...gapCell, height: p.height }} /></tr>;
            const inRange = range && p.r >= range.r0 && p.r <= range.r1;
            return (
              <Row
                key={p.r} r={p.r} height={rowHeights[p.r]} items={p.items} selCol={sel?.r === p.r ? sel.c : -1}
                rc0={inRange ? range.c0 : -1} rc1={inRange ? range.c1 : -1} model={model}
              />
            );
          })}
        </tbody>
      </table>
      {footer}
    </div>
  );
});
