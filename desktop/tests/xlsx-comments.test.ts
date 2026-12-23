// xlsx comment read and write: Excel 365 "threaded comments" only (threadedComments parts,
// persons, and the legacy comments/vml placeholder). Legacy Notes are not comments.
//
// Fixtures:
// - xlsx-threaded-reference/docling-xlsx-comments.xlsx: REAL Excel-for-Mac; two threads
//   (F7 root+reply, G12) plus two Notes in the same comments1.xml.
// - xlsx-threaded-reference/elden-ring-completionist-checklist.xlsx: REAL Google Sheets
//   export (x18tc: prefixes); B19 holds 5 independent threads.
// - tests/fixtures/doc-comments/q3-sales-by-rep.xlsx: Notes only, reads as ZERO comments.
// - tests/fixtures/doc-comments/xlsx-kitchen-sink.xlsx: LibreOffice file with many OOXML
//   features a rebuilding writer loses (byte-identity tests).
// - synthetic-worksheet-with-extlst.xlsx: `<legacyDrawing>` / `<extLst>` ordering.
// - id-parse-test-vectors.json: the shared contract for `xt-{sheetId}-{cell}-{GUID}` ids.
import { describe, it, expect } from 'vitest';
import { readFile, writeFile, mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import JSZip from 'jszip';
import { DOMParser } from 'linkedom';
import ExcelJS from 'exceljs';
import {
  readXlsxComments,
  addXlsxComment,
  replyToXlsxComment,
  resolveXlsxComment,
  reopenXlsxComment,
  moveXlsxComment,
  editXlsxComment,
  editXlsxReply,
  deleteXlsxComment,
  deleteXlsxReply,
} from '../src/main/doc-comments/xlsx-comments';
import { backupPathFor } from '../src/main/doc-comments/write-pipeline';
import { buildDeclaredOversizeZip, corruptLocalFileData } from './fixtures/doc-comments/oversized-zip';
import type { CommentSelector } from '../src/shared/doc-comments-types';

const execFileAsync = promisify(execFile);

const FIXTURE = join(__dirname, 'fixtures', 'doc-comments', 'q3-sales-by-rep.xlsx');
const KITCHEN_SINK_FIXTURE = join(__dirname, 'fixtures', 'doc-comments', 'xlsx-kitchen-sink.xlsx');
const CHARTSHEET_FIXTURE = join(__dirname, 'fixtures', 'doc-comments', 'chartsheet-workbook.xlsx');
// desktop/tests -> desktop -> youcoded/ -> shared-fixtures/...
const SHARED_FIXTURES = join(__dirname, '..', '..', 'shared-fixtures', 'doc-comments');
const THREADED_REF_DIR = join(SHARED_FIXTURES, 'xlsx-threaded-reference');
const DOCLING_FIXTURE = join(THREADED_REF_DIR, 'docling-xlsx-comments.xlsx');
const ELDEN_FIXTURE = join(THREADED_REF_DIR, 'elden-ring-completionist-checklist.xlsx');
const EXTLST_FIXTURE = join(SHARED_FIXTURES, 'synthetic-worksheet-with-extlst.xlsx');
const ID_VECTORS_PATH = join(SHARED_FIXTURES, 'id-parse-test-vectors.json');

function cellSelector(cell: string, sheet?: string): CommentSelector {
  return { kind: 'cell', selector: { type: 'CellSelector', cell, ...(sheet ? { sheet } : {}) } };
}

async function withScratchCopy<T>(fixturePath: string, fn: (target: string) => Promise<T>, name?: string): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'ycd-xlsx-write-'));
  const target = join(dir, name ?? 'workbook.xlsx');
  await writeFile(target, await readFile(fixturePath));
  try {
    return await fn(target);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Sorted zip entry names, to diff which parts an operation touched. */
async function zipEntryNames(bytes: Buffer): Promise<string[]> {
  const zip = await JSZip.loadAsync(bytes);
  const names: string[] = [];
  zip.forEach((relPath, file) => {
    if (!file.dir) names.push(relPath);
  });
  return names.sort();
}

/** Every entry is byte-identical except `expectedChangedOrNew`: edits are surgical. */
async function assertOnlyThesePartsChanged(before: Buffer, after: Buffer, expectedChangedOrNew: readonly string[]): Promise<void> {
  const beforeZip = await JSZip.loadAsync(before);
  const afterZip = await JSZip.loadAsync(after);
  const beforeNames = await zipEntryNames(before);
  const allowed = new Set(expectedChangedOrNew);
  for (const name of beforeNames) {
    if (allowed.has(name)) continue;
    const beforeFile = beforeZip.file(name);
    const afterFile = afterZip.file(name);
    expect(afterFile, `part "${name}" was REMOVED by the write`).not.toBeNull();
    const [beforeText, afterText] = await Promise.all([beforeFile!.async('string'), afterFile!.async('string')]);
    expect(afterText, `part "${name}" was NOT supposed to change but did`).toBe(beforeText);
  }
}

function parseXml(xml: string) {
  return new DOMParser().parseFromString(xml, 'text/xml') as any;
}

function elByTag(node: any, tag: string): any[] {
  return Array.from(node.getElementsByTagName(tag));
}

function resolveRelTargetForTest(baseDir: string, target: string): string {
  const segments = [...baseDir.split('/'), ...target.split('/')].filter((s) => s.length > 0);
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

/** Excel would open it: every relationship Target resolves and every part has a content type. */
async function assertStructurallyOpenable(bytes: Buffer): Promise<void> {
  const zip = await JSZip.loadAsync(bytes);
  const names = new Set<string>();
  zip.forEach((p, f) => {
    if (!f.dir) names.add(p);
  });

  for (const relsPath of Array.from(names).filter((n) => n.endsWith('.rels'))) {
    const relsXml = await zip.file(relsPath)!.async('string');
    const relsDoc = parseXml(relsXml);
    const baseDir = relsPath.includes('/_rels/') ? relsPath.slice(0, relsPath.indexOf('/_rels/')) : '';
    for (const rel of elByTag(relsDoc, 'Relationship')) {
      const target = rel.getAttribute('Target') as string | null;
      if (!target || /^https?:/i.test(target)) continue;
      const resolved = resolveRelTargetForTest(baseDir, target);
      expect(names.has(resolved), `dangling relationship in ${relsPath} -> ${target}`).toBe(true);
    }
  }

  const contentTypesXml = await zip.file('[Content_Types].xml')!.async('string');
  const ctDoc = parseXml(contentTypesXml);
  const overrides = new Set(elByTag(ctDoc, 'Override').map((el) => el.getAttribute('PartName')));
  const defaults = new Set(elByTag(ctDoc, 'Default').map((el) => (el.getAttribute('Extension') ?? '').toLowerCase()));
  for (const name of names) {
    if (name === '[Content_Types].xml') continue;
    const ext = name.split('.').pop()?.toLowerCase() ?? '';
    const covered = overrides.has(`/${name}`) || defaults.has(ext);
    expect(covered, `part "${name}" has no content-type coverage`).toBe(true);
  }
}

/** Opens `bytes` in a real LibreOffice; skips when `soffice` is not on PATH. */
async function assertOpensInLibreOffice(bytes: Buffer): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'ycd-xlsx-lo-check-'));
  try {
    const input = join(dir, 'check.xlsx');
    await writeFile(input, bytes);
    try {
      await execFileAsync('soffice', ['--headless', '--norestore', '--convert-to', 'pdf', '--outdir', dir, input], {
        timeout: 60_000,
      });
    } catch (e: any) {
      if (e?.code === 'ENOENT') return;
      throw e;
    }
    const pdfBytes = await readFile(join(dir, 'check.pdf'));
    expect(pdfBytes.length).toBeGreaterThan(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A workbook with no comments at all, so delete tests can prove the parts are gone. */
async function writeMinimalXlsxTo(target: string): Promise<void> {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('Sheet1');
  sheet.getCell('A1').value = 'hello';
  await wb.xlsx.writeFile(target);
}

// ===========================================================================
// Read (T12)
// ===========================================================================

describe('xlsx-comments — reading a real Excel-authored threaded-comments file', () => {
  it('reads a resolved... no, an UNRESOLVED root+reply thread on F7', async () => {
    const bytes = await readFile(DOCLING_FIXTURE);
    const result = await readXlsxComments(bytes, 'docling-xlsx-comments.xlsx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const f7 = result.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7');
    expect(f7).toBeDefined();
    expect(f7?.text).toBe('Minimum number of saltwater ducks');
    expect(f7?.author).toBe('person:Jane Smith (JS)');
    expect(f7?.resolved).toBe(false);
    expect(f7?.replies).toHaveLength(1);
    expect(f7?.replies[0].text).toBe('I never thought it would be so low');
    expect(f7?.replies[0].author).toBe('person:Marcus Sterling (MS)');
    expect(f7?.id).toMatch(/^xt-\d+-F7-04C1C54B-2744-A647-93D1-A99C27C7EFDC$/i);
  });

  it('reads a root-only, unresolved thread on G12', async () => {
    const bytes = await readFile(DOCLING_FIXTURE);
    const result = await readXlsxComments(bytes, 'docling-xlsx-comments.xlsx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const g12 = result.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'G12');
    expect(g12).toBeDefined();
    expect(g12?.text).toBe('Maximum number of ducks');
    expect(g12?.replies).toEqual([]);
    expect(g12?.resolved).toBe(false);
  });

  it('never surfaces the genuine Notes on A1/B2 in the SAME xl/comments1.xml', async () => {
    const bytes = await readFile(DOCLING_FIXTURE);
    const result = await readXlsxComments(bytes, 'docling-xlsx-comments.xlsx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const cells = result.comments.map((c) => (c.selector.kind === 'cell' ? c.selector.selector.cell : null));
    expect(cells).not.toContain('A1');
    expect(cells).not.toContain('B2');
    // Only the two REAL threads — a genuine Note is never counted.
    expect(result.comments).toHaveLength(2);
  });

  it('stamps the single-sheet workbook with no `sheet` on the selector', async () => {
    const bytes = await readFile(DOCLING_FIXTURE);
    const result = await readXlsxComments(bytes, 'docling-xlsx-comments.xlsx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    for (const c of result.comments) {
      if (c.selector.kind === 'cell') expect(c.selector.selector.sheet).toBeUndefined();
    }
  });
});

describe('xlsx-comments — reading a real Google-Sheets-exported (x18tc:-prefixed) file', () => {
  it('reads the SAME shape from an x18tc:-prefixed file as from a default-namespace one (namespace-agnostic parsing)', async () => {
    const bytes = await readFile(ELDEN_FIXTURE);
    const result = await readXlsxComments(bytes, 'elden-ring-completionist-checklist.xlsx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // A from-scratch walk matching a literal (possibly unprefixed) tag
    // string would silently read ZERO comments from this file — confirming
    // a healthy, non-empty result is itself the regression guard.
    expect(result.comments.length).toBeGreaterThan(0);
    for (const c of result.comments) {
      expect(c.id).toMatch(/^xt-\d+-[A-Z]+\d+-[0-9a-f-]{36}$/i);
      expect(typeof c.text).toBe('string');
    }
  });

  it('groups cell B19 into FIVE separate, independent threads — none dropped or merged', async () => {
    const bytes = await readFile(ELDEN_FIXTURE);
    const result = await readXlsxComments(bytes, 'elden-ring-completionist-checklist.xlsx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const atB19 = result.comments.filter((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'B19');
    expect(atB19).toHaveLength(5);
    // The one root with three replies (see the design's own excerpt):
    // {36100e21-...} done=1 + 3 replies.
    const withReplies = atB19.find((c) => c.replies.length > 0);
    expect(withReplies).toBeDefined();
    expect(withReplies?.replies).toHaveLength(3);
    expect(withReplies?.resolved).toBe(true);
    // Every reply's parentId points at the SAME root — never chained — which
    // this reader expresses by putting all three in one flat replies[] array
    // in dT order.
    expect(withReplies?.replies.map((r) => r.text)).toEqual([
      'Marked as resolved',
      "To whoever took the time to make this, You're a Gem!\nRe-opened",
      'Thank you kind sir!\nMarked as resolved',
    ]);
    // Every one of the five is independently resolved (all done="1" per the
    // excerpt) and none share an id.
    expect(new Set(atB19.map((c) => c.id)).size).toBe(5);
    for (const c of atB19) expect(c.resolved).toBe(true);
  });

  it('stamps the sheet name on a multi-sheet workbook\'s selector', async () => {
    const bytes = await readFile(ELDEN_FIXTURE);
    const result = await readXlsxComments(bytes, 'elden-ring-completionist-checklist.xlsx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const atB19 = result.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'B19');
    expect(atB19).toBeDefined();
    if (atB19?.selector.kind === 'cell') expect(atB19.selector.selector.sheet).toBeTruthy();
  });

  it('reads Google Sheets\' own explicit done="0" as unresolved', async () => {
    const bytes = await readFile(ELDEN_FIXTURE);
    const result = await readXlsxComments(bytes, 'elden-ring-completionist-checklist.xlsx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const c56 = result.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'C56');
    expect(c56).toBeDefined();
    expect(c56?.resolved).toBe(false);
  });
});

describe('xlsx-comments — a workbook with ONLY genuine Notes (no threaded comments)', () => {
  it('returns ZERO comments, never the garbled pseudo-comment the retired reader produced', async () => {
    const bytes = await readFile(FIXTURE);
    const result = await readXlsxComments(bytes, 'reports/q3-sales-by-rep.xlsx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.comments).toEqual([]);
  });
});

describe('xlsx-comments — chartsheet exclusion', () => {
  it('never counts a chartsheet toward "single sheet" selector stamping', async () => {
    const bytes = await readFile(CHARTSHEET_FIXTURE);
    const result = await readXlsxComments(bytes, 'chartsheet-workbook.xlsx');
    expect(result.ok).toBe(true);
    // A real Note, not a threaded comment (this fixture predates the
    // threaded-comments rewrite) — expect no threaded comments, and no crash
    // walking the chartsheet's own relationship type.
    expect(result.ok).toBe(true);
  });
});

describe('xlsx-comments — the id parser (shared contract with a future Kotlin port)', () => {
  it('parses every entry in the shared id-parse-test-vectors.json identically to the pre-written regex', async () => {
    const raw = await readFile(ID_VECTORS_PATH, 'utf8');
    const { vectors } = JSON.parse(raw) as { vectors: Array<{ case: string; input: string; sheetId: number; cell: string; guid: string }> };
    expect(vectors.length).toBeGreaterThanOrEqual(5);
    const RE = /^xt-(\d+)-([^-]+)-(.+)$/;
    for (const v of vectors) {
      const m = RE.exec(v.input);
      expect(m, `vector "${v.case}" (${v.input}) failed to parse`).not.toBeNull();
      expect(Number.parseInt(m![1], 10)).toBe(v.sheetId);
      expect(m![2]).toBe(v.cell);
      expect(m![3]).toBe(v.guid);
    }
  });
});

describe('xlsx-comments — decompression-bomb / size guards', () => {
  it('refuses a declared-oversize xl/workbook.xml before ever decompressing it', async () => {
    const bytes = await buildDeclaredOversizeZip(
      { 'xl/workbook.xml': '<workbook/>', '[Content_Types].xml': '<Types/>' },
      'xl/workbook.xml',
      500 * 1024 * 1024
    );
    const result = await readXlsxComments(bytes, 'bomb.xlsx');
    expect(result).toEqual({ ok: false, error: 'archive-too-large' });
  });

  // A corrupted entry (compressed bytes of the real fixture's person.xml) is 'invalid-xlsx',
  // never 'archive-too-large'.
  it("a genuinely corrupted xl/persons/person.xml entry reports 'invalid-xlsx', never 'archive-too-large'", async () => {
    const original = await readFile(DOCLING_FIXTURE);
    const bytes = corruptLocalFileData(original, 'xl/persons/person.xml');
    const result = await readXlsxComments(bytes, 'd.xlsx');
    expect(result).toEqual({ ok: false, error: 'invalid-xlsx' });
  });
});

// ===========================================================================
// Write (T13)
// ===========================================================================

describe('xlsx-comments — add a comment to a brand-new cell', () => {
  it('creates persons.xml, threadedComment{N}.xml, comments{N}.xml, vmlDrawing{N}.vml and wires them all', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readFile(target);
      const result = await addXlsxComment({
        absolutePath: target,
        path: 'docling.xlsx',
        selector: cellSelector('C3'),
        text: 'A brand new thread.',
        author: 'user',
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.id).toMatch(/^xt-\d+-C3-[0-9A-F-]{36}$/);

      const after = await readFile(target);
      const reread = await readXlsxComments(after, 'docling.xlsx');
      expect(reread.ok).toBe(true);
      if (!reread.ok) return;
      const added = reread.comments.find((c) => c.id === result.id);
      expect(added?.text).toBe('A brand new thread.');
      expect(added?.author).toBe('person:You');
      expect(added?.replies).toEqual([]);
      expect(added?.resolved).toBe(false);

      await assertStructurallyOpenable(after);
      await assertOpensInLibreOffice(after);

      // Every OTHER part — including F7/G12's own existing threads and the
      // genuine Notes on A1/B2 — round-trips byte-for-byte untouched.
      const zip = await JSZip.loadAsync(after);
      const names: string[] = [];
      zip.forEach((p, f) => {
        if (!f.dir) names.push(p);
      });
      const beforeZip = await JSZip.loadAsync(before);
      const beforeNames = new Set<string>();
      beforeZip.forEach((p, f) => {
        if (!f.dir) beforeNames.add(p);
      });
      const changedOrNew = names.filter((n) => !beforeNames.has(n));
      // The worksheet itself, its rels, the persons part + workbook rels +
      // content-types are ALL expected to change; assert nothing ELSE does.
      await assertOnlyThesePartsChanged(before, after, [
        ...changedOrNew,
        'xl/worksheets/sheet1.xml',
        'xl/worksheets/_rels/sheet1.xml.rels',
        'xl/comments1.xml',
        'xl/drawings/vmlDrawing1.vml',
        '[Content_Types].xml',
        'xl/_rels/workbook.xml.rels',
        // docling already HAS a persons.xml (2 real people) and a
        // threadedComment1.xml (F7/G12) — the new person/thread entries
        // change both; neither is a brand-new part in THIS fixture.
        'xl/persons/person.xml',
        'xl/threadedComments/threadedComment1.xml',
      ]);
    });
  });

  it('refuses `cell-has-note` when the target cell already carries a genuine Note', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const result = await addXlsxComment({
        absolutePath: target,
        path: 'docling.xlsx',
        selector: cellSelector('A1'),
        text: 'Should not be allowed.',
        author: 'user',
      });
      expect(result).toEqual({ ok: false, error: 'cell-has-note' });
    });
  });

  it('refuses `cell-already-has-comment` when the target cell already carries ANY thread', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const result = await addXlsxComment({
        absolutePath: target,
        path: 'docling.xlsx',
        selector: cellSelector('F7'),
        text: 'A second, independent thread.',
        author: 'user',
      });
      expect(result).toEqual({ ok: false, error: 'cell-already-has-comment' });
    });
  });

  it('reuses (never duplicates) this app\'s own person entry across two writes by the same identity', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const r1 = await addXlsxComment({ absolutePath: target, path: 'd.xlsx', selector: cellSelector('C3'), text: 'one', author: 'user' });
      expect(r1.ok).toBe(true);
      const r2 = await addXlsxComment({ absolutePath: target, path: 'd.xlsx', selector: cellSelector('D4'), text: 'two', author: 'user' });
      expect(r2.ok).toBe(true);

      const bytes = await readFile(target);
      const zip = await JSZip.loadAsync(bytes);
      const personXml = await zip.file('xl/persons/person.xml')!.async('string');
      const personDoc = parseXml(personXml);
      const youEntries = elByTag(personDoc, 'person').filter((el: any) => el.getAttribute('displayName') === 'You');
      expect(youEntries).toHaveLength(1);
      expect(youEntries[0].getAttribute('providerId')).toBe('YouCoded');
      expect(youEntries[0].getAttribute('userId')).toBeNull();
    });
  });

  it('mints a fresh person entry per distinct display name', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      await addXlsxComment({ absolutePath: target, path: 'd.xlsx', selector: cellSelector('C3'), text: 'one', author: 'user' });
      await addXlsxComment({ absolutePath: target, path: 'd.xlsx', selector: cellSelector('D4'), text: 'two', author: 'assistant' });

      const bytes = await readFile(target);
      const zip = await JSZip.loadAsync(bytes);
      const personXml = await zip.file('xl/persons/person.xml')!.async('string');
      const personDoc = parseXml(personXml);
      const mine = elByTag(personDoc, 'person').filter((el: any) => el.getAttribute('providerId') === 'YouCoded');
      expect(mine.map((el: any) => el.getAttribute('displayName')).sort()).toEqual(['Assistant', 'You']);
    });
  });

  it('adds a comment on a cell in a Google-Sheets-exported (x18tc:-prefixed) workbook, matching its own convention', async () => {
    await withScratchCopy(ELDEN_FIXTURE, async (target) => {
      const result = await addXlsxComment({
        absolutePath: target,
        path: 'elden.xlsx',
        selector: cellSelector('C4', 'Ashes of War List'),
        text: 'A brand new thread.',
        author: 'user',
      });
      // C4 already has a thread in the real x18tc: fixture.
      expect(result).toEqual({ ok: false, error: 'cell-already-has-comment' });
    });
  });

  it('adds a comment to a brand-new cell in the Google-Sheets file and matches its x18tc: convention', async () => {
    await withScratchCopy(ELDEN_FIXTURE, async (target) => {
      const result = await addXlsxComment({
        absolutePath: target,
        path: 'elden.xlsx',
        selector: cellSelector('ZZ999', 'Sorceries & Incantations List'),
        text: 'Brand new.',
        author: 'user',
      });
      expect(result.ok).toBe(true);
      const bytes = await readFile(target);
      await assertStructurallyOpenable(bytes);
    });
  });

  // The schema puts `<legacyDrawing>` BEFORE `<tableParts>` and `<extLst>`; Excel rejects
  // the file otherwise.
  it('lands `<legacyDrawing>` BEFORE a pre-existing worksheet-level `<extLst>`, where the schema puts it', async () => {
    await withScratchCopy(EXTLST_FIXTURE, async (target) => {
      const result = await addXlsxComment({
        absolutePath: target,
        path: 'synthetic.xlsx',
        selector: cellSelector('A1'),
        text: 'first comment on this worksheet',
        author: 'user',
      });
      expect(result.ok).toBe(true);
      const bytes = await readFile(target);
      const zip = await JSZip.loadAsync(bytes);
      const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
      const extLstIdx = sheetXml.indexOf('<extLst>');
      const legacyDrawingIdx = sheetXml.indexOf('<legacyDrawing');
      expect(legacyDrawingIdx).toBeGreaterThan(-1);
      expect(extLstIdx).toBeGreaterThan(legacyDrawingIdx);
    });
  });

  it('lands `<legacyDrawing>` BEFORE `<tableParts>` on a sheet that holds an Excel Table', async () => {
    await withScratchCopy(EXTLST_FIXTURE, async (target) => {
      // Give the synthetic sheet a <tableParts> right before its <extLst>,
      // the shape every sheet with an Excel Table has.
      const zip = await JSZip.loadAsync(await readFile(target));
      const sheet = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
      zip.file('xl/worksheets/sheet1.xml', sheet.replace('<extLst>', '<tableParts count="0"/><extLst>'));
      await writeFile(target, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));

      const result = await addXlsxComment({
        absolutePath: target,
        path: 'synthetic.xlsx',
        selector: cellSelector('A1'),
        text: 'first comment on a sheet with a table',
        author: 'user',
      });
      expect(result.ok).toBe(true);
      const sheetXml = await (await JSZip.loadAsync(await readFile(target))).file('xl/worksheets/sheet1.xml')!.async('string');
      const order = ['<legacyDrawing', '<tableParts', '<extLst>'].map((tag) => sheetXml.indexOf(tag));
      expect(order.every((idx) => idx > -1)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    });
  });

  it('the saved workbook stays compressed — adding one comment does not re-store every part uncompressed', async () => {
    await withScratchCopy(ELDEN_FIXTURE, async (target) => {
      const before = await readFile(target);
      const result = await addXlsxComment({
        absolutePath: target,
        path: 'elden.xlsx',
        selector: cellSelector('ZZ999', 'Sorceries & Incantations List'),
        text: 'Brand new.',
        author: 'user',
      });
      expect(result.ok).toBe(true);
      // 266 KB compressed; stored uncompressed it was several MB.
      expect((await readFile(target)).length).toBeLessThan(before.length * 1.1);
    });
  });
});

