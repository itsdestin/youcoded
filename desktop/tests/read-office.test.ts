import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import JSZip from 'jszip';
import { extractOffice, OFFICE_LIMITS, type OfficeKind } from '../src/main/harness/office-extract';
import { runOfficeJob, type OfficeJob } from '../src/main/harness/office-text-worker';
import { setOfficeWorkerForTests, type OfficeWorkerLike } from '../src/main/harness/office-text';
import { ReadTool, readSizeError, MAX_READ_BYTES } from '../src/main/harness/tools/read';
import { WriteTool } from '../src/main/harness/tools/write';
import { EditTool } from '../src/main/harness/tools/edit';
import type { ToolContext } from '../src/main/harness/tools/types';
import { makeDocx, makeXlsx, makePptx, wPara, wTable, wList, passwordProtected, oldFormat } from './helpers/office-fixtures';

// Read returns the text of Word, Excel and PowerPoint files: headings, cells by reference, numbered slides
// with notes. A bad or hostile file is a specific message, never a crash.

/** Stands in for the worker thread (there is no compiled worker beside the TypeScript source). */
class InProcessWorker extends EventEmitter implements OfficeWorkerLike {
  terminated = false;
  constructor(job: OfficeJob) {
    super();
    void runOfficeJob(job).then((reply) => this.emit('message', reply));
  }
  terminate() { this.terminated = true; }
}

