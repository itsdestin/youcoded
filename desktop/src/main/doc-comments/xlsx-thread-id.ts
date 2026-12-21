// The Excel comment thread id scheme, split out of xlsx-comments.ts.
// WHY (launch speed, 2026-12-01): these are pure string helpers. xlsx-comments.ts pulls in jszip and
// linkedom (~100 ms of load); live-comments.ts only needs these, so they live here and the heavy file
// loads the first time a real Excel comment is read or written.

// A1-style reference, 1-3 letters then 1-7 digits — generous enough for any
// real worksheet (Excel's own max column is XFD, max row 1,048,576) while
// still rejecting a malformed or empty string outright.
const CELL_ADDRESS_RE = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/;

export function isValidCellAddress(addr: string): boolean {
  return CELL_ADDRESS_RE.test(addr);
}

/** Pre-written regex (design review round 2, F2) — parse from the LEFT,
 *  splitting on exactly the first TWO hyphens; the remainder (group 3),
 *  regardless of how many hyphens it itself contains, is the GUID verbatim,
 *  NEVER itself split further. A naive `id.split('-')` would destructure only
 *  the GUID's own first hyphen-delimited segment, silently truncating it.
 *  `shared-fixtures/doc-comments/id-parse-test-vectors.json` is the shared
 *  contract both this module and a future Kotlin port (T18/T19) read
 *  directly in their own pinning tests. */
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