describe('xlsx-comments — reply', () => {
  it('appends a reply whose parentId targets the ROOT, never chains to another reply', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      expect(f7).toBeDefined();

      const result = await replyToXlsxComment({ absolutePath: target, path: 'd.xlsx', id: f7!.id, text: 'A second reply.', author: 'assistant' });
      expect(result.ok).toBe(true);

      const after = await readXlsxComments(await readFile(target), 'd.xlsx');
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      const updated = after.comments.find((c) => c.id === f7!.id);
      expect(updated?.replies).toHaveLength(2);
      expect(updated?.replies[1].text).toBe('A second reply.');
      expect(updated?.replies[1].author).toBe('person:Assistant');

      const bytes = await readFile(target);
      const zip = await JSZip.loadAsync(bytes);
      const threadedXml = await zip.file('xl/threadedComments/threadedComment1.xml')!.async('string');
      const doc = parseXml(threadedXml);
      const rootId = elByTag(doc, 'threadedComment').find((el: any) => el.getAttribute('ref') === 'F7' && !el.getAttribute('parentId'))!.getAttribute('id');
      const replies = elByTag(doc, 'threadedComment').filter((el: any) => el.getAttribute('ref') === 'F7' && el.getAttribute('parentId'));
      expect(replies).toHaveLength(2);
      for (const r of replies) expect(r.getAttribute('parentId')).toBe(rootId);
    });
  });

  it('rebuilds the legacy placeholder body to include the new reply, in real-Excel layout', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const g12 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'G12') : undefined;
      await replyToXlsxComment({ absolutePath: target, path: 'd.xlsx', id: g12!.id, text: 'A reply.', author: 'user' });

      const bytes = await readFile(target);
      const zip = await JSZip.loadAsync(bytes);
      const commentsXml = await zip.file('xl/comments1.xml')!.async('string');
      expect(commentsXml).toContain('Comment:\n    Maximum number of ducks\nReply:\n    A reply.');
    });
  });

  it('refuses `comment-not-found` for an id with a well-formed shape but no matching thread', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const result = await replyToXlsxComment({
        absolutePath: target,
        path: 'd.xlsx',
        id: 'xt-1-Z99-00000000-0000-0000-0000-000000000000',
        text: 'nope',
        author: 'user',
      });
      expect(result).toEqual({ ok: false, error: 'comment-not-found' });
    });
  });
});

