// MakeDocument: real files that reopen with real readers, Write's own approval and path guards, never a silent overwrite.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ExcelJS from 'exceljs';
import mammoth from 'mammoth';
import JSZip from 'jszip';
import { syncDocumentTool } from '../src/main/harness/tools/make-document';
import { buildPrintHtml } from '../src/main/harness/tools/document-builders';
import { fingerprintOf } from '../src/main/harness/tools/file-fingerprint';
import { canonicalize } from '../src/main/harness/tools/guards';
import { formatCellNumber } from '../src/renderer/components/artifact-views/exceljs-cell';
import { deviceTools } from '../src/main/harness/tools';
import { HarnessSession, rememberedRulesFor } from '../src/main/harness/harness-session';
import { decidePermission } from '../src/main/harness/permission-engine';
import { DESTRUCTIVE_DENY_LIST, rulesForMode, type NativePermissionMode, type PermissionRule } from '../src/shared/permission-types';
import type { NativeTool, ToolContext } from '../src/main/harness/tools/types';
import { HARNESS, makeOpts, scriptModel } from './helpers/harness-fakes';

const tools = new Map<string, NativeTool>();
syncDocumentTool(tools, true);
const MakeDocument = tools.get('MakeDocument')!;

let dir: string;
let printed: string[];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkdoc-')); printed = []; });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const documents = { htmlToPdf: async (html: string) => { printed.push(html); return new TextEncoder().encode('%PDF-fake'); } };
const ctx = (registry = new Map<string, string>()) =>
  ({ sessionId: 's', cwd: dir, signal: new AbortController().signal, readRegistry: registry, todos: [], services: { documents } }) as unknown as ToolContext;

function call(args: unknown, c = ctx()) {
  const parsed = MakeDocument.inputSchema.parse(args);
  return MakeDocument.execute(parsed, c);
}

const BLOCKS = [
  { type: 'heading', level: 1, text: 'Notice of <move> & "keys"' },
  { type: 'paragraph', text: 'Dear **Sam**,\nI move out on 1 March.' },
  { type: 'bullets', items: ['keys', 'meter'] },
  { type: 'numbered', items: ['first', 'second'] },
  { type: 'table', header: ['Item', 'Cost'], rows: [['Rent', 1200]] },
];

describe('earlier versions', () => {
  it('keeps what a revision replaces, as Write and Edit do', async () => {
    const kept: Array<[string, Buffer, string]> = [];
    const c = ctx();
    (c.services as any).fileVersions = { keep: async (p: string, b: Buffer, id: string) => { kept.push([p, b, id]); } };
    const args = { file_path: 'note.docx', blocks: [{ type: 'paragraph', text: 'first' }] };
    await call(args, c);
    expect(kept).toEqual([]);
    const first = fs.readFileSync(path.join(dir, 'note.docx'));
    await call({ ...args, blocks: [{ type: 'paragraph', text: 'second' }] }, c);
    expect(kept).toEqual([[path.join(dir, 'note.docx'), first, 's']]);
  });
});

