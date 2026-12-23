import { useCallback, useEffect, useMemo, useRef, useState, CSSProperties } from 'react';
import type { ArtifactViewProps } from './types';
import { BinaryContent, CenterLoading } from './BinaryContent';
import { UnreadableFile } from './UnreadableFile';
import {
  colLetter, formatCellNumber, cellRawValue, cellStyleToCss, colWidthToPx, parseMerges,
} from './exceljs-cell';
import { evalFormula, type CellValue } from './xlsx-formula';
import { MAX_ROWS, MAX_COLS } from './xlsx-extract';
import { parseXlsx, XlsxParseTimeoutError } from './xlsx-parse-jobs';
// Theme-tinted "paper" constants shared with CsvView (sheet-theme.ts). Cell comments use the
// markdown/Word comment layout; each <td> carries its address in data-cell.
import { onSheetReveal } from '../comments/sheet-reveal';
import { CommentableDocument } from '../comments/CommentableDocument';
import { PAPER, FBAR_BG, TAB_BG, GRID, SEL, NOTE_FG, NOTE_BG, largeSheetNote } from './sheet-theme';
import { SheetGrid, type GridCell, type Selection, type SheetGridHandle, type SheetGridModel } from './SheetGrid';
import { ColumnFitter, fontsReady, useFontEpoch } from './sheet-measure';
import { ROW_H, type MergeBox } from './sheet-window';
import { useDocComments } from '../../state/doc-comments-store';
import { registerSheetFind, requestFindRewalk } from './artifact-find-bridge';

// Safety caps against a pathological file (MAX_ROWS / MAX_COLS live in xlsx-extract.ts).
// The grid is padded past the used range so it reads like a spreadsheet.
const MIN_ROWS = 50;
const MIN_COLS = 26; // A … Z


interface CellVM {
  r: number; c: number;
  display: string;
  css: CSSProperties;
  align: 'left' | 'right' | 'center';
  colSpan: number; rowSpan: number;
  formula: string | null;
}
interface SheetVM {
  name: string;
  /** What SheetGrid draws: sizes, merges, and a per-visible-cell builder. */
  model: SheetGridModel;
  /** One cell, 1-based (the formula bar reads it). Built on first ask and kept. */
  cellAt: (r: number, c: number) => CellVM;
  truncated: boolean;
  rowsTruncated: boolean;
  colsTruncated: boolean;
}

// The grid draws only visible cells, so every column width and row height must be known up
// front, sized from the text each cell will SHOW (sheet-measure.ts).
const CELL_PAD_PX = 18;
const CHAR_PX = 7.4;         // wrapped-row estimate only; the grid measures a wrapped row once drawn
const LINE_H = 16;
const SLICE_MS = 20;         // the build yields to the page about this often (see buildSheetAsync)

/** What a stored value looks like before formatting, for the long-text and wrapped-row estimates. */
function plainLength(text: string): number { return text.length; }

/**
 * Builds a sheet as a generator that yields between rows: formatting every cell's shown text
 * costs ~0.5 s on a 2,000 x 100 sheet, so buildSheetAsync runs it in slices.
 */