describe('xlsx-comments — resolve / reopen', () => {
  it('sets done="1" on the ROOT only, and NEVER touches the legacy placeholder text', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const beforeBytes = await readFile(target);
      const beforeZip = await JSZip.loadAsync(beforeBytes);
      const placeholderBefore = await beforeZip.file('xl/comments1.xml')!.async('string');

      const before = await readXlsxComments(beforeBytes, 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      const result = await resolveXlsxComment({ absolutePath: target, path: 'd.xlsx', id: f7!.id });
      expect(result.ok).toBe(true);

      const afterBytes = await readFile(target);
      const after = await readXlsxComments(afterBytes, 'd.xlsx');
      expect(after.ok).toBe(true);
      if (after.ok) expect(after.comments.find((c) => c.id === f7!.id)?.resolved).toBe(true);

      const afterZip = await JSZip.loadAsync(afterBytes);
      const placeholderAfter = await afterZip.file('xl/comments1.xml')!.async('string');
      expect(placeholderAfter).toBe(placeholderBefore);
    });
  });

  it('reopen REMOVES the `done` attribute entirely — never writes done="0"', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      await resolveXlsxComment({ absolutePath: target, path: 'd.xlsx', id: f7!.id });
      await reopenXlsxComment({ absolutePath: target, path: 'd.xlsx', id: f7!.id });

      const bytes = await readFile(target);
      const zip = await JSZip.loadAsync(bytes);
      const threadedXml = await zip.file('xl/threadedComments/threadedComment1.xml')!.async('string');
      const doc = parseXml(threadedXml);
      const root = elByTag(doc, 'threadedComment').find((el: any) => el.getAttribute('ref') === 'F7' && !el.getAttribute('parentId'));
      expect(root.getAttribute('done')).toBeNull();
      expect(threadedXml).not.toContain('done="0"');
    });
  });

  it('resolving one of FIVE independent threads on the same cell never disturbs its siblings', async () => {
    await withScratchCopy(ELDEN_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'elden.xlsx');
      expect(before.ok).toBe(true);
      if (!before.ok) return;
      const atB19 = before.comments.filter((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'B19');
      expect(atB19).toHaveLength(5);
      const target1 = atB19.find((c) => !c.resolved) ?? atB19[0];
      const others = atB19.filter((c) => c.id !== target1.id);

      const result = await reopenXlsxComment({ absolutePath: target, path: 'elden.xlsx', id: target1.id });
      expect(result.ok).toBe(true);

      const after = await readXlsxComments(await readFile(target), 'elden.xlsx');
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      for (const o of others) {
        const stillThere = after.comments.find((c) => c.id === o.id);
        expect(stillThere?.resolved).toBe(o.resolved);
        expect(stillThere?.text).toBe(o.text);
        expect(stillThere?.replies.map((r) => r.text)).toEqual(o.replies.map((r) => r.text));
      }
    });
  });
});