describe('spreadsheets', () => {
  it('reopens with every sheet, a bold frozen header, number formats, dates and formulas', async () => {
    const r = await call({
      file_path: 'budget.xlsx',
      sheets: [
        { name: 'Spend', columns: [{ header: 'Item' }, { header: 'Cost', format: 'currency' }, { header: 'When', format: 'date' }, { header: 'Share', format: 'percent' }],
          rows: [['Rent', 1200, '2026-03-01', 0.6], ['Food', '800', 'not yet', 0.4], ['Total', '=SUM(B2:B3)', null, null], ["'=not a formula", null]] },
        { name: 'Notes', rows: [['=Spend!B4']] },
      ],
    });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^Created .*budget\.xlsx/);
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(path.join(dir, 'budget.xlsx'));
    expect(book.worksheets.map((w) => w.name)).toEqual(['Spend', 'Notes']);
    const s = book.getWorksheet('Spend')!;
    expect(s.getRow(1).values).toEqual([undefined, 'Item', 'Cost', 'When', 'Share']);
    expect(s.getCell('A1').font?.bold).toBe(true);
    expect(s.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
    expect(s.getCell('B2').value).toBe(1200);
    expect(s.getCell('B2').numFmt).toBe('$#,##0.00');
    expect(s.getCell('D2').numFmt).toBe('0.0%');
    expect((s.getCell('C2').value as Date).toISOString().slice(0, 10)).toBe('2026-03-01');
    expect(s.getCell('C3').value).toBe('not yet');
    expect(s.getCell('B3').value).toBe(800);       // a number sent as text still adds up
    expect(s.getCell('B4').formula).toBe('SUM(B2:B3)');
    expect(s.getCell('A5').value).toBe('=not a formula');
    expect(book.getWorksheet('Notes')!.getCell('A1').formula).toBe('Spend!B4');
  });

  // A spreadsheet date is a calendar day, not a moment: the app's viewer must not shift it by time zone.
  it('a date shows as the day that was asked for, west of Greenwich too', async () => {
    const before = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      await call({ file_path: 'd.xlsx', sheets: [{ name: 'S', columns: [{ header: 'When', format: 'date' }], rows: [['2026-03-01']] }] });
      const book = new ExcelJS.Workbook();
      await book.xlsx.readFile(path.join(dir, 'd.xlsx'));
      const cell = book.getWorksheet('S')!.getCell('A2');
      const day = new Date(2026, 2, 1).toLocaleDateString();
      expect(formatCellNumber(cell.value, cell.numFmt)).toBe(day);
      expect(formatCellNumber(cell.value, '[$-en-US]mmmm d, yyyy')).toBe(day);
      // A time of day keeps the stored clock and grows no date.
      expect(formatCellNumber(new Date(Date.UTC(1899, 11, 30, 14, 5)), 'h:mm')).toBe(new Date(2026, 0, 1, 14, 5).toLocaleTimeString());
    } finally {
      if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
    }
  });

  it.each([
    [{ file_path: 'a.xlsx', blocks: BLOCKS }, /takes `sheets`/],
    [{ file_path: 'a.docx', sheets: [{ name: 'S', rows: [] }] }, /takes `blocks`/],
    [{ file_path: 'a.xlsx', sheets: [{ name: 'a/b', rows: [] }] }, /not a valid sheet name/],
    [{ file_path: 'a.xlsx', sheets: [{ name: 'S', rows: [] }, { name: 's', rows: [] }] }, /both named/],
    [{ file_path: 'a.docx', blocks: [{ type: 'heading' }] }, /blocks\[0\] is a heading and needs `text`/],
    [{ file_path: 'a.pptx', blocks: BLOCKS }, /must end in/],
    [{ file_path: '~/a.docx', blocks: BLOCKS }, /not expanded/],
  ])('refuses %j with a message the model can act on, writing nothing', async (args, message) => {
    const r = await call(args);
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toMatch(message);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('Word and PDF', () => {
  it('a .docx reopens with headings, bold, both list kinds and a table', async () => {
    expect((await call({ file_path: 'letters/notice.docx', blocks: [...BLOCKS, { type: 'numbered', items: ['again'] }] })).isError).toBeFalsy();
    const buffer = fs.readFileSync(path.join(dir, 'letters/notice.docx'));
    const { value } = await mammoth.convertToHtml({ buffer });
    expect(value).toContain('<h1>Notice of &lt;move&gt; &amp; "keys"</h1>');
    expect(value).toMatch(/<p>Dear <strong>Sam<\/strong>,<br \/>I move out on 1 March\.<\/p>/);
    expect(value).toContain('<ul><li>keys</li><li>meter</li></ul>');
    expect(value).toContain('<ol><li>first</li><li>second</li></ol>');
    expect(value).toMatch(/<table><thead><tr><th><p><strong>Item<\/strong>.*Rent.*1200/);
    // Each numbered list restarts at 1.
    const numbering = await (await JSZip.loadAsync(buffer)).file('word/numbering.xml')!.async('string');
    expect(numbering.match(/startOverride/g)).toHaveLength(2);
  });

  it('control characters never reach the XML, which would make Word refuse the file', async () => {
    await call({ file_path: 'c.docx', blocks: [{ type: 'paragraph', text: 'a\u0000b\u000Bc\uD800d \u{1F600}' }] });
    const xml = await (await JSZip.loadAsync(fs.readFileSync(path.join(dir, 'c.docx')))).file('word/document.xml')!.async('string');
    expect(xml).toContain('abcd \u{1F600}');
  });

  it('a PDF is printed from escaped HTML that may load nothing', async () => {
    const r = await call({ file_path: 'notice.pdf', blocks: BLOCKS });
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(dir, 'notice.pdf'), 'utf8')).toBe('%PDF-fake');
    expect(printed[0]).toContain("default-src 'none'");
    expect(printed[0]).toContain('Notice of &lt;move&gt; &amp; &quot;keys&quot;');
    expect(printed[0]).toContain('<thead><tr><th>Item</th><th>Cost</th></tr></thead>');
    expect(buildPrintHtml([{ type: 'paragraph', text: '<img src=x>' }])).not.toContain('<img');
  });

  it('a printer failure is reported and leaves no file', async () => {
    const c = ctx();
    c.services = { documents: { htmlToPdf: async () => { throw new Error('making the PDF took too long'); } } };
    const r = await call({ file_path: 'x.pdf', blocks: BLOCKS }, c);
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toMatch(/took too long/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('never a silent overwrite', () => {
  const doc = (text: string) => ({ file_path: 'r.docx', blocks: [{ type: 'paragraph', text }] });
  const read = () => fs.readFileSync(path.join(dir, 'r.docx'));

  it('leaves a file this chat did not make exactly as it was', async () => {
    fs.writeFileSync(path.join(dir, 'r.docx'), 'the person\'s own file');
    const r = await call(doc('new'));
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toMatch(/different file name/);
    expect(r.text).toContain('Insert > Chart');
    expect(read().toString()).toBe('the person\'s own file');
  });

  it('replaces its own file and says so, but not once it was changed by hand', async () => {
    const c = ctx();
    await call(doc('one'), c);
    const again = await call(doc('two'), c);
    expect(again.text).toMatch(/^Replaced .*r\.docx.*Say that you replaced/);
    expect((await mammoth.extractRawText({ buffer: read() })).value.trim()).toBe('two');
    expect(fs.readdirSync(dir)).toEqual(['r.docx']);
    fs.appendFileSync(path.join(dir, 'r.docx'), 'edited');
    const edited = read();
    expect((await call(doc('three'), c)).isError).toBe(true);
    expect(read().equals(edited)).toBe(true);
  });

  it('replaces its own file when the name is close to the system limit', async () => {
    const c = ctx();
    const file_path = `${'a'.repeat(236)}.docx`;
    await call({ file_path, blocks: BLOCKS }, c);
    const again = await call({ file_path, blocks: BLOCKS }, c);
    expect(again.text).toMatch(/^Replaced /);
    expect(fs.readdirSync(dir)).toEqual([file_path]);
  });

  // Read records a PDF's fingerprint for Write's gate; that must not count as "this chat made it".
  it('leaves a PDF the chat only read exactly as it was', async () => {
    fs.writeFileSync(path.join(dir, 'lease.pdf'), 'the signed lease');
    const c = ctx(new Map([[canonicalize('lease.pdf', dir), fingerprintOf('the signed lease')]]));
    const r = await call({ file_path: 'lease.pdf', blocks: BLOCKS }, c);
    expect(r).toMatchObject({ isError: true });
    expect(fs.readFileSync(path.join(dir, 'lease.pdf'), 'utf8')).toBe('the signed lease');
  });

  it('keeps a hand edit saved while the new version was still being printed', async () => {
    const c = ctx();
    await call({ file_path: 'p.pdf', blocks: BLOCKS }, c);
    c.services = { documents: { htmlToPdf: async () => { fs.writeFileSync(path.join(dir, 'p.pdf'), 'by hand'); return new TextEncoder().encode('%PDF-two'); } } };
    expect((await call({ file_path: 'p.pdf', blocks: BLOCKS }, c)).isError).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'p.pdf'), 'utf8')).toBe('by hand');
    expect(fs.readdirSync(dir)).toEqual(['p.pdf']);
  });

  // On Windows ":" writes into a hidden stream of another file and reports success.
  it.each(['Report: March.pdf', 'why?.docx', 'a|b.pdf'])('refuses the name %s, which Windows cannot hold', async (file_path) => {
    const r = await call({ file_path, blocks: BLOCKS });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toMatch(/file name/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a folder that cannot be written gives a plain reason', async () => {
    fs.mkdirSync(path.join(dir, 'locked'), { mode: 0o555 });
    const r = await call({ ...doc('x'), file_path: 'locked/r.docx' });
    fs.chmodSync(path.join(dir, 'locked'), 0o755);
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toMatch(/Could not save r\.docx: you do not have permission to write there/);
  });
});

describe('approval is Write\'s', () => {
  const layers = (mode: NativePermissionMode, remembered: PermissionRule[] = []) =>
    ({ presetRules: [], modeRules: rulesForMode(mode), denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: remembered });

  it('asks, allows and remembers exactly as Write does', () => {
    for (const mode of ['ask', 'auto-edit', 'full-auto'] as const) {
      expect(decidePermission('MakeDocument', 'a.docx', layers(mode))).toEqual(decidePermission('Write', 'a.docx', layers(mode)));
    }
    const saved = rememberedRulesFor('MakeDocument', 'out/a.docx', 'folder', dir);
    expect(saved).toEqual(rememberedRulesFor('Write', 'out/a.docx', 'folder', dir));
    expect(decidePermission('MakeDocument', 'out/b.pdf', layers('ask', saved), { cwd: dir }).action).toBe('allow');
    expect(decidePermission('MakeDocument', 'a.docx', layers('ask', rememberedRulesFor('MakeDocument', 'a.docx', 'exact', dir))).action).toBe('allow');
  });

  async function run(filePath: string, mode: NativePermissionMode, answer: 'allow' | 'deny' = 'allow') {
    const asks: any[] = [];
    const model = scriptModel([
      { toolCalls: [{ name: 'MakeDocument', input: { file_path: filePath, blocks: [{ type: 'paragraph', text: 'hi' }] } }] },
      { text: 'done' },
    ]);
    const session = new HarnessSession(makeOpts({
      cwd: dir, tools: deviceTools(), harness: { ...HARNESS, tools: ['Write'] }, toolServices: { documents },
      decide: async (tool, subject) => decidePermission(tool, subject, layers(mode), { cwd: dir }),
      askUser: async (req) => { asks.push(req); return { behavior: answer }; },
    }), async () => model as any);
    const results: string[] = [];
    session.on('transcript-event', (e: any) => { if (e.type === 'tool-result') results.push(e.data.toolResult); });
    await session.send('make it');
    return { asks, results };
  }

  it('Ask first asks before anything is written, and No writes nothing', async () => {
    const { asks } = await run('a.docx', 'ask', 'deny');
    expect(asks.map((a) => [a.toolName, a.subject])).toEqual([['MakeDocument', 'a.docx']]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('never asks to make something it is about to refuse', async () => {
    fs.writeFileSync(path.join(dir, 'a.docx'), 'mine');
    const { asks, results } = await run('a.docx', 'ask');
    expect(asks).toEqual([]);
    expect(results[0]).toMatch(/already exists and was not made in this chat/);
    expect(fs.readFileSync(path.join(dir, 'a.docx'), 'utf8')).toBe('mine');
  });

  it.each(['Edit', 'Write'])('%s never asks to change an Office file it is about to refuse', async (name) => {
    fs.writeFileSync(path.join(dir, 'essay.docx'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]));
    const asks: unknown[] = [];
    const input = name === 'Edit' ? { file_path: 'essay.docx', old_string: 'a', new_string: 'b' } : { file_path: 'essay.docx', content: 'b' };
    const session = new HarnessSession(makeOpts({
      cwd: dir, tools: deviceTools(), harness: { ...HARNESS, tools: [name] },
      decide: async (tool, subject) => decidePermission(tool, subject, layers('ask'), { cwd: dir }),
      askUser: async (req) => { asks.push(req); return { behavior: 'allow' }; },
    }), async () => scriptModel([{ toolCalls: [{ name, input }] }, { text: 'done' }]) as any);
    const results: string[] = [];
    session.on('transcript-event', (e: any) => { if (e.type === 'tool-result') results.push(e.data.toolResult); });
    await session.send('fix it');
    expect(asks).toEqual([]);
    expect(results[0]).toMatch(/is an Office file/);
  });

  it('auto-edit makes it without asking', async () => {
    const { asks } = await run('a.docx', 'auto-edit');
    expect(asks).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'a.docx'))).toBe(true);
  });

  it('a path outside the chat folder asks even in auto-edit', async () => {
    const outside = path.join(os.tmpdir(), `mkdoc-outside-${process.pid}.docx`);
    const { asks } = await run(outside, 'auto-edit', 'deny');
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ toolName: 'MakeDocument', external: true });
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('a credential folder is refused outright, in full auto too', async () => {
    const { asks, results } = await run('.ssh/notes.docx', 'full-auto');
    expect(asks).toEqual([]);
    expect(results[0]).toMatch(/blocked/);
    expect(fs.existsSync(path.join(dir, '.ssh'))).toBe(false);
  });
});

describe('when the tool is offered', () => {
  const names = (over: Record<string, unknown>) => Object.keys((new HarnessSession(makeOpts({
    tools: deviceTools(), harness: { ...HARNESS, tools: ['Write'] }, toolServices: { documents }, ...over,
  }), async () => null as any) as any).buildAiTools());

  it('on the computer, for the main assistant that can write files', () => {
    expect(names({})).toContain('MakeDocument');
    expect(names({ toolServices: {} })).not.toContain('MakeDocument');
    expect(names({ isSpecialistChild: true })).not.toContain('MakeDocument');
    expect(names({ tools: deviceTools().filter((t) => t.name !== 'Write') })).not.toContain('MakeDocument');
  });
});
