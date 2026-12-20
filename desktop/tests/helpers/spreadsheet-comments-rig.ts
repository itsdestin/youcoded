// Shared rig for the Excel-comment tests: scratch copies of the recorded workbooks, small hand-built workbooks, and the
// checks that say what Excel itself would see in a saved file (every part still wired, nothing else rewritten).
// Fixtures: tests/fixtures/doc-comments/ (q3-sales-by-rep = Notes only; xlsx-kitchen-sink = LibreOffice, many OOXML
// features; chartsheet-workbook) and shared-fixtures/doc-comments/ (docling = real Excel-365 file, threads F7 root+reply
// and G12, Notes A1/B2; elden = real Google Sheets export, x18tc:-prefixed, cell B19 has 5 threads).
import { expect } from 'vitest';
import { readFile, writeFile, mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import JSZip from 'jszip';
import { DOMParser } from 'linkedom';
import ExcelJS from 'exceljs';
import { readXlsxComments, addXlsxComment } from '../../src/main/doc-comments/xlsx-comments';
import type { CommentSelector } from '../../src/shared/doc-comments-types';

const execFileAsync = promisify(execFile);
const LOCAL = join(__dirname, '..', 'fixtures', 'doc-comments');
export const SHARED_FIXTURES = join(__dirname, '..', '..', '..', 'shared-fixtures', 'doc-comments');
const THREADED_REF_DIR = join(SHARED_FIXTURES, 'xlsx-threaded-reference');
export const NOTES_ONLY = join(LOCAL, 'q3-sales-by-rep.xlsx');
export const KITCHEN_SINK = join(LOCAL, 'xlsx-kitchen-sink.xlsx');
export const CHARTSHEET = join(LOCAL, 'chartsheet-workbook.xlsx');
export const DOCLING = join(THREADED_REF_DIR, 'docling-xlsx-comments.xlsx');
export const ELDEN = join(THREADED_REF_DIR, 'elden-ring-completionist-checklist.xlsx');
export const EXTLST = join(SHARED_FIXTURES, 'synthetic-worksheet-with-extlst.xlsx');
export const ID_VECTORS = join(SHARED_FIXTURES, 'id-parse-test-vectors.json');
export const SORCERIES = 'Sorceries & Incantations List';
export const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
export const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
export const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export const cellSelector = (cell: string, sheet?: string): CommentSelector =>
  ({ kind: 'cell', selector: { type: 'CellSelector', cell, ...(sheet ? { sheet } : {}) } });

/** Runs `fn` against a temp .xlsx holding `bytes` (or a copy of a recorded workbook path); the folder is always removed. */
export async function withXlsx<T>(source: Buffer | string, fn: (target: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'ycd-xlsx-write-'));
  const target = join(dir, 'workbook.xlsx');
  await writeFile(target, typeof source === 'string' ? await readFile(source) : source);
  try { return await fn(target); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}

export const parseXml = (xml: string) => new DOMParser().parseFromString(xml, 'text/xml') as any;
export const elByTag = (node: any, tag: string): any[] => Array.from(node.getElementsByTagName(tag));
export const zipOf = async (target: string) => JSZip.loadAsync(await readFile(target));
export const partOf = async (target: string, name: string) => (await zipOf(target)).file(name)!.async('string');
/** Rewrites one part of a saved workbook in place (to build a damaged variant of a recorded file). */
export async function rewritePart(target: string, name: string, edit: (xml: string) => string): Promise<void> {
  const zip = await zipOf(target);
  zip.file(name, edit(await zip.file(name)!.async('string')));
  await writeFile(target, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

export async function zipEntryNames(bytes: Buffer): Promise<string[]> {
  const names: string[] = [];
  (await JSZip.loadAsync(bytes)).forEach((p, f) => { if (!f.dir) names.push(p); });
  return names.sort();
}

/** The "surgical, not rebuilding" contract: every part is byte-identical except the named ones (new parts are always fine). */
export async function assertOnlyThesePartsChanged(before: Buffer, after: Buffer, mayChange: readonly string[]): Promise<void> {
  const beforeZip = await JSZip.loadAsync(before);
  const afterZip = await JSZip.loadAsync(after);
  const allowed = new Set(mayChange);
  for (const name of await zipEntryNames(before)) {
    if (allowed.has(name)) continue;
    const afterFile = afterZip.file(name);
    expect(afterFile, `part "${name}" was REMOVED by the write`).not.toBeNull();
    expect(await afterFile!.async('string'), `part "${name}" was NOT supposed to change but did`).toBe(await beforeZip.file(name)!.async('string'));
  }
}

function resolveRelTarget(baseDir: string, target: string): string {
  const out: string[] = [];
  for (const seg of [...baseDir.split('/'), ...target.split('/')].filter(Boolean)) {
    if (seg === '..') out.pop(); else if (seg !== '.') out.push(seg);
  }
  return out.join('/');
}

/** Output would open in Excel: every relationship Target is a real part and every part has content-type coverage. */
export async function assertStructurallyOpenable(bytes: Buffer): Promise<void> {
  const zip = await JSZip.loadAsync(bytes);
  const names = new Set(await zipEntryNames(bytes));
  for (const relsPath of Array.from(names).filter((n) => n.endsWith('.rels'))) {
    const baseDir = relsPath.includes('/_rels/') ? relsPath.slice(0, relsPath.indexOf('/_rels/')) : '';
    for (const rel of elByTag(parseXml(await zip.file(relsPath)!.async('string')), 'Relationship')) {
      const target = rel.getAttribute('Target') as string | null;
      if (!target || /^https?:/i.test(target)) continue;
      expect(names.has(resolveRelTarget(baseDir, target)), `dangling relationship in ${relsPath} -> ${target}`).toBe(true);
    }
  }
  const ct = parseXml(await zip.file('[Content_Types].xml')!.async('string'));
  const overrides = new Set(elByTag(ct, 'Override').map((el) => el.getAttribute('PartName')));
  const defaults = new Set(elByTag(ct, 'Default').map((el) => (el.getAttribute('Extension') ?? '').toLowerCase()));
  for (const name of names) {
    if (name === '[Content_Types].xml') continue;
    expect(overrides.has(`/${name}`) || defaults.has(name.split('.').pop()?.toLowerCase() ?? ''), `part "${name}" has no content-type coverage`).toBe(true);
  }
}

/** Opens the bytes in a REAL LibreOffice (PDF conversion); skipped silently when `soffice` is not installed. */
export async function assertOpensInLibreOffice(bytes: Buffer): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'ycd-xlsx-lo-check-'));
  try {
    const input = join(dir, 'check.xlsx');
    await writeFile(input, bytes);
    try {
      await execFileAsync('soffice', ['--headless', '--norestore', '--convert-to', 'pdf', '--outdir', dir, input], { timeout: 60_000 });
    } catch (e: any) {
      if (e?.code === 'ENOENT') return;
      throw e;
    }
    expect((await readFile(join(dir, 'check.pdf'))).length).toBeGreaterThan(0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** A hand-built one-sheet workbook; `worksheetXml` is the whole sheet part, `extra` adds more parts. */
export async function buildMinimalXlsx(worksheetXml: string, extra: Record<string, string> = {}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`);
  zip.file('xl/workbook.xml', `${XML}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_R}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${NS_R}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  zip.file('xl/worksheets/sheet1.xml', worksheetXml);
  for (const [name, body] of Object.entries(extra)) zip.file(name, body);
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** A brand-new single-sheet workbook with no comments (so "add the only comment, delete it" starts from zero). */
export async function emptyWorkbook(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Sheet1').getCell('A1').value = 'hello';
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export type Comment = Extract<Awaited<ReturnType<typeof readXlsxComments>>, { ok: true }>['comments'][number];
export const cellOf = (c: Comment) => (c.selector.kind === 'cell' ? c.selector.selector.cell : null);
export async function commentsOf(source: Buffer | string, path = 'd.xlsx'): Promise<Comment[]> {
  const r = await readXlsxComments(typeof source === 'string' ? await readFile(source) : source, path);
  if (!r.ok) throw new Error(`read failed: ${r.error}`);
  return r.comments;
}
export const threadAt = async (target: string, cell: string, path = 'd.xlsx') => (await commentsOf(target, path)).find((c) => cellOf(c) === cell)!;
export const add = (target: string, cell: string, text = 'x', author: 'user' | 'assistant' = 'user', path = 'd.xlsx', sheet?: string) =>
  addXlsxComment({ absolutePath: target, path, selector: cellSelector(cell, sheet), text, author });
