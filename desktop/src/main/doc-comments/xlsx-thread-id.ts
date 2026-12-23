// The Excel comment thread id scheme. Pure strings, apart from xlsx-comments.ts so live-comments.ts
// does not load jszip and linkedom at startup.

// A1 reference: Excel's maximum is XFD1048576.
const CELL_ADDRESS_RE = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/;

export function isValidCellAddress(addr: string): boolean {
  return CELL_ADDRESS_RE.test(addr);
}

/** Splits on the first two hyphens only: the GUID keeps its own. The vectors in
 *  shared-fixtures/doc-comments/id-parse-test-vectors.json pin it. */
const XLSX_THREAD_ID_RE = /^xt-(\d+)-([^-]+)-(.+)$/;

export function parseXlsxThreadId(id: string): { sheetId: number; cell: string; guid: string } | null {
  const m = XLSX_THREAD_ID_RE.exec(id);
  if (!m) return null;
  const sheetId = Number.parseInt(m[1], 10);
  if (Number.isNaN(sheetId) || !isValidCellAddress(m[2])) return null;
  return { sheetId, cell: m[2], guid: m[3] };
}

export function buildXlsxThreadId(sheetId: number, cell: string, guidBraced: string): string {
  return `xt-${sheetId}-${cell}-${guidBraced.replace(/[{}]/g, '')}`;
}