function* buildSheetSteps(ws: any): Generator<void, SheetVM, void> {
  // usedRows/usedCols = the populated range; rowCount/colCount = what is rendered.
  const usedRows = Math.min(ws.rowCount || 0, MAX_ROWS);
  const usedCols = Math.min(ws.columnCount || 0, MAX_COLS);
  const rowCount = Math.min(Math.max(usedRows, MIN_ROWS), MAX_ROWS);
  const colCount = Math.min(Math.max(usedCols, MIN_COLS), MAX_COLS);
  const rowsTruncated = (ws.rowCount || 0) > MAX_ROWS;
  const colsTruncated = (ws.columnCount || 0) > MAX_COLS;
  const truncated = rowsTruncated || colsTruncated;
  const merges = parseMerges(ws.model?.merges);

  // Generated files (openpyxl/pandas) store formulas without cached results, so compute them:
  // memoized, cycle-guarded, preferring a cached result.
  const memo = new Map<string, CellValue>();
  const inProgress = new Set<string>();
  function resolveAddr(addr: string): CellValue {
    if (memo.has(addr)) return memo.get(addr)!;
    if (inProgress.has(addr)) return 0; // circular ref → treat as 0 (Excel errors; we degrade)
    inProgress.add(addr);
    let out: CellValue = null;
    const m = addr.match(/^([A-Z]+)(\d+)$/);
    if (m) {
      let col = 0;
      for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
      const row = parseInt(m[2], 10);
      if (row >= 1 && row <= usedRows && col >= 1 && col <= usedCols) {
        const cell = ws.getCell(row, col);
        const v = cell.value;
        if (v != null && typeof v === 'object' && !(v instanceof Date)) {
          if ('result' in v && (v as any).result != null && typeof (v as any).result !== 'object') {
            out = (v as any).result;
          } else if (cell.formula) {
            try { out = evalFormula(cell.formula, resolveAddr, { rows: usedRows, cols: usedCols }); } catch { out = null; }
          } else if ('richText' in v) {
            out = (v as any).richText.map((t: any) => t.text).join('');
          } else if ('text' in v) {
            out = String((v as any).text);
          }
        } else if (!(v instanceof Date)) {
          out = (v as number | string | boolean | null) ?? null;
        }
      }
    }
    inProgress.delete(addr);
    memo.set(addr, out);
    return out;
  }

  // The shown text of a cell and whether it is a number (right-aligned), exactly as the old table showed it.
  const showOf = (r: number, c: number, cell: any): { display: string; isNumber: boolean } => {
    const isFormula = !!cell.formula;
    // Show the computed value, not the { formula } object.
    const resolved = isFormula ? resolveAddr(`${colLetter(c)}${r}`) : null;
    const display = isFormula ? formatCellNumber(resolved, cell.numFmt) : formatCellNumber(cell.value, cell.numFmt);
    const isNumber = isFormula ? typeof resolved === 'number' : cellRawValue(cell.value).isNumber;
    return { display, isNumber };
  };

  // ONE pass: shown text (and lower-case copy for Find), column widths, wrapped cells.
  const texts: Array<Array<string | undefined> | undefined> = new Array(usedRows);
  const lowers: Array<Array<string | undefined> | undefined> = new Array(usedRows);
  const fit = new ColumnFitter(colCount);
  const wrapped: Array<{ r: number; c: number; text: string }> = [];
  let sliceStart = performance.now();
  for (let r = 1; r <= usedRows; r++) {
    const row = ws.findRow(r);
    if (row) {
      const rowTexts: Array<string | undefined> = [];
      const rowLowers: Array<string | undefined> = [];
      row.eachCell({ includeEmpty: false }, (cell: any, c: number) => {
        if (c > usedCols || merges.covered.has(`${r}:${c}`)) return; // a cell under a merge shows nothing
        const { display, isNumber } = showOf(r, c, cell);
        rowTexts[c - 1] = display;
        rowLowers[c - 1] = display.toLowerCase();
        const span = merges.masters.get(`${r}:${c}`);
        if (span && span.colSpan > 1) return; // a wide merged cell does not size one column
        if (cell.alignment?.wrapText) { wrapped.push({ r, c, text: display }); return; } // wrapped text grows the ROW
        fit.observe(c - 1, display, isNumber && !cell.alignment?.horizontal);
      });
      texts[r - 1] = rowTexts;
      lowers[r - 1] = rowLowers;
    }
    if (performance.now() - sliceStart > SLICE_MS) { yield; sliceStart = performance.now(); }
  }

  // Column widths: the file's own, widened to fit the shown text.
  const colWidths: number[] = [];
  for (let c = 1; c <= colCount; c++) colWidths.push(fit.width(c - 1, c <= usedCols ? colWidthToPx(ws.getColumn(c)?.width) : 80));
  // A row with a wrapped cell gets a minimum estimate; the grid measures it once drawn.
  const rowHeights = new Array<number>(rowCount).fill(ROW_H);
  for (const { r, c, text } of wrapped) {
    const room = Math.max(20, colWidths[c - 1] - CELL_PAD_PX);
    let lines = 0;
    for (const part of text.split('\n')) lines += Math.max(1, Math.ceil((plainLength(part) * CHAR_PX) / room));
    if (lines > 1) rowHeights[r - 1] = Math.max(rowHeights[r - 1], lines * LINE_H + 8);
  }

  // Styles are converted only for cells actually drawn or asked for, then kept.
  const made = new Map<number, CellVM>();
  const textOf = (r: number, c: number): string => texts[r - 1]?.[c - 1] ?? '';
  const cellAt = (r: number, c: number): CellVM => {
    const key = r * 4096 + c;
    const hit = made.get(key);
    if (hit) return hit;
    let vm: CellVM;
    // Padding cell: no ExcelJS getCell, which would bloat its model.
    if (r > usedRows || c > usedCols) {
      vm = { r, c, display: '', css: {}, align: 'left', colSpan: 1, rowSpan: 1, formula: null };
    } else {
      const cell = ws.getCell(r, c);
      const covered = merges.covered.has(`${r}:${c}`);
      const css = cellStyleToCss(cell);
      const isNumber = covered ? false : showOf(r, c, cell).isNumber;
      const align: CellVM['align'] = (css.textAlign as any) || (isNumber ? 'right' : 'left');
      const span = merges.masters.get(`${r}:${c}`);
      vm = {
        r, c, display: covered ? '' : textOf(r, c), css, align,
        colSpan: span?.colSpan ?? 1, rowSpan: span?.rowSpan ?? 1, formula: cell.formula ? `=${cell.formula}` : null,
      };
    }
    made.set(key, vm);
    return vm;
  };

  // Merges as 0-based boxes for the grid.
  const boxes: MergeBox[] = [];
  for (const [key, span] of merges.masters) {
    const [r, c] = key.split(':').map(Number);
    boxes.push({ r0: r - 1, c0: c - 1, r1: r - 1 + span.rowSpan - 1, c1: c - 1 + span.colSpan - 1 });
  }

  const model: SheetGridModel = {
    rowCount, colCount, colWidths, rowHeights, merges: boxes,
    usedRows, usedCols,
    wrapRows: new Set(wrapped.map((w) => w.r - 1)),
    text: (r0, c0) => textOf(r0 + 1, c0 + 1),
    // Every cell's shown text, so Find never depends on what has been drawn.
    findCells: (q) => {
      const out: Array<[number, number]> = [];
      for (let r = 0; r < lowers.length; r++) {
        const row = lowers[r];
        if (!row) continue;
        for (let c = 0; c < row.length; c++) if (row[c] !== undefined && row[c]!.includes(q)) out.push([r, c]);
      }
      return out;
    },
    cell: (r0, c0): GridCell => {
      const cell = cellAt(r0 + 1, c0 + 1);
      const style: CSSProperties = {
        borderTop: `1px solid ${GRID}`, borderRight: `1px solid ${GRID}`,
        borderBottom: `1px solid ${GRID}`, borderLeft: `1px solid ${GRID}`,
        padding: '2px 8px', lineHeight: `${LINE_H}px`, whiteSpace: 'nowrap', cursor: 'cell',
        overflow: 'hidden', textOverflow: 'ellipsis',
        textAlign: cell.align, fontVariantNumeric: cell.align === 'right' ? 'tabular-nums' : undefined,
        ...cell.css,
      };
      // title: the full text on hover when it may not fit
      return { text: cell.display, style, addr: `${colLetter(c0 + 1)}${r0 + 1}`, title: cell.display.length > 40 ? cell.display : undefined };
    },
  };
  return { name: ws.name || 'Sheet', model, cellAt, truncated, rowsTruncated, colsTruncated };
}

