// Opens a spreadsheet for the preview. The viewer draws only rows 1..MAX_ROWS, but ExcelJS builds every cell of every
// row first (300,000 rows: ~10 s), so long sheets are cut short inside the zip before it reads them.
import JSZip from 'jszip';
import { Workbook } from 'exceljs';
import { MAX_ROWS } from './xlsx-extract';

/** Smaller files read quickly anyway and are never rewritten. */
export const TRIM_MIN_BYTES = 200_000;

const columnNumber = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);

/**
 * One worksheet's XML without the rows after `maxRows`, or null to leave it alone (short, or written in a way this
 * does not expect). The viewer still needs the sheet's real size, so one stand-in cell keeps the last row number and
 * the widest dropped column.
 */
export function trimSheetXml(xml: string, maxRows: number): string | null {
  if (xml.includes('<!--') || xml.includes('<![CDATA[')) return null;
  const open = xml.indexOf('<sheetData>');
  const close = xml.indexOf('</sheetData>');
  if (open < 0 || close < 0) return null;
  const rowTag = /<row(?=[\s/>])[^>]*>/g;
  rowTag.lastIndex = open;
  let cutAt = -1, last = 0, maxCol = 0, maxLetters = '';
  let droppedAt = -1; // start of the dropped row not yet looked at
  for (;;) {
    const m = rowTag.exec(xml);
    const row = m && m.index < close ? m : null;
    if (droppedAt >= 0) {
      const seg = xml.slice(droppedAt, row ? row.index : close);
      if (/<c[/>]/.test(seg)) return null; // cells without a position: their column cannot be read here
      const cell = seg.lastIndexOf('<c ');
      if (cell >= 0) {
        const ref = /^<c r="([A-Z]{1,3})\d/.exec(seg.slice(cell, cell + 16));
        if (!ref) return null;
        const col = columnNumber(ref[1]);
        // A row of blank styled cells does not widen the sheet (ExcelJS's columnCount).
        if (col > maxCol && (/<(?:v|f|is)[\s/>]/.test(seg) || /<c (?![^>]*\ss="[1-9])/.test(seg))) { maxCol = col; maxLetters = ref[1]; }
      }
    }
    if (!row) break;
    const r = Number(/\sr="(\d+)"/.exec(row[0])?.[1]);
    if (!(r > last)) return null; // unnumbered or out of order
    last = r;
    if (r > maxRows) {
      if (cutAt < 0) cutAt = row.index;
      droppedAt = row.index;
    }
  }
  if (cutAt < 0) return null;
  const standIn = maxCol ? `<row r="${last}"><c r="${maxLetters}${last}"><v>0</v></c></row>` : `<row r="${last}"/>`;
  return xml.slice(0, cutAt) + standIn + xml.slice(close);
}

/** The workbook with every long sheet cut short, or null when there is nothing to cut. */
async function trimLongSheets(bytes: Uint8Array | ArrayBuffer): Promise<Uint8Array | null> {
  const zip = await JSZip.loadAsync(bytes);
  let changed = false;
  for (const file of zip.file(/^xl\/worksheets\/[^/]+\.xml$/)) {
    const cut = trimSheetXml(await file.async('string'), MAX_ROWS);
    if (cut === null) continue;
    zip.file(file.name, cut);
    changed = true;
  }
  return changed ? zip.generateAsync({ type: 'uint8array', compression: 'STORE' }) : null;
}

async function load(bytes: Uint8Array | ArrayBuffer): Promise<Workbook> {
  const wb = new Workbook();
  await wb.xlsx.load(bytes as any);
  return wb;
}

export async function readWorkbook(bytes: Uint8Array | ArrayBuffer, minTrimBytes = TRIM_MIN_BYTES): Promise<Workbook> {
  if (bytes.byteLength >= minTrimBytes) {
    try {
      const cut = await trimLongSheets(bytes);
      if (cut) return await load(cut);
    } catch { /* benign: the full read below answers, and reports a file that is really broken */ }
  }
  return load(bytes);
}