let dir: string;
let ctx: ToolContext;
let spawned: number;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-office-'));
  ctx = { sessionId: 'test', cwd: dir, signal: new AbortController().signal, readRegistry: new Map(), servedReads: new Map(), todos: [] };
  spawned = 0;
  setOfficeWorkerForTests((job) => { spawned++; return new InProcessWorker(job); });
});
afterEach(() => {
  setOfficeWorkerForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (name: string, bytes: Buffer) => { fs.writeFileSync(path.join(dir, name), bytes); return name; };
const read = (file_path: string, extra: Record<string, unknown> = {}, more: Partial<ToolContext> = {}) =>
  ReadTool.execute({ file_path, ...extra }, { ...ctx, ...more });
const text = async (bytes: Buffer, kind: OfficeKind) => (await extractOffice(bytes, kind)).lines.join('\n');

describe('Word', () => {
  it('returns headings, paragraphs, lists and tables', async () => {
    const out = await text(await makeDocx(
      wPara('Annual Report', 'Title') + wPara('Results', 'Heading1') + wPara('Sales rose <sharply> & fast.')
      + wPara('By region', 'Heading2') + wList('North') + wList('South') + wTable([['Region', 'Total'], ['North', '12']]),
    ), 'docx');
    expect(out).toBe([
      '# Annual Report', '', '# Results', 'Sales rose <sharply> & fast.', '', '## By region', '- North', '- South',
      '', '| Region | Total |', '| North | 12 |', '',
    ].join('\n'));
  });

  it('wraps a very long paragraph so nothing is cut off by the line limit', async () => {
    const words = Array.from({ length: 900 }, (_, i) => `word${i}`).join(' ');
    put('long.docx', await makeDocx(wPara(words)));
    const r = await read('long.docx');
    expect(r.text).not.toContain('[line truncated]');
    expect(r.text).toContain('word899');
    expect(r.text.split('\n').length).toBeGreaterThan(2);
  });

  it('falls back to the plain words when a link points nowhere', async () => {
    put('link.docx', await makeDocx('<w:p xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:hyperlink r:id="rId99"><w:r><w:t>External reference</w:t></w:r></w:hyperlink></w:p>' + wPara('Revenue grew.')));
    const r = await read('link.docx');
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('This is its plain text');
    expect(r.text).toContain('External reference');
    expect(r.text).toContain('Revenue grew.');
  });

  it('says so when the document has no text', async () => {
    put('empty.docx', await makeDocx(''));
    expect((await read('empty.docx')).text).toContain('(This document has no text.)');
  });
});

describe('Excel', () => {
  const workbook = () => makeXlsx((wb) => {
    const sales = wb.addWorksheet('Sales');
    sales.addRow(['Item', 'Price', 'Sold', 'Share', 'Date']);
    sales.addRow(['Widget', 4.5, 18, 0.25, new Date(Date.UTC(2026, 0, 31))]);
    sales.getCell('D2').numFmt = '0%';
    sales.getCell('E2').numFmt = 'yyyy-mm-dd';
    sales.getCell('F2').value = { formula: 'B2*C2', result: 81 };
    sales.getCell('A4').value = 'two\nlines';
    const hidden = wb.addWorksheet('Costs', { state: 'hidden' });
    hidden.getCell('B3').value = { formula: 'SUM(A1:A2)' } as never;
    // A rule over a whole column: exceljs would expand it cell by cell unless it is skipped.
    (sales as unknown as { dataValidations: { add(r: string, v: unknown): void } }).dataValidations.add('A2:A2000', { type: 'list', formulae: ['"a,b"'] });
  });

  it('lists the sheets, then each cell by reference with cached values and formulas', async () => {
    const lines = (await extractOffice(await workbook(), 'xlsx')).lines;
    expect(lines[0]).toMatch(/^Excel workbook with 2 sheets\./);
    expect(lines).toContain('A1: Item | B1: Price | C1: Sold | D1: Share | E1: Date');
    expect(lines).toContain('A2: Widget | B2: 4.5 | C2: 18 | D2: 25% | E2: 2026-01-31 | F2: 81 [=B2*C2]');
    expect(lines).toContain('A4: two / lines');
    expect(lines).toContain('## Sheet "Costs" (hidden)');
    expect(lines).toContain('B3: (no saved value) [=SUM(A1:A2)]');
  });

  it('gives the true row count when a sheet is too big to include whole', async () => {
    const big = await makeXlsx((wb) => {
      const ws = wb.addWorksheet('Big');
      for (let i = 1; i <= 100; i++) ws.addRow([`item ${i}`]);
    });
    const out = await extractOffice(big, 'xlsx', { ...OFFICE_LIMITS, maxChars: 800 });
    expect(out.cut).toBe(true);
    expect(out.lines[1]).toMatch(/100 rows with content \(only the first (\d+) are below/);
    const kept = Number(/first (\d+) are below/.exec(out.lines[1])![1]);
    expect(out.lines.filter((l) => l.startsWith('A')).length).toBe(kept);
  });

  it('gives the line each sheet starts at, so offset reaches it', async () => {
    put('book.xlsx', await workbook());
    const whole = await read('book.xlsx');
    const at = Number(/Sheet "Costs" \(hidden\): 1 row with content, from line (\d+)/.exec(whole.text)![1]);
    const page = await read('book.xlsx', { offset: at, limit: 1 });
    expect(page.text).toContain('## Sheet "Costs"');
  });

  it('pages a long sheet like a text file, parsing it once', async () => {
    put('many.xlsx', await makeXlsx((wb) => {
      const ws = wb.addWorksheet('Rows');
      for (let i = 1; i <= 3000; i++) ws.addRow([i, `item ${i}`]);
    }));
    let page = await read('many.xlsx');
    let pages = 1;
    for (let next = /use offset=(\d+) to continue/.exec(page.text); next; next = /use offset=(\d+) to continue/.exec(page.text)) {
      page = await read('many.xlsx', { offset: Number(next[1]) });
      pages++;
    }
    expect(pages).toBeGreaterThan(1);
    expect(page.text).toContain('B3000: item 3000');
    expect(spawned).toBe(1);
  });
});

describe('PowerPoint', () => {
  it('numbers slides in presentation order, with titles, tables and speaker notes', async () => {
    const out = await text(await makePptx([
      { title: 'Plan', body: ['Grow', 'Hire'], notes: 'Say thank you first.' },
      { title: 'Numbers', table: [['Q1', 'Q2'], ['1', '2']], hidden: true },
      { body: ['Untitled closing'] },
    ]), 'pptx');
    expect(out).toBe([
      'PowerPoint presentation with 3 slides.', '', '## Slide 1: Plan', 'Grow', 'Hire', 'Speaker notes:', '  Say thank you first.',
      '', '## Slide 2 (hidden): Numbers', '| Q1 | Q2 |', '| 1 | 2 |', '', '## Slide 3', 'Untitled closing',
    ].join('\n'));
  });
});

describe('files that cannot be read', () => {
  it.each(['a.docx', 'a.xlsx', 'a.pptx'])('%s password-protected', async (name) => {
    put(name, passwordProtected());
    const r = await read(name);
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain('is password-protected');
  });

  it('old-format file under a new name', async () => {
    put('old.docx', oldFormat());
    expect((await read('old.docx')).text).toContain('older Office format');
  });

  it('not a package at all', async () => {
    put('notes.xlsx', Buffer.from('just,some,csv\n'));
    expect((await read('notes.xlsx')).text).toContain('is not an Excel workbook inside');
  });

  it('cut-off package', async () => {
    const whole = await makeDocx(wPara('hello'));
    put('half.docx', whole.subarray(0, Math.floor(whole.length / 2)));
    expect((await read('half.docx')).text).toMatch(/is damaged/);
  });

  it('broken XML inside a good package', async () => {
    put('bad.docx', await makeDocx('<w:p><w:r>'));
    const r = await read('bad.docx');
    expect(r.isError).toBe(true);
    expect(r.text).toContain('could not be read as a Word document');
  });

  it('a package of the wrong kind', async () => {
    put('deck.docx', await makePptx([{ title: 'x' }]));
    expect((await read('deck.docx')).text).toContain('has none of the parts');
  });

  it('a package that unpacks past the ceiling is refused before any parser sees it', async () => {
    // 3 MB of one repeated paragraph: a few KB on disk.
    const bomb = await makeDocx(wPara('a'.repeat(3 * 1024 * 1024)));
    expect(bomb.length).toBeLessThan(50_000);
    await expect(extractOffice(bomb, 'docx', { ...OFFICE_LIMITS, maxUnpackedBytes: 1024 * 1024 })).rejects.toThrow('is too large to read');
  });

  // The Word and PowerPoint readers follow relationships to any name, so the guard cannot go by extension.
  it('a bomb under a name that is not XML is refused too', async () => {
    const zip = await JSZip.loadAsync(await makeDocx(wPara('hi')));
    zip.file('word/bomb.dat', 'a'.repeat(3 * 1024 * 1024));
    const bomb = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    expect(bomb.length).toBeLessThan(50_000);
    await expect(extractOffice(bomb, 'docx', { ...OFFICE_LIMITS, maxTotalBytes: 1024 * 1024 })).rejects.toThrow('is too large to read');
  });

  it('a file over the app ceiling is refused without advising Grep, which sees nothing in a zip', () => {
    const msg = readSizeError(MAX_READ_BYTES + 1, 'deck.pptx')!;
    expect(msg).toContain('limit 50 MB');
    expect(msg).not.toContain('Grep');
  });

  it('a named range over millions of cells is not built cell by cell', { timeout: 8_000 }, async () => {
    const zip = await JSZip.loadAsync(await makeXlsx((wb) => { wb.addWorksheet('Data').addRow(['kept']); }));
    const book = await zip.file('xl/workbook.xml')!.async('string');
    zip.file('xl/workbook.xml', book.replace('</sheets>', '</sheets><definedNames><definedName name="All">Data!$A$1:$Z$1048576</definedName></definedNames>'));
    expect(await text(await zip.generateAsync({ type: 'nodebuffer' }), 'xlsx')).toContain('A1: kept');
  });

  it('speaker notes in a plain text box are included', async () => {
    const zip = await JSZip.loadAsync(await makePptx([{ title: 't', notes: 'Mention the freeze.' }]));
    const name = 'ppt/notesSlides/notesSlide1.xml';
    zip.file(name, (await zip.file(name)!.async('string')).replace('<p:ph type="body" idx="1"/>', ''));
    expect(await text(await zip.generateAsync({ type: 'nodebuffer' }), 'pptx')).toContain('Speaker notes:\n  Mention the freeze.');
  });

  it('stops extracting at the text ceiling and says so', async () => {
    const out = await extractOffice(await makeDocx(wPara('one') + wPara('two') + wPara('three')), 'docx', { ...OFFICE_LIMITS, maxChars: 8 });
    expect(out.cut).toBe(true);
    expect(out.lines[0]).toContain('only the first part');
    expect(out.lines.slice(1)).toEqual(['one', 'two']);
  });
});

describe('the worker', () => {
  class SilentWorker extends EventEmitter implements OfficeWorkerLike {
    terminated = false;
    terminate() { this.terminated = true; }
  }
  const silent = async (limitMs: number, act?: (w: SilentWorker) => void, signal?: AbortSignal) => {
    const worker = new SilentWorker();
    setOfficeWorkerForTests(() => { if (act) setImmediate(() => act(worker)); return worker; }, limitMs);
    put('a.docx', await makeDocx(wPara('hi')));
    const r = await read('a.docx', {}, signal ? { signal } : {});
    expect(r.isError).toBe(true);
    expect(worker.terminated).toBe(true);
    return r.text;
  };

  it('is stopped when it takes too long', async () => {
    expect(await silent(20)).toContain('so it was stopped');
  });
  it('running out of memory is named', async () => {
    expect(await silent(5_000, (w) => w.emit('error', Object.assign(new Error('oom'), { code: 'ERR_WORKER_OUT_OF_MEMORY' })))).toContain('needs more memory');
  });
  it('an exit without an answer is not left hanging', async () => {
    expect(await silent(5_000, (w) => w.emit('exit', 1))).toContain('stopped without an answer');
  });
  it('is stopped when the user interrupts', async () => {
    const stop = new AbortController();
    expect(await silent(5_000, () => stop.abort(), stop.signal)).toContain('interrupted');
  });
  it('ends a read still waiting behind another one as soon as the user interrupts', { timeout: 8_000 }, async () => {
    let started = 0;
    setOfficeWorkerForTests(() => { started++; return Object.assign(new EventEmitter(), { terminate() {} }); }, 60_000);
    put('a.docx', await makeDocx(wPara('a')));
    put('b.docx', await makeDocx(wPara('b')));
    const first = new AbortController();
    const second = new AbortController();
    const ahead = read('a.docx', {}, { signal: first.signal });
    await expect.poll(() => started).toBe(1);
    const waiting = read('b.docx', {}, { signal: second.signal });
    second.abort();
    expect((await waiting).text).toContain('interrupted');
    first.abort();
    await ahead;
    // A settle before a negative: the abandoned one is never parsed.
    await new Promise((r) => setTimeout(r, 100));
    expect(started).toBe(1);
  });
});

describe('Write and Edit after reading an Office file', () => {
  it('will not save plain text over it, and say why', async () => {
    const bytes = await makeDocx(wPara('keep me'));
    put('report.docx', bytes);
    expect((await read('report.docx')).isError).toBeUndefined();
    const w = await WriteTool.execute({ file_path: 'report.docx', content: 'gone' }, ctx);
    const e = await EditTool.execute({ file_path: 'report.docx', old_string: 'keep', new_string: 'lose' }, ctx);
    for (const r of [w, e]) {
      expect(r.isError).toBe(true);
      expect(r.text).toContain('is an Office file');
    }
    expect(fs.readFileSync(path.join(dir, 'report.docx')).equals(bytes)).toBe(true);
  });

  it('a new or plain-text file with an Office name is left to the usual rules', async () => {
    expect((await WriteTool.execute({ file_path: 'new.docx', content: 'x' }, ctx)).isError).toBeUndefined();
    expect((await WriteTool.execute({ file_path: 'new.docx', content: 'y' }, ctx)).isError).toBeUndefined();
  });
});