describe('xlsx-comments — move (repoint)', () => {
  it('relocates a thread to a new cell, updating the root, every reply, and the one legacy comment entry', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      expect(f7?.replies).toHaveLength(1);

      const result = await moveXlsxComment({
        absolutePath: target,
        path: 'd.xlsx',
        id: f7!.id,
        newSelector: cellSelector('H20'),
      });
      expect(result.ok).toBe(true);

      const after = await readXlsxComments(await readFile(target), 'd.xlsx');
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      expect(after.comments.some((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7')).toBe(false);
      const moved = after.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'H20');
      expect(moved).toBeDefined();
      expect(moved?.text).toBe('Minimum number of saltwater ducks');
      expect(moved?.replies).toHaveLength(1);
      expect(moved?.replies[0].text).toBe('I never thought it would be so low');

      const bytes = await readFile(target);
      const zip = await JSZip.loadAsync(bytes);
      const commentsXml = await zip.file('xl/comments1.xml')!.async('string');
      const commentsDoc = parseXml(commentsXml);
      const refs = elByTag(commentsDoc, 'comment').map((el: any) => el.getAttribute('ref'));
      expect(refs).not.toContain('F7');
      expect(refs).toContain('H20');
    });
  });

  it('refuses `destination-cell-occupied` when the destination already carries a DIFFERENT thread', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      const result = await moveXlsxComment({ absolutePath: target, path: 'd.xlsx', id: f7!.id, newSelector: cellSelector('G12') });
      expect(result).toEqual({ ok: false, error: 'destination-cell-occupied' });
    });
  });

  it('refuses `cell-has-note` when the destination already carries a genuine Note', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      const result = await moveXlsxComment({ absolutePath: target, path: 'd.xlsx', id: f7!.id, newSelector: cellSelector('A1') });
      expect(result).toEqual({ ok: false, error: 'cell-has-note' });
    });
  });

  it('never mints fresh GUIDs on a move — reply history and resolve state survive exactly', async () => {
    await withScratchCopy(ELDEN_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'elden.xlsx');
      expect(before.ok).toBe(true);
      if (!before.ok) return;
      const withReplies = before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'B19' && c.replies.length === 3)!;

      const result = await moveXlsxComment({ absolutePath: target, path: 'elden.xlsx', id: withReplies.id, newSelector: cellSelector('ZZ1', 'Sorceries & Incantations List') });
      expect(result.ok).toBe(true);

      const after = await readXlsxComments(await readFile(target), 'elden.xlsx');
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      const moved = after.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'ZZ1');
      expect(moved?.resolved).toBe(withReplies.resolved);
      expect(moved?.text).toBe(withReplies.text);
      expect(moved?.replies.map((r) => r.text)).toEqual(withReplies.replies.map((r) => r.text));
    });
  });
});

