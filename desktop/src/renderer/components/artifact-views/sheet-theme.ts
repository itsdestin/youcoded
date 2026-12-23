// Shared look of the spreadsheet viewers. The "paper" stays light (file fills and dark text
// assume it), tinted by the theme accent.
export const PAPER = 'color-mix(in srgb, var(--accent) 4%, #ffffff)';      // cell area
export const GUTTER_BG = 'color-mix(in srgb, var(--accent) 13%, #ffffff)'; // A/B/C + row gutters
export const FBAR_BG = 'color-mix(in srgb, var(--accent) 7%, #ffffff)';    // formula bar
export const TAB_BG = 'color-mix(in srgb, var(--accent) 10%, #ffffff)';    // sheet-tab strip
export const GRID = 'color-mix(in srgb, var(--accent) 16%, #d2d2d2)';      // gridlines (faintly tinted)
export const GUTTER_FG = '#5f5f5f';
export const SEL = '#217346'; // Excel green — kept for guaranteed-visible cell selection
// Truncation-note strip, shared by CsvView and XlsxView.
export const NOTE_FG = '#8a6d3b';
export const NOTE_BG = '#fcf8e3';

// The note names only the limit actually hit. A plain function so a test can check it without
// drawing 2,000 rows.
export function largeSheetNote(
  rowsTruncated: boolean, colsTruncated: boolean, maxRows: number, maxCols: number,
): string {
  const what = rowsTruncated && colsTruncated
    ? `${maxRows.toLocaleString()} rows × ${maxCols} columns`
    : rowsTruncated ? `${maxRows.toLocaleString()} rows` : `${maxCols} columns`;
  return `Large sheet — showing the first ${what}. Use “Open externally” for the full file.`;
}
