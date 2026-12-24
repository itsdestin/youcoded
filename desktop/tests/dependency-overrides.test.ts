// package.json forces newer versions of some packages than their users asked for. These are the paths
// that load them, so a forced version that stops fitting fails here and not on someone's computer.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { randomBytes } from 'crypto';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { DOMParser, parseHTML } from 'linkedom';

describe('forced dependency versions still fit', () => {
  it('exceljs streaming reader (unzipper) reads back a workbook', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-overrides-'));
    let slowed: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const file = path.join(dir, 'a.xlsx');
      const book = new ExcelJS.Workbook();
      book.addWorksheet('One').addRow(['hello', 7]);
      await book.xlsx.writeFile(file);
      // exceljs bug, with old and forced unzipper alike: the zip reader says "end" once its input is parsed, even with
      // entries still unread, so a reader slower than the parser loses workbook.xml (written last). A large last
      // entry keeps the parser from finishing until the reader gets there.
      const zip = await JSZip.loadAsync(fs.readFileSync(file));
      zip.file('padding', randomBytes(1 << 20), { compression: 'STORE' });
      fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
      // Play the slow machine every time: exceljs parks the sheet in a temp file, and that is where the reader lags.
      const tmp = createRequire(createRequire(import.meta.url).resolve('exceljs'))('tmp');
      const makeFile = tmp.file;
      slowed = vi.spyOn(tmp, 'file').mockImplementation(((cb: unknown) => setTimeout(() => makeFile(cb), 50)) as never);

      const rows: unknown[] = [];
      const reader = new ExcelJS.stream.xlsx.WorkbookReader(file, { sharedStrings: 'cache', worksheets: 'emit' } as never);
      for await (const sheet of reader as unknown as AsyncIterable<AsyncIterable<{ values: unknown }>>) {
        for await (const row of sheet) rows.push(row.values);
      }
      expect(rows).toEqual([[undefined, 'hello', 7]]);
      expect(slowed).toHaveBeenCalled();
    } finally {
      slowed?.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('linkedom (htmlparser2, domutils) still parses and selects', () => {
    const { document } = parseHTML('<html><body><div id="a"><p class="b">x</p></div></body></html>');
    expect(document.querySelector('#a > p.b')?.textContent).toBe('x');
    const xml = new DOMParser().parseFromString('<r><t>y</t></r>', 'text/xml');
    expect(xml.getElementsByTagName('t')[0].textContent).toBe('y');
  });
});