// Exported for tests (no file parsing).
export function buildSheet(ws: any): SheetVM {
  const it = buildSheetSteps(ws);
  for (;;) { const r = it.next(); if (r.done) return r.value; }
}

/** Thrown inside a build that was cancelled (the viewer closed, another file or tab opened). */
class BuildCancelled extends Error { constructor() { super('cancelled'); } }

/**
 * Hand the thread back for one task. Not setTimeout(0): Chromium holds nested zero-delay
 * timers to 4 ms, which adds up over ~25 slices.
 */
let channel: MessageChannel | null = null;
export function yieldToPage(): Promise<void> {
  const sched = (globalThis as any).scheduler;
  if (sched?.postTask) return sched.postTask(() => undefined, { priority: 'user-visible' });
  if (typeof MessageChannel !== 'undefined') {
    channel ??= new MessageChannel();
    const ch = channel;
    return new Promise((res) => { ch.port1.onmessage = () => res(); ch.port2.postMessage(0); });
  }
  return new Promise((res) => setTimeout(res, 0));
}

/** The same build in ~20 ms slices, so a big sheet never freezes the page. */
export async function buildSheetAsync(ws: any, token: { cancelled: boolean } = { cancelled: false }): Promise<SheetVM> {
  // Widths are measured in the page's font: give a theme's web font a bounded moment to
  // arrive (a later one re-sizes anyway via useFontEpoch).
  await fontsReady(1500);
  const it = buildSheetSteps(ws);
  for (;;) {
    if (token.cancelled) throw new BuildCancelled();
    const r = it.next();
    if (r.done) return r.value;
    await yieldToPage();
  }
}

