// Spreadsheet-style grid for CSV/TSV, sharing XlsxView's look (sheet-theme.ts). CSV is text,
// so it arrives through the `content` prop; no binary IPC.
import { useCallback, useEffect, useMemo, useRef, useState, CSSProperties } from 'react';
import type { ArtifactViewProps } from './types';
import { detectDelimiter, parseDelimited } from './csv-parse';
import { CenterLoading } from './BinaryContent';
import { PAPER, GRID, NOTE_FG, NOTE_BG, largeSheetNote } from './sheet-theme';
import { SheetGrid, type GridCell, type Selection, type SheetGridHandle, type SheetGridModel } from './SheetGrid';
import { ROW_H } from './sheet-window';
import { ColumnFitter, useFontEpoch } from './sheet-measure';
import { registerSheetFind, requestFindRewalk } from './artifact-find-bridge';

const MAX_ROWS = 2000;
// Safety cap, as in XlsxView: one stray delimiter inflates every row's column count. The view
// is read-only, so clipping never loses data.
const MAX_COLS = 100;
const MIN_ROWS = 50;
const MIN_COLS = 26; // A … Z

// Column widths are computed up front because the grid draws only the visible columns
// (sheet-measure.ts), and a right-aligned number is never cut short.
const MIN_COL_W = 110;
const MAX_COL_W = 300;
export function csvColumnWidths(rows: string[][], colCount: number): number[] {
  const fit = new ColumnFitter(colCount);
  for (const row of rows) for (let c = 0; c < row.length; c++) fit.observe(c, row[c], isNumeric(row[c]));
  return Array.from({ length: colCount }, (_, c) => fit.width(c, MIN_COL_W, MAX_COL_W));
}

// Right-align numeric cells like a real sheet.
const isNumeric = (v: string) => v !== '' && !Number.isNaN(Number(v));

export function CsvView({ path, content }: ArtifactViewProps) {
  const [sel, setSel] = useState<Selection | null>(null);
  const fontEpoch = useFontEpoch(); // a font/theme change re-measures the columns

  const grid = useMemo(() => {
    if (content == null) return null;
    const ext = path.split('.').pop()?.toLowerCase();
    // One row past the cap, so the note knows there is more.
    const rows = parseDelimited(content, detectDelimiter(content, ext), MAX_ROWS + 1);
    const rowsTruncated = rows.length > MAX_ROWS;
    const usedRows = rowsTruncated ? rows.slice(0, MAX_ROWS) : rows;
    const rawCols = usedRows.reduce((m, r) => Math.max(m, r.length), 0);
    const colsTruncated = rawCols > MAX_COLS;
    const usedCols = Math.min(rawCols, MAX_COLS);
    // Clip each row too, or the unused columns stay in memory.
    const used = colsTruncated ? usedRows.map((r) => r.slice(0, MAX_COLS)) : usedRows;
    const rowCount = Math.min(Math.max(used.length, MIN_ROWS), MAX_ROWS);
    const colCount = Math.max(usedCols, MIN_COLS);
    // Lower-cased once, on the first search (not on open): 200,000 short strings.
    let lower: string[][] | null = null;
    const model: SheetGridModel = {
      usedRows: used.length, usedCols,
      text: (r, c) => used[r]?.[c] ?? '',
      findCells: (q) => {
        lower ??= used.map((row) => row.map((v) => v.toLowerCase()));
        const out: Array<[number, number]> = [];
        for (let r = 0; r < lower.length; r++) {
          const row = lower[r];
          for (let c = 0; c < row.length; c++) if (row[c].includes(q)) out.push([r, c]);
        }
        return out;
      },
      rowCount, colCount,
      colWidths: csvColumnWidths(used, colCount),
      rowHeights: new Array<number>(rowCount).fill(ROW_H),
      merges: [],
      // Built only for the cells actually drawn (SheetGrid asks per visible cell).
      cell: (r, c): GridCell => {
        const value = used[r]?.[c] ?? '';
        const numeric = isNumeric(value);
        const style: CSSProperties = {
          border: `1px solid ${GRID}`,
          padding: '2px 8px', lineHeight: '16px', whiteSpace: 'nowrap', cursor: 'cell',
          maxWidth: MAX_COL_W, overflow: 'hidden', textOverflow: 'ellipsis',
          textAlign: numeric ? 'right' : 'left',
          fontVariantNumeric: numeric ? 'tabular-nums' : undefined,
        };
        return { text: value, style, title: value.length > 40 ? value : undefined };
      },
    };
    return {
      model,
      truncated: rowsTruncated || colsTruncated,
      rowsTruncated,
      colsTruncated,
    };
  }, [content, path, fontEpoch]);

  const select = useCallback((r: number, c: number) => setSel({ r, c }), []);

  // Ctrl+F: the find bar counts matches in the DATA and asks the grid to scroll to match N.
  const gridRef = useRef<SheetGridHandle>(null);
  useEffect(() => {
    if (!grid) return undefined;
    let q = '', matches: Array<[number, number]> = [];
    const off = registerSheetFind({
      search: (query) => { const lq = query.toLowerCase(); if (lq !== q) { q = lq; matches = grid.model.findCells(lq); } return matches.length; },
      reveal: (i) => { const m = matches[i]; return m && gridRef.current ? gridRef.current.reveal(m[0], m[1]) : Promise.resolve(null); },
    });
    requestFindRewalk();
    return off;
  }, [grid]);

  if (!grid) return <CenterLoading what="spreadsheet" />;

  return (
    <div className="flex flex-col h-full" style={{ background: PAPER, color: '#1d1d1d' }}>
      <SheetGrid
        model={grid.model}
        sel={sel}
        onSelect={select}
        ref={gridRef}
        footer={grid.truncated && (
          // Same wording as XlsxView (one shared function).
          <div style={{ padding: '8px 12px', fontSize: 12, color: NOTE_FG, background: NOTE_BG }}>
            {largeSheetNote(grid.rowsTruncated, grid.colsTruncated, MAX_ROWS, MAX_COLS)}
          </div>
        )}
      />
    </div>
  );
}