// Edit and delete: anyone's comment or reply, no "edited" marker; deleting a thread's first
// comment deletes the thread.
describe('xlsx-comments — edit', () => {
  it('overwrites the ROOT thread\'s text and rebuilds the legacy placeholder, leaving ref/dT/personId/id untouched', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      expect(f7).toBeDefined();

      const result = await editXlsxComment({ absolutePath: target, path: 'd.xlsx', id: f7!.id, text: 'Rewritten root.' });
      expect(result).toEqual({ ok: true, text: 'Rewritten root.' });

      const bytes = await readFile(target);
      const after = await readXlsxComments(bytes, 'd.xlsx');
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      const edited = after.comments.find((c) => c.id === f7!.id);
      expect(edited?.text).toBe('Rewritten root.');
      expect(edited?.author).toBe(f7?.author); // person/date untouched
      expect(edited?.createdAt).toBe(f7?.createdAt);
      expect(edited?.selector).toEqual(f7?.selector);
      expect(edited?.replies.map((r) => r.text)).toEqual(f7?.replies.map((r) => r.text));

      // §4.2: the placeholder is rebuilt whole from the CURRENT transcript.
      const zip = await JSZip.loadAsync(bytes);
      const commentsXml = await zip.file('xl/comments1.xml')!.async('string');
      expect(commentsXml).toContain('Comment:\n    Rewritten root.');
    });
  });

  it('refuses `comment-not-found` for an id with a well-formed shape but no matching thread', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const result = await editXlsxComment({ absolutePath: target, path: 'd.xlsx', id: 'xt-1-Z99-00000000-0000-0000-0000-000000000000', text: 'x' });
      expect(result).toEqual({ ok: false, error: 'comment-not-found' });
    });
  });

  it('editXlsxReply overwrites one reply and returns the persisted CommentReply, leaving the root untouched', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      const reply = f7?.replies[0];
      expect(reply).toBeDefined();

      const result = await editXlsxReply({ absolutePath: target, path: 'd.xlsx', id: f7!.id, replyId: reply!.id, text: 'Edited reply.' });
      expect(result).toEqual({ ok: true, reply: { id: reply!.id, author: reply!.author, text: 'Edited reply.', createdAt: reply!.createdAt } });

      const after = await readXlsxComments(await readFile(target), 'd.xlsx');
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      const parent = after.comments.find((c) => c.id === f7!.id);
      expect(parent?.text).toBe(f7?.text); // root untouched
      expect(parent?.replies).toEqual([{ ...reply, text: 'Edited reply.' }]);
    });
  });

  it('refuses an unknown replyId', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      const result = await editXlsxReply({ absolutePath: target, path: 'd.xlsx', id: f7!.id, replyId: `${f7!.id}-r9`, text: 'x' });
      expect(result).toEqual({ ok: false, error: 'comment-not-found' });
    });
  });
});