/**
 * One build per worksheet at a time, and every build can be stopped, so closing the viewer or
 * opening another file stops the work.
 */
export function createSheetBuilder() {
  const jobs = new Map<object, { promise: Promise<SheetVM>; token: { cancelled: boolean } }>();
  return {
    get(ws: object): Promise<SheetVM> {
      let job = jobs.get(ws);
      if (!job) {
        const token = { cancelled: false };
        const made = { promise: buildSheetAsync(ws, token), token };
        job = made;
        jobs.set(ws, made);
        made.promise.then(() => { if (jobs.get(ws) === made) jobs.delete(ws); }, () => { if (jobs.get(ws) === made) jobs.delete(ws); });
      }
      return job.promise;
    },
    cancel(ws: object) { const j = jobs.get(ws); if (j) { j.token.cancelled = true; jobs.delete(ws); } },
    cancelAll() { for (const j of jobs.values()) j.token.cancelled = true; jobs.clear(); },
    inFlight: () => jobs.size,
  };
}

export function XlsxView({ absolutePath, path, commentsMode, onOpenComments, focusThreadId, projectRoot }: ArtifactViewProps) {
  // BinaryContent owns the byte read and remounts per file.
  return (
    <BinaryContent absolutePath={absolutePath} noun="spreadsheet">
      {(bytes) => (
        <CommentableDocument
          path={path}
          commentsMode={commentsMode}
          onOpenComments={onOpenComments}
          focusThreadId={focusThreadId}
          projectRoot={projectRoot}
          source="sheet"
          fill
        >
          <XlsxSheets bytes={bytes} absolutePath={absolutePath} path={path} projectRoot={projectRoot} />
        </CommentableDocument>
      )}
    </BinaryContent>
  );
}

// Cell address "C4" -> 0-based [row, col]; null for anything else.
function parseAddr(addr: string | undefined): [number, number] | null {
  const m = addr?.match(/^([A-Z]+)(\d+)$/);
  if (!m) return null;
  let col = 0;
  for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
  return [parseInt(m[2], 10) - 1, col - 1];
}

