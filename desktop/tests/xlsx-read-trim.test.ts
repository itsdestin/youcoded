// The preview cuts long sheets short before ExcelJS reads them. What it draws must not change.
import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { extractSheets, MAX_ROWS } from '../src/renderer/components/artifact-views/xlsx-extract';
import { readWorkbook, trimSheetXml } from '../src/renderer/components/artifact-views/xlsx-read';

async function fixture(): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const long = wb.addWorksheet('long');
  long.getColumn(2).width = 30;
  long.getColumn(3).numFmt = '0.00';
  for (let r = 1; r <= MAX_ROWS + 500; r++) long.addRow([r, `name ${r % 9}`, r / 7, new Date(2025, 0, 1), r % 2 === 0]);
  for (let r = 2; r <= 4; r++) long.getCell(r, 6).value = { formula: `A${r}*2`, result: r * 2 };
  long.getCell('G5').value = { formula: `SUM(A1:A${MAX_ROWS + 500})` }; // no saved result, reaches past the cut
  long.getCell('A1').font = { bold: true };
  long.getRow(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } };
  long.mergeCells(`H${MAX_ROWS - 2}:H${MAX_ROWS + 3}`); // across the cut
  long.mergeCells(`B${MAX_ROWS + 100}:C${MAX_ROWS + 101}`); // wholly past it
  long.getCell(MAX_ROWS + 200, 26).value = 'far column, only past the cut';
  long.getCell(MAX_ROWS + 600, 40).font = { italic: true }; // a row of blank styled cells does not widen the sheet
  long.getRow(MAX_ROWS + 900).height = 30; // a last row with no cells
  const short = wb.addWorksheet('short');
  short.addRow(['only', 'row']);
  const hidden = wb.addWorksheet('hidden');
  hidden.state = 'hidden';
  for (let r = 1; r <= MAX_ROWS + 5; r++) hidden.addRow([r]);
  return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

describe('readWorkbook', () => {
  it('draws the same thing as reading the whole file, without building the rows past the cap', async () => {
    const bytes = await fixture();
    const full = new ExcelJS.Workbook();
    await full.xlsx.load(bytes as any);
    const cut = await readWorkbook(bytes, 0);
    expect(extractSheets(cut)).toStrictEqual(extractSheets(full));
    // Count the work, not the time: the long sheet's rows past the cap were never built.
    let built = 0;
    cut.getWorksheet('long')!.eachRow(() => { built++; });
    expect(built).toBeLessThan(MAX_ROWS + 20);
  }, 60_000);

  it('cuts a real sheet part and keeps its true size', async () => {
    const zip = await JSZip.loadAsync(await fixture());
    const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
    const cut = trimSheetXml(xml, MAX_ROWS)!;
    expect(cut.match(/<row[ >]/g)!.length).toBe(MAX_ROWS + 1);
    const afterKept = cut.slice(cut.indexOf('</row>', cut.indexOf(`<row r="${MAX_ROWS}"`)) + 6, cut.indexOf('</sheetData>'));
    expect(afterKept).toBe(`<row r="${MAX_ROWS + 900}"><c r="Z${MAX_ROWS + 900}"><v>0</v></c></row>`);
  }, 60_000);

  it('leaves short or unexpected sheets alone', () => {
    const sheet = (rows: string) => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;
    expect(trimSheetXml(sheet('<row r="1"/><row r="2"/>'), 2)).toBeNull();
    expect(trimSheetXml(sheet('<row r="3"/><row r="2"/>'), 1)).toBeNull(); // out of order
    expect(trimSheetXml(sheet('<row/><row/>'), 1)).toBeNull(); // unnumbered
    expect(trimSheetXml(sheet('<row r="1"/><row r="2"><c s="1" r="A2"/></row>'), 1)).toBeNull(); // attribute order
    expect(trimSheetXml(sheet('<row r="1"/><!-- x --><row r="2"/>'), 1)).toBeNull();
    expect(trimSheetXml(sheet('<row r="1"/><row r="2"><c><v>1</v></c></row>'), 1)).toBeNull(); // cells without a position
  });
});