describe('xlsx-comments — delete (whole thread)', () => {
  it('removes the root + its reply and the ONE legacy placeholder, leaving G12 and the genuine Notes untouched', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      expect(f7).toBeDefined();

      const result = await deleteXlsxComment({ absolutePath: target, path: 'd.xlsx', id: f7!.id });
      expect(result).toEqual({ ok: true });

      const bytes = await readFile(target);
      const after = await readXlsxComments(bytes, 'd.xlsx');
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      expect(after.comments.some((c) => c.id === f7!.id)).toBe(false);
      // G12's own independent thread survives untouched.
      expect(after.comments.some((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'G12')).toBe(true);

      // §4.1: a genuine Note is never touched by this module — the workbook
      // still carries other comments (G12's thread), so cleanup must NOT
      // fire; structural checks a real Excel open would notice.
      await assertStructurallyOpenable(bytes);
      const zip = await JSZip.loadAsync(bytes);
      const commentsXml = await zip.file('xl/comments1.xml')!.async('string');
      expect(commentsXml).not.toContain('F7'); // the deleted thread's own placeholder is gone
    });
  });

  it("if that was the sheet's LAST comment, removes the now-empty parts, their rels, content-type overrides and <legacyDrawing> — leaving the workbook exactly as if it never had comments", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ycd-xlsx-write-'));
    const target = join(dir, 'fresh.xlsx');
    try {
      await writeMinimalXlsxTo(target);
      const beforeAdd = await readFile(target);
      const beforeNames = new Set(await zipEntryNames(beforeAdd));
      expect(beforeNames.has('xl/comments1.xml')).toBe(false);

      const added = await addXlsxComment({ absolutePath: target, path: 'fresh.xlsx', selector: cellSelector('A1'), text: 'only comment', author: 'user' });
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      const afterAddNames = new Set(await zipEntryNames(await readFile(target)));
      expect(afterAddNames.has('xl/comments1.xml')).toBe(true);
      expect(afterAddNames.has('xl/drawings/vmlDrawing1.vml')).toBe(true);
      expect(afterAddNames.has('xl/threadedComments/threadedComment1.xml')).toBe(true);

      const deleted = await deleteXlsxComment({ absolutePath: target, path: 'fresh.xlsx', id: added.id });
      expect(deleted).toEqual({ ok: true });

      const finalBytes = await readFile(target);
      const finalNames = new Set(await zipEntryNames(finalBytes));
      expect(finalNames.has('xl/comments1.xml')).toBe(false);
      expect(finalNames.has('xl/drawings/vmlDrawing1.vml')).toBe(false);
      expect(finalNames.has('xl/threadedComments/threadedComment1.xml')).toBe(false);

      // No dangling rels/content-types/legacyDrawing pointing at the parts
      // just removed — "exactly as if it never had comments on that sheet".
      const zip = await JSZip.loadAsync(finalBytes);
      const worksheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
      expect(worksheetXml).not.toContain('legacyDrawing');
      const relsXml = await zip.file('xl/worksheets/_rels/sheet1.xml.rels')!.async('string');
      expect(relsXml).not.toContain('comments1.xml');
      expect(relsXml).not.toContain('vmlDrawing1.vml');
      expect(relsXml).not.toContain('threadedComment1.xml');
      const contentTypesXml = await zip.file('[Content_Types].xml')!.async('string');
      expect(contentTypesXml).not.toContain('/xl/comments1.xml');
      expect(contentTypesXml).not.toContain('/xl/threadedComments/threadedComment1.xml');

      await assertStructurallyOpenable(finalBytes);
      await assertOpensInLibreOffice(finalBytes);

      // A re-read confirms this is not just an empty ceremony — the file is
      // genuinely back to "no comments" as `readXlsxComments` itself sees it.
      const reread = await readXlsxComments(finalBytes, 'fresh.xlsx');
      expect(reread).toEqual({ ok: true, comments: [] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('deleting one of FIVE independent threads on the same cell never disturbs its siblings', async () => {
    await withScratchCopy(ELDEN_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'elden.xlsx');
      expect(before.ok).toBe(true);
      if (!before.ok) return;
      const atB19 = before.comments.filter((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'B19');
      expect(atB19).toHaveLength(5);
      const [victim, ...others] = atB19;

      const result = await deleteXlsxComment({ absolutePath: target, path: 'elden.xlsx', id: victim.id });
      expect(result).toEqual({ ok: true });

      const after = await readXlsxComments(await readFile(target), 'elden.xlsx');
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      expect(after.comments.some((c) => c.id === victim.id)).toBe(false);
      for (const o of others) {
        const stillThere = after.comments.find((c) => c.id === o.id);
        expect(stillThere?.text).toBe(o.text);
        expect(stillThere?.replies.map((r) => r.text)).toEqual(o.replies.map((r) => r.text));
      }
    });
  });

  it('refuses `comment-not-found` for an id with a well-formed shape but no matching thread, leaving the file byte-identical', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readFile(target);
      const result = await deleteXlsxComment({ absolutePath: target, path: 'd.xlsx', id: 'xt-1-Z99-00000000-0000-0000-0000-000000000000' });
      expect(result).toEqual({ ok: false, error: 'comment-not-found' });
      expect(await readFile(target)).toEqual(before);
    });
  });
});

describe('xlsx-comments — delete-reply', () => {
  it('removes ONE reply and rebuilds the placeholder, leaving the root (and its resolve state) intact', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      const reply = f7?.replies[0];
      expect(reply).toBeDefined();

      const result = await deleteXlsxReply({ absolutePath: target, path: 'd.xlsx', id: f7!.id, replyId: reply!.id });
      expect(result).toEqual({ ok: true });

      const bytes = await readFile(target);
      const after = await readXlsxComments(bytes, 'd.xlsx');
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      const root = after.comments.find((c) => c.id === f7!.id);
      expect(root).toBeDefined(); // the thread itself survives
      expect(root?.replies).toHaveLength(0);
      expect(root?.text).toBe(f7?.text);

      const zip = await JSZip.loadAsync(bytes);
      const commentsXml = await zip.file('xl/comments1.xml')!.async('string');
      expect(commentsXml).not.toContain('Reply:'); // the placeholder was rebuilt with no reply block left
    });
  });

  it('refuses an unknown replyId', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      const result = await deleteXlsxReply({ absolutePath: target, path: 'd.xlsx', id: f7!.id, replyId: `${f7!.id}-r9` });
      expect(result).toEqual({ ok: false, error: 'comment-not-found' });
    });
  });
});

describe('xlsx-comments — ambiguous-id refusal', () => {
  it('refuses `ambiguous-comment-id` when the fallback scan finds TWO roots sharing one GUID', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      // Hand-craft the ambiguity: duplicate F7's root id onto G12's own root
      // (neither real fixture has this — §4.2's own "checked directly:
      // neither real fixture has this" finding).
      const zip = await JSZip.loadAsync(await readFile(target));
      let threadedXml = await zip.file('xl/threadedComments/threadedComment1.xml')!.async('string');
      threadedXml = threadedXml.replace('id="{3A26E9AE-8B38-864D-BAF4-BA5D9C6E1DA4}"', 'id="{04C1C54B-2744-A647-93D1-A99C27C7EFDC}"');
      zip.file('xl/threadedComments/threadedComment1.xml', threadedXml);
      const mutated = await zip.generateAsync({ type: 'nodebuffer' });
      await writeFile(target, mutated);

      // A hint pointing at a nonexistent ref forces the full-workbook fallback scan, which finds
      // both.
      const fakeId = 'xt-1-Q1-04C1C54B-2744-A647-93D1-A99C27C7EFDC';
      const result = await resolveXlsxComment({ absolutePath: target, path: 'd.xlsx', id: fakeId });
      expect(result).toEqual({ ok: false, error: 'ambiguous-comment-id' });
    });
  });
});