function XlsxSheets({ bytes, absolutePath, path, projectRoot }: { bytes: Uint8Array; absolutePath: string; path: string; projectRoot?: string }) {
  // Raw ExcelJS worksheets; each becomes a SheetVM only when its tab is shown.
  const [sheets, setSheets] = useState<Array<{ name: string; ws: any }> | null>(null);
  const [active, setActive] = useState(0);
  const [sel, setSel] = useState<Selection | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  // The tab on screen, so a changed file reopens on it.
  const shownName = useRef<string | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    // Parsed in a worker (a big sheet froze the page); cancelling stops it.
    const job = parseXlsx(bytes);
    job.promise.then((all) => {
      if (cancelled) return;
      const built = all.map((ws) => ({ name: ws.name || 'Sheet', ws }));
      setSheets(built.length ? built : null);
      const same = built.findIndex((s) => s.name === shownName.current);
      setActive(Math.max(same, 0));
      if (same < 0) setSel(null);
      setTimedOut(false);
      setParseError(built.length ? null : 'empty');
    }, (e: any) => {
      if (cancelled) return;
      setParseError(String(e?.message ?? e));
      setTimedOut(e instanceof XlsxParseTimeoutError);
    });
    return () => { cancelled = true; job.cancel(); };
  }, [bytes]);

  // A comment on another tab asks for that tab to be shown (comments/sheet-reveal.ts).
  useEffect(() => onSheetReveal(path, (name) => {
    const i = sheets?.findIndex((s) => s.name === name) ?? -1;
    if (i >= 0) { setActive(i); setSel(null); }
  }), [path, sheets]);

  // Built sheets are cached per worksheet and per font epoch.
  const epoch = useFontEpoch();
  const vmCache = useRef<{ epoch: number; map: WeakMap<object, SheetVM> }>({ epoch, map: new WeakMap() });
  if (vmCache.current.epoch !== epoch) vmCache.current = { epoch, map: new WeakMap() };
  const builder = useRef<ReturnType<typeof createSheetBuilder> | undefined>(undefined);
  builder.current ??= createSheetBuilder();
  const [, setBuiltTick] = useState(0);
  const entry = sheets?.[active];
  shownName.current = entry?.name;
  // While a changed file's tab is being built, the old grid stays, with its scroll place.
  const lastShown = useRef<SheetVM | undefined>(undefined);
  const sheet = (entry ? vmCache.current.map.get(entry.ws) : undefined)
    ?? (lastShown.current?.name === entry?.name ? lastShown.current : undefined);
  lastShown.current = sheet;
  useEffect(() => {
    if (!entry || vmCache.current.map.has(entry.ws)) return undefined;
    let live = true;
    const b = builder.current!;
    const map = vmCache.current.map;
    b.get(entry.ws).then((vm) => {
      map.set(entry.ws, vm);
      if (live) setBuiltTick((t) => t + 1);
    }).catch((e) => { if (live && !(e instanceof BuildCancelled)) setParseError(String(e?.message ?? e)); });
    return () => { live = false; b.cancel(entry.ws); };
  }, [entry, epoch]);
  useEffect(() => () => { builder.current?.cancelAll(); }, []);
  // Formula bar contents for the selected cell: its formula if any, else value.
  const selInfo = useMemo(() => {
    if (!sheet || !sel) return { addr: '', content: '', isFormula: false };
    const vm = sheet.cellAt(sel.r + 1, sel.c + 1);
    return {
      addr: `${colLetter(sel.c + 1)}${sel.r + 1}`,
      content: vm.formula ?? vm.display ?? '',
      isFormula: !!vm.formula,
    };
  }, [sheet, sel]);

  // Commented cells stay in the page when off screen: the highlighter looks in the DOM, so an
  // undrawn cell would read as detached. A comment with no sheet name matches any tab.
  const { comments } = useDocComments(path, projectRoot);
  const pinKey = (comments ?? [])
    .filter((c) => c.cell && (!c.sheet || c.sheet === sheet?.name))
    .map((c) => c.cell).sort().join(',');
  const commentPins = useMemo(
    () => (pinKey ? pinKey.split(',').map(parseAddr).filter((p): p is [number, number] => !!p) : []),
    [pinKey],
  );
  // Ctrl+F: the find bar counts matches in the data (artifact-find-bridge.ts).
  const gridRef = useRef<SheetGridHandle>(null);
  useEffect(() => {
    if (!sheet) return undefined;
    let q = '', matches: Array<[number, number]> = [];
    const off = registerSheetFind({
      search: (query) => { const lq = query.toLowerCase(); if (lq !== q) { q = lq; matches = sheet.model.findCells(lq); } return matches.length; },
      reveal: (i) => { const m = matches[i]; return m && gridRef.current ? gridRef.current.reveal(m[0], m[1]) : Promise.resolve(null); },
    });
    requestFindRewalk();
    return off;
  }, [sheet]);
  const select = useCallback((r: number, c: number) => setSel({ r, c }), []);

  // Only the 60-second limit has a known cause, so only it gets the extra sentence.
  if (parseError) {
    return timedOut
      ? <UnreadableFile absolutePath={absolutePath} message="Couldn’t open this spreadsheet. This spreadsheet took too long to open." />
      : <UnreadableFile absolutePath={absolutePath} message="Couldn’t open this spreadsheet" unknownCause={parseError} />;
  }
  if (!sheets) return <CenterLoading what="spreadsheet" />;

  return (
    <div className="flex flex-col h-full" style={{ background: PAPER, color: '#1d1d1d' }}>
      {/* Formula bar — Name Box + fx + selected cell contents (reveals formulas). */}
      <div className="flex items-center gap-2 shrink-0" style={{ background: FBAR_BG, borderBottom: `1px solid ${GRID}`, padding: '5px 8px' }}>
        <span style={{ minWidth: 60, textAlign: 'center', fontSize: 12, background: '#ffffff', border: `1px solid ${GRID}`, borderRadius: 4, padding: '2px 6px' }}>
          {selInfo.addr || '—'}
        </span>
        <span style={{ color: '#999', fontStyle: 'italic', fontSize: 13, paddingRight: 6, borderRight: `1px solid ${GRID}` }}>fx</span>
        {/* the whole value, wrapped, scrolling after about four lines */}
        <span className="scroll-mask" style={{ fontSize: 13, fontFamily: '"Cascadia Code", Consolas, monospace', color: selInfo.isFormula ? '#1a6dc4' : '#1d1d1d', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 76, overflowY: 'auto', minWidth: 0 }}>
          {selInfo.content}
        </span>
      </div>

      {/* data-sheet / data-sheet-count: a comment on another tab must not land on this tab's C4
          (use-quote-marks.ts cellSelector); the right-click menu names the tab (build-menu.ts). */}
      {!sheet ? <div className="flex-1"><CenterLoading what="sheet" /></div> : (
      <SheetGrid
        ref={gridRef}
        model={sheet.model}
        sel={sel}
        onSelect={select}
        pins={commentPins}
        selectOnContextMenu
        scrollerProps={{ 'data-sheet': sheet.name, 'data-sheet-count': sheets.length }}
        footer={sheet.truncated && (
          // Wording shared with CsvView (sheet-theme.ts).
          <div style={{ padding: '8px 12px', fontSize: 12, color: NOTE_FG, background: NOTE_BG }}>
            {largeSheetNote(sheet.rowsTruncated, sheet.colsTruncated, MAX_ROWS, MAX_COLS)}
          </div>
        )}
      />)}

      {/* Sheet tabs (bottom, like Excel) */}
      {sheets.length > 1 && (
        <div className="flex items-stretch shrink-0" style={{ background: TAB_BG, borderTop: `1px solid ${GRID}`, fontSize: 12 }}>
          {sheets.map((s, i) => (
            <button
              key={s.name + i}
              onClick={() => { setActive(i); setSel(null); }}
              style={{
                padding: '5px 16px', borderRight: `1px solid ${GRID}`,
                color: i === active ? SEL : '#555', fontWeight: i === active ? 600 : 400,
                background: i === active ? PAPER : 'transparent',
                borderTop: i === active ? `2px solid ${SEL}` : '2px solid transparent',
              }}
            >
              {s.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