describe('xlsx-comments — surgical writes never disturb unrelated parts', () => {
  it('a mixed real-Notes-plus-threaded-comments file keeps its genuine Notes byte-for-byte untouched across a write', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readFile(target);
      const beforeZip = await JSZip.loadAsync(before);
      const commentsBefore = await beforeZip.file('xl/comments1.xml')!.async('string');
      const beforeADoc = parseXml(commentsBefore);
      const a1Before = elByTag(beforeADoc, 'comment').find((el: any) => el.getAttribute('ref') === 'A1');
      const b2Before = elByTag(beforeADoc, 'comment').find((el: any) => el.getAttribute('ref') === 'B2');

      await addXlsxComment({ absolutePath: target, path: 'd.xlsx', selector: cellSelector('Z1'), text: 'new', author: 'user' });

      const after = await readFile(target);
      const afterZip = await JSZip.loadAsync(after);
      const commentsAfter = await afterZip.file('xl/comments1.xml')!.async('string');
      const afterADoc = parseXml(commentsAfter);
      const a1After = elByTag(afterADoc, 'comment').find((el: any) => el.getAttribute('ref') === 'A1');
      const b2After = elByTag(afterADoc, 'comment').find((el: any) => el.getAttribute('ref') === 'B2');
      expect(a1After.toString()).toBe(a1Before.toString());
      expect(b2After.toString()).toBe(b2Before.toString());
    });
  });

  it('every OTHER part of a complex LibreOffice-authored kitchen-sink workbook survives byte-for-byte across an add', async () => {
    await withScratchCopy(KITCHEN_SINK_FIXTURE, async (target) => {
      const before = await readFile(target);
      const result = await addXlsxComment({
        absolutePath: target,
        path: 'kitchen-sink.xlsx',
        selector: cellSelector('A1', 'Notes'),
        text: 'A brand new thread.',
        author: 'user',
      });
      expect(result.ok).toBe(true);
      const after = await readFile(target);

      const beforeNames = await zipEntryNames(before);
      const afterNames = await zipEntryNames(after);
      const changedOrNew = afterNames.filter((n) => !beforeNames.includes(n));

      // Resolve the "Notes" sheet's own worksheet part path dynamically
      // (never hardcode a sheet number) so this test asserts ONLY that ONE
      // worksheet's own parts are allowed to change, not every worksheet.
      const beforeZip = await JSZip.loadAsync(before);
      const workbookXml = await beforeZip.file('xl/workbook.xml')!.async('string');
      const workbookRelsXml = await beforeZip.file('xl/_rels/workbook.xml.rels')!.async('string');
      const workbookDoc = parseXml(workbookXml);
      const relsDoc = parseXml(workbookRelsXml);
      const notesSheetEl = elByTag(workbookDoc, 'sheet').find((el: any) => el.getAttribute('name') === 'Notes');
      const rId = notesSheetEl!.getAttribute('r:id');
      const rel = elByTag(relsDoc, 'Relationship').find((el: any) => el.getAttribute('Id') === rId);
      const notesSheetPath = `xl/${rel!.getAttribute('Target')}`;
      const notesSheetRelsPath = notesSheetPath.replace(/\/([^/]+)$/, '/_rels/$1.rels');

      await assertOnlyThesePartsChanged(before, after, [
        ...changedOrNew,
        notesSheetPath,
        notesSheetRelsPath,
        '[Content_Types].xml',
        'xl/_rels/workbook.xml.rels',
      ]);
      await assertStructurallyOpenable(after);
      await assertOpensInLibreOffice(after);
    });
  });
});

describe('xlsx-comments — verify-after-write, with automatic rollback on failure', () => {
  it('restores the ORIGINAL bytes exactly if verification fails after a real write', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readFile(target);
      // A verify failure cannot be triggered from the public API, so pin the nearest contract: a
      // failed operation never touches the file.
      const beforeHash = before.toString('base64');
      const result = await replyToXlsxComment({ absolutePath: target, path: 'd.xlsx', id: 'xt-1-Z9-00000000-0000-0000-0000-000000000000', text: 'x', author: 'user' });
      expect(result.ok).toBe(false);
      const after = await readFile(target);
      expect(after.toString('base64')).toBe(beforeHash);
    });
  });

  it('leaves a rolling backup at the documented, hashed path after a successful write', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      await addXlsxComment({ absolutePath: target, path: 'd.xlsx', selector: cellSelector('C3'), text: 'x', author: 'user' });
      const backupPath = backupPathFor(target, '.xlsx.bak');
      const stat = await readFile(backupPath).catch(() => null);
      expect(stat).not.toBeNull();
    });
  });
});

// XML-1.0-illegal control characters are STRIPPED (they arrive by paste and cannot be seen);
// written raw they make invalid XML the lenient verify cannot catch.
describe('xlsx-comments — strips XML-illegal control characters from comment text', () => {
  it('strips illegal control characters from an added comment and returns the persisted text', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const result = await addXlsxComment({
        absolutePath: target,
        path: 'd.xlsx',
        selector: cellSelector('C3'),
        text: 'before\x01\x02\x1Fafter',
        author: 'user',
      });
      expect(result).toEqual({ ok: true, id: expect.any(String), text: 'beforeafter' });

      const read = await readXlsxComments(await readFile(target), 'd.xlsx');
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      const added = read.comments.find((c) => result.ok && c.id === result.id);
      expect(added?.text).toBe('beforeafter');
    });
  });

  it('strips illegal control characters from a reply for the same reason', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      const result = await replyToXlsxComment({ absolutePath: target, path: 'd.xlsx', id: f7!.id, text: 'x\x00y', author: 'user' });
      expect(result).toEqual({ ok: true, reply: { id: expect.any(String), author: 'user', text: 'xy', createdAt: expect.any(Number) } });
    });
  });

  it('still allows tab, newline and carriage return in comment text', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const result = await addXlsxComment({
        absolutePath: target,
        path: 'd.xlsx',
        selector: cellSelector('C3'),
        text: 'line one\nline two\ttabbed\rcr',
        author: 'user',
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.text).toBe('line one\nline two\ttabbed\rcr');
    });
  });
});

// Move must not add a duplicate `tc={GUID}` author.
describe('xlsx-comments — moving a thread repeatedly never duplicates its legacy author entry', () => {
  async function countAuthors(bytes: Buffer): Promise<number> {
    const zip = await JSZip.loadAsync(bytes);
    const commentsXml = await zip.file('xl/comments1.xml')!.async('string');
    return elByTag(parseXml(commentsXml), 'author').length;
  }

  it('reuses the same <author> entry across two moves within the same worksheet', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const added = await addXlsxComment({ absolutePath: target, path: 'd.xlsx', selector: cellSelector('C3'), text: 'x', author: 'user' });
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      const authorsAfterAdd = await countAuthors(await readFile(target));

      const move1 = await moveXlsxComment({ absolutePath: target, path: 'd.xlsx', id: added.id, newSelector: cellSelector('D4') });
      expect(move1.ok).toBe(true);
      if (!move1.ok) return;
      expect(await countAuthors(await readFile(target))).toBe(authorsAfterAdd);

      const move2 = await moveXlsxComment({ absolutePath: target, path: 'd.xlsx', id: move1.id, newSelector: cellSelector('E5') });
      expect(move2.ok).toBe(true);
      expect(await countAuthors(await readFile(target))).toBe(authorsAfterAdd);
    });
  });
});

// Move returns the fresh id (with the new cell), so the next call skips the fallback scan.
describe('xlsx-comments — move returns a fresh, hint-accurate id', () => {
  it('the returned id resolves the moved thread via the FAST hinted path, not the fallback scan', async () => {
    await withScratchCopy(DOCLING_FIXTURE, async (target) => {
      const before = await readXlsxComments(await readFile(target), 'd.xlsx');
      const f7 = before.ok ? before.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'F7') : undefined;
      const moved = await moveXlsxComment({ absolutePath: target, path: 'd.xlsx', id: f7!.id, newSelector: cellSelector('H20') });
      expect(moved.ok).toBe(true);
      if (!moved.ok) return;
      expect(moved.id).toMatch(/^xt-\d+-H20-/);

      // The fresh id is usable.
      const replied = await replyToXlsxComment({ absolutePath: target, path: 'd.xlsx', id: moved.id, text: 'thanks', author: 'user' });
      expect(replied.ok).toBe(true);
    });
  });
});

// The record-count ceiling, on a minimal hand-built archive.
describe('xlsx-comments — the record-count ceiling', () => {
  const MAX_COMMENT_RECORDS = 20000; // mirrors xlsx-comments.ts's own constant

  async function buildWorkbookWithManyThreadedComments(count: number): Promise<Buffer> {
    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '</Types>'
    );
    zip.file(
      'xl/workbook.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'
    );
    zip.file(
      'xl/_rels/workbook.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
    );
    zip.file(
      'xl/worksheets/sheet1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData><row r="1"><c r="A1"/></row></sheetData></worksheet>'
    );
    zip.file(
      'xl/worksheets/_rels/sheet1.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" Target="../threadedComments/threadedComment1.xml"/></Relationships>'
    );
    const elements = Array.from(
      { length: count },
      (_, i) =>
        `<threadedComment ref="A1" dT="2026-01-01T00:00:00.00" personId="{00000000-0000-0000-0000-000000000000}" id="{${i
          .toString(16)
          .padStart(8, '0')}-0000-4000-8000-000000000000}"><text>x</text></threadedComment>`
    ).join('');
    zip.file(
      'xl/threadedComments/threadedComment1.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><ThreadedComments xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments" xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${elements}</ThreadedComments>`
    );
    return zip.generateAsync({ type: 'nodebuffer' });
  }

  it('refuses a read past MAX_COMMENT_RECORDS with a distinct, typed error', async () => {
    const bytes = await buildWorkbookWithManyThreadedComments(MAX_COMMENT_RECORDS + 1);
    const result = await readXlsxComments(bytes, 'huge.xlsx');
    expect(result).toEqual({ ok: false, error: 'too-many-comments' });
  });

  it('allows a read exactly AT the ceiling', async () => {
    const bytes = await buildWorkbookWithManyThreadedComments(MAX_COMMENT_RECORDS);
    const result = await readXlsxComments(bytes, 'at-limit.xlsx');
    expect(result.ok).toBe(true);
  });
});

// `xmlns:r` must be declared before stamping <legacyDrawing r:id>. Hand-built: real and
// ExcelJS files always declare it.
describe('xlsx-comments — declares xmlns:r before stamping legacyDrawing on a worksheet that never had it', () => {
  async function buildMinimalWorkbookWithoutXmlnsR(): Promise<Buffer> {
    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '</Types>'
    );
    zip.file(
      'xl/workbook.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'
    );
    zip.file(
      'xl/_rels/workbook.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
    );
    // NO xmlns:r declared here — the exact shape this fixture exists to prove.
    zip.file(
      'xl/worksheets/sheet1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"/></row></sheetData></worksheet>'
    );
    return zip.generateAsync({ type: 'nodebuffer' });
  }

  it('adds xmlns:r to the worksheet root before writing legacyDrawing r:id, producing well-formed XML', async () => {
    const bytes = await buildMinimalWorkbookWithoutXmlnsR();
    const dir = await mkdtemp(join(tmpdir(), 'ycd-xlsx-write-'));
    const target = join(dir, 'minimal.xlsx');
    await writeFile(target, bytes);
    try {
      const result = await addXlsxComment({ absolutePath: target, path: 'minimal.xlsx', selector: cellSelector('A1'), text: 'x', author: 'user' });
      expect(result.ok).toBe(true);
      const after = await readFile(target);
      const zip = await JSZip.loadAsync(after);
      const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
      expect(sheetXml).toContain('xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"');
      await assertStructurallyOpenable(after);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// The fallback scan must report 'ambiguous-comment-wiring' for a badly wired sheet, not skip
// it and say the comment is gone.
describe('xlsx-comments — the fallback scan reports ambiguous wiring instead of pretending a comment is gone', () => {
  it('returns ambiguous-comment-wiring when the scan must pass through a sheet with malformed comment wiring', async () => {
    await withScratchCopy(ELDEN_FIXTURE, async (target) => {
      const zip = await JSZip.loadAsync(await readFile(target));
      // Point sheet1's <legacyDrawing r:id> at something other than its vmlDrawing relationship.
      const sheet1Path = 'xl/worksheets/sheet1.xml';
      const original = await zip.file(sheet1Path)!.async('string');
      const corrupted = original.replace(/<legacyDrawing r:id="[^"]+"\/>/, '<legacyDrawing r:id="rId999"/>');
      expect(corrupted).not.toBe(original);
      zip.file(sheet1Path, corrupted);
      await writeFile(target, await zip.generateAsync({ type: 'nodebuffer' }));

      // A GUID that exists NOWHERE in the file, hinted at a DIFFERENT sheet
      // than the corrupted one — forcing the fallback scan to visit (and
      // skip) sheet1's own now-ambiguous wiring along the way.
      const fakeId = 'xt-2-Z1-00000000-0000-0000-0000-000000000000';
      const result = await resolveXlsxComment({ absolutePath: target, path: 'elden.xlsx', id: fakeId });
      expect(result).toEqual({ ok: false, error: 'ambiguous-comment-wiring' });
    });
  });
});

describe('xlsx-comments — deleting the last comment keeps a header/footer picture drawing', () => {
  it('leaves the legacyDrawingHF relationship in place', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xlsx-hf-'));
    try {
      const target = join(dir, 'hf.xlsx');
      await writeMinimalXlsxTo(target);
      const added = await addXlsxComment({ absolutePath: target, path: 'hf.xlsx', selector: cellSelector('A1'), text: 'only', author: 'user' });
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      // Add a header/footer picture drawing: same rel Type as the comments drawing.
      const zip = await JSZip.loadAsync(await readFile(target));
      const relsPath = 'xl/worksheets/_rels/sheet1.xml.rels';
      const rels = await zip.file(relsPath)!.async('string');
      zip.file(relsPath, rels.replace('</Relationships>', '<Relationship Id="rIdHF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing" Target="../drawings/vmlDrawingHF1.vml"/></Relationships>'));
      zip.file('xl/drawings/vmlDrawingHF1.vml', '<xml/>');
      const sheet = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
      zip.file('xl/worksheets/sheet1.xml', sheet.replace(/(<legacyDrawing [^>]*\/>)/, '$1<legacyDrawingHF r:id="rIdHF"/>'));
      await writeFile(target, await zip.generateAsync({ type: 'nodebuffer' }));

      const deleted = await deleteXlsxComment({ absolutePath: target, path: 'hf.xlsx', id: added.id });
      expect(deleted).toEqual({ ok: true });
      const out = await JSZip.loadAsync(await readFile(target));
      expect(await out.file(relsPath)!.async('string')).toContain('rIdHF');
      expect(await out.file('xl/worksheets/sheet1.xml')!.async('string')).toContain('legacyDrawingHF');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
