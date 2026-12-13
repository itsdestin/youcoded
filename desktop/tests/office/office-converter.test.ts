import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { inflateSync } from 'node:zlib';
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import JSZip from 'jszip';
import { convert, exportFormatFor, exportParams, FORMAT, formatFor, killRunningConverters, networkContainmentAvailable, pdfFontData, printParams, X2tError } from '../../src/main/office/x2t';
import { ADDON_ROOT as ROOT, HAS_ADDON, LEDGER, MEMO, PICTURE, X2T_WARMUP_BUDGET_MS } from '../helpers/office-engine';

describe('what the translator is asked for', () => {
  it('maps the three document kinds case-insensitively, offers each kind its own export formats, and refuses the rest', () => {
    expect(formatFor('a.DOCX')).toBe(FORMAT.docx);
    expect(formatFor('b.xlsx')).toBe(FORMAT.xlsx);
    expect(formatFor('c.pptx')).toBe(FORMAT.pptx);
    expect(formatFor('a.odt')).toBeNull();
    expect(formatFor('a.bin')).toBeNull();
    const offered: Array<[string, string, number]> = [
      ['a.docx', 'b.PDF', FORMAT.pdf], ['a.docx', 'b.odt', FORMAT.odt], ['a.docx', 'b.rtf', FORMAT.rtf], ['a.docx', 'b.txt', FORMAT.txt],
      ['a.DOCX', 'b.docx', FORMAT.docx], ['a.xlsx', 'b.ods', FORMAT.ods], ['a.xlsx', 'b.csv', FORMAT.csv], ['a.pptx', 'b.odp', FORMAT.odp], ['a.pptx', 'b.pdf', FORMAT.pdf],
    ];
    for (const [from, to, fmt] of offered) expect(exportFormatFor(`/d/${from}`, `/e/${to}`), `${from} -> ${to}`).toBe(fmt);
    // Another kind's formats, legacy formats, a name without a format, and a source that is not an Office kind.
    for (const [from, to] of [['a.docx', 'b.xlsx'], ['a.pptx', 'b.txt'], ['a.xlsx', 'b.odt'], ['a.docx', 'b.doc'], ['a.docx', 'b'], ['a.odt', 'b.pdf']]) {
      expect(exportFormatFor(`/d/${from}`, `/e/${to}`), `${from} -> ${to}`).toBeNull();
    }
  });

  it('passes only a checked page list to print, and names a selection print (which cannot be done from the saved document)', () => {
    const native = (pages: unknown) => JSON.stringify({ nativeOptions: { pages } });
    expect(printParams('docx', JSON.stringify({ nativeOptions: { pages: '2-3,5', printer: 'Office', copies: 3 } }))).toEqual({ json: '{"nativeOptions":{"pages":"2-3,5"}}' });
    expect(printParams('pptx', native(' 2 '))).toEqual({ json: '{"nativeOptions":{"pages":"2"}}' });
    // The whole document, nothing given, or not JSON: nothing is passed. A malformed list is dropped, not passed on.
    for (const none of [native('all'), undefined, 'not json', ...['0', '1-', '1;2', 'a', '<x/>', '1'.repeat(10), 5].map(native)]) {
      expect(printParams('docx', none)).toEqual({});
    }
    for (const [kind, json] of [
      ['docx', { printOptions: { selection: 1 } }],
      ['pptx', { printOptions: { selection: 1 }, nativeOptions: { pages: '1' } }],
      ['xlsx', { adjustOptions: { printType: 2 } }],
    ] as const) expect(printParams(kind, JSON.stringify(json))).toBe('selection');
    // A workbook gets the same checked range as its PDF export.
    const range = JSON.stringify({ adjustOptions: { printType: 1, startPageIndex: 1, endPageIndex: 2, bogus: 'x' }, spreadsheetLayout: { ignorePrintArea: true } });
    expect(printParams('xlsx', range)).toEqual(exportParams(FORMAT.pdf, 'xlsx', undefined, range));
    expect(printParams('xlsx', undefined)).toEqual({});
  });

  it("passes a CSV's encoding and delimiter and a spreadsheet PDF's print range as the editor sends them, and drops anything malformed", () => {
    const csv = (opts: unknown) => exportParams(FORMAT.csv, 'xlsx', opts, '');
    expect(csv({ codePage: 44, delimiter: [2], delimiterChar: null })).toEqual({ csvEncoding: 44, csvDelimiter: 2 });
    expect(csv({ codePage: 46, delimiter: [], delimiterChar: '|' })).toEqual({ csvEncoding: 46, csvDelimiterChar: '|' });
    for (const junk of [{ codePage: 999, delimiter: [9], delimiterChar: '"' }, { codePage: '44', delimiter: '2', delimiterChar: 'ab' }, { codePage: 1.5, delimiter: [], delimiterChar: '\n' }, 'junk']) {
      expect(csv(junk)).toEqual({});
    }
    // Only a CSV takes text options; a TXT's encoding is one x2t ignores.
    expect(exportParams(FORMAT.txt, 'docx', { codePage: 44 }, '')).toEqual({});
    const json = JSON.stringify({
      spreadsheetLayout: { ignorePrintArea: true, sheetsProps: [{ big: 'model copy' }] },
      adjustOptions: { printType: 1, startPageIndex: 2, endPageIndex: 3, activeSheetsArray: [0, 2] },
      translate: { lots: 'of strings' },
    });
    expect(JSON.parse(exportParams(FORMAT.pdf, 'xlsx', null, json).json!)).toEqual({ spreadsheetLayout: { ignorePrintArea: true }, adjustOptions: { printType: 1, startPageIndex: 2, endPageIndex: 3, activeSheetsArray: [0, 2] } });
    // No print type: sdkjs would print the whole workbook, so nothing is passed; nor for a bad type, bad JSON or a document.
    for (const [kind, pdfJson] of [
      ['xlsx', JSON.stringify({ adjustOptions: { startPageIndex: 1 } })],
      ['xlsx', JSON.stringify({ adjustOptions: { printType: 7, activeSheetsArray: ['x'] } })],
      ['xlsx', '{not json'],
      ['docx', JSON.stringify({ adjustOptions: { printType: 0 } })],
    ] as const) expect(exportParams(FORMAT.pdf, kind, null, pdfJson)).toEqual({});
  });
});

describe.skipIf(!HAS_ADDON)('the bundled translator', () => {
  let dir: string;
  const jobsIn = async (d: string) => (await readdir(d)).filter((n) => n.startsWith('job-'));
  const zipEntries = async (file: string) => Object.keys((await JSZip.loadAsync(await readFile(file))).files);

  beforeAll(async () => {
    const warm = await mkdtemp(path.join(tmpdir(), 'x2t-warm-'));
    try {
      await convert(ROOT, MEMO, path.join(warm, 'Editor.bin'), FORMAT.bin, warm);
    } finally {
      await rm(warm, { recursive: true, force: true, maxRetries: 3 });
    }
  }, X2T_WARMUP_BUDGET_MS);
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'x2t-test-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); });

  it('round-trips a document through the editor form, keeping its picture, leaving no job folders, even in an oddly named folder', async () => {
    // WHY a smaller set on Windows: < > " cannot be in a Windows file name at all; & and ' can.
    const odd = await mkdtemp(path.join(dir, process.platform === 'win32' ? "Tom & Jerry's-" : 'Tom & <Jerry> "q"-'));
    const bin = path.join(odd, 'Editor.bin');
    const back = path.join(dir, 'back.docx');
    await convert(ROOT, PICTURE, bin, FORMAT.bin, dir);
    await convert(ROOT, bin, back, FORMAT.docx, dir);
    expect((await stat(back)).size).toBeGreaterThan(1024);
    expect((await zipEntries(back)).filter((n) => n.startsWith('word/media/')).length).toBeGreaterThan(0);
    expect(await jobsIn(dir)).toEqual([]);
    // A missing input is an X2tError, and no job folder is left for it either.
    await expect(convert(ROOT, path.join(dir, 'missing.docx'), path.join(dir, 'x.bin'), FORMAT.bin, dir)).rejects.toBeInstanceOf(X2tError);
    expect(await jobsIn(dir)).toEqual([]);
  }, X2T_WARMUP_BUDGET_MS);

  // WHY each check (measured): without the add-on's matching native.js the PDF renderer crashed and wrote nothing; without
  // font data listing real font files it wrote a PDF whose every character was glyph 0 — a blank page. So the glyphs are read back.
  it('writes a real PDF with its text drawn, making the font data once per temp base', async () => {
    const bin = path.join(dir, 'Editor.bin');
    const pdf = path.join(dir, 'out.pdf');
    await convert(ROOT, MEMO, bin, FORMAT.bin, dir);
    const fonts = await pdfFontData(ROOT, dir);
    expect(await pdfFontData(ROOT, dir)).toBe(fonts);
    expect(fonts.startsWith(dir)).toBe(true);
    expect((await stat(fonts)).size).toBeGreaterThan(0);
    await convert(ROOT, bin, pdf, FORMAT.pdf, dir, undefined, { allFontsPath: fonts });
    const bytes = await readFile(pdf);
    expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const glyphs: string[] = [];
    for (const m of bytes.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
      let text: string;
      try { text = inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { continue; }
      for (const g of text.matchAll(/<([0-9A-Fa-f]{4})>/g)) glyphs.push(g[1]);
    }
    expect(glyphs.some((g) => g !== '0000')).toBe(true);
  }, X2T_WARMUP_BUDGET_MS);

  it('writes a spreadsheet as CSV in the chosen encoding and delimiter, and as a PDF of only the chosen pages', async () => {
    const bin = path.join(dir, 'Editor.bin');
    await convert(ROOT, LEDGER, bin, FORMAT.bin, dir);
    const csv = path.join(dir, 'out.csv');
    await convert(ROOT, bin, csv, FORMAT.csv, dir, undefined, { params: { csvEncoding: 44, csvDelimiter: 2 } });
    const bytes = await readFile(csv);
    expect(bytes.subarray(0, 12).toString('latin1')).toBe('City;Amount;');
    expect(bytes.includes(Buffer.from('Z\xfcrich', 'latin1'))).toBe(true); // windows-1252, no BOM
    await convert(ROOT, bin, csv, FORMAT.csv, dir, undefined, { params: { csvEncoding: 46, csvDelimiterChar: '|' } });
    expect((await readFile(csv, 'utf8')).replace(/^﻿/, '').startsWith('City|Amount|Note')).toBe(true);
    const fonts = await pdfFontData(ROOT, dir);
    const pages = async (json?: string) => {
      const pdf = path.join(dir, `p-${Math.random().toString(36).slice(2)}.pdf`);
      await convert(ROOT, bin, pdf, FORMAT.pdf, dir, undefined, { allFontsPath: fonts, params: json ? { json } : undefined });
      return [...(await readFile(pdf)).toString('latin1').matchAll(/\/Type\s*\/Page(?![s\w])/g)].length;
    };
    expect(await pages()).toBeGreaterThan(1);
    expect(await pages(JSON.stringify({ adjustOptions: { printType: 0, endPageIndex: 1 } }))).toBe(1);
  }, X2T_WARMUP_BUDGET_MS);

  // The containment nests each job in a private folder, so a picture name that climbs out of it, or a web address, must
  // reach nothing outside the job.
  it('does not embed a file a "../" picture name points outside the job at, and does not fetch a web-address picture', async () => {
    // The editor form stores the picture name as length-prefixed UTF-16LE, so a same-length swap
    // ("image1.png" -> "../big.png") plants a traversal without disturbing any length field.
    const seed = path.join(dir, 'Editor.bin');
    await convert(ROOT, PICTURE, seed, FORMAT.bin, dir);
    const buf = await readFile(seed);
    const at = buf.indexOf(Buffer.from('image1.png', 'utf16le'));
    expect(at).toBeGreaterThan(-1);
    Buffer.from('../big.png', 'utf16le').copy(buf, at);
    // The session folder has an empty media/ and, one level up, a VALID png (an invalid file would be dropped for
    // unrelated reasons and hide an escape).
    const s = await mkdtemp(path.join(dir, 'session-'));
    await mkdir(path.join(s, 'media'));
    await writeFile(path.join(s, 'big.png'), await (await JSZip.loadAsync(await readFile(PICTURE))).file('word/media/image1.png')!.async('nodebuffer'));
    await writeFile(path.join(s, 'Editor.bin'), buf);
    const out = path.join(dir, 'escaped.docx');
    await convert(ROOT, path.join(s, 'Editor.bin'), out, FORMAT.docx, dir);
    // The save succeeds, and because the only picture pointed OUTSIDE the job it is dropped: no media at all.
    expect((await stat(out)).size).toBeGreaterThan(1024);
    expect((await zipEntries(out)).filter((n) => n.startsWith('word/media/') && !n.endsWith('/'))).toEqual([]);

    // A picture that is a web address (an EXTERNAL relationship x2t would download during translation).
    const hits: string[] = [];
    const server = http.createServer((req, res) => { hits.push(req.url ?? ''); res.writeHead(200, { 'content-type': 'image/png' }); res.end(Buffer.from('\x89PNG\r\n\x1a\n', 'latin1')); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/remote-pic.png`;
      const z = await JSZip.loadAsync(await readFile(PICTURE));
      z.file('word/_rels/document.xml.rels', (await z.file('word/_rels/document.xml.rels')!.async('string')).replace('Target="media/image1.png"/>', `Target="${url}" TargetMode="External"/>`));
      z.file('word/document.xml', (await z.file('word/document.xml')!.async('string')).replace('<a:blip r:embed="rId9"/>', '<a:blip r:link="rId9"/>'));
      const ext = path.join(dir, 'external.docx');
      await writeFile(ext, await z.generateAsync({ type: 'nodebuffer' }));
      const bin = path.join(dir, 'ext.bin');
      await convert(ROOT, ext, bin, FORMAT.bin, dir);
      expect((await stat(bin)).size).toBeGreaterThan(0); // the translation always succeeds
      // Where the platform can contain the network (x2t ignores proxy variables), the server must have seen nothing.
      if (await networkContainmentAvailable()) expect(hits).toEqual([]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, X2T_WARMUP_BUDGET_MS);
});

describe('the guards in front of the converter', () => {
  // The guard runs before x2t, so it needs no bundled converter.
  it('refuses save data whose "../" depth exceeds the contained nest, and lets ordinary data through to the converter', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'x2t-guard-'));
    try {
      const from = path.join(base, 'Editor.bin');
      const tryConvert = async (text: string) => {
        await writeFile(from, Buffer.from(text, 'utf16le'));
        return (await convert('/no/such/addon', from, path.join(base, 'out.docx'), FORMAT.docx, base).then(() => null, (e) => e)) as X2tError | null;
      };
      // 60 "../" sequences: far deeper than the nest, which is a fixed depth.
      const escaped = await tryConvert('../'.repeat(60));
      expect(escaped).toBeInstanceOf(X2tError);
      expect(escaped?.code).toBe('escape');
      // No bundled x2t here, so ordinary data fails later than the guard — but NOT with the guard's 'escape'.
      expect((await tryConvert('image1.png'))?.code).not.toBe('escape');
    } finally {
      await rm(base, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('rejects without recreating a removed temp base', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'x2t-gone-'));
    try {
      const gone = path.join(parent, 'base');
      await expect(convert('/unused', '/unused/in.docx', path.join(parent, 'Editor.bin'), FORMAT.bin, gone)).rejects.toThrow();
      expect(existsSync(gone)).toBe(false);
    } finally {
      await rm(parent, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

// A stand-in converter: a tiny shell script at <root>/converter/x2t (POSIX only). It lets the failure shapes be tested without the real x2t.
describe.skipIf(process.platform === 'win32')('failures of the converter, with a stand-in', () => {
  let root: string;
  let input: string; // a real input file: convert copies the input into its contained job folder
  const out = () => path.join(root, 'out.bin');
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'x2t-fake-'));
    await mkdir(path.join(root, 'converter'));
    input = path.join(root, 'in.docx');
    await writeFile(input, 'x');
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  async function fakeX2t(script: string) {
    const bin = path.join(root, 'converter', 'x2t');
    await writeFile(bin, `#!/bin/sh\n${script}\n`);
    await chmod(bin, 0o755);
  }
  const codeOf = (err: unknown) => {
    expect(err).toBeInstanceOf(X2tError);
    return (err as X2tError).code;
  };

  it('reports output overflowing its buffer as its own failure, not a timeout', async () => {
    await fakeX2t('head -c 70000000 /dev/zero');
    expect(codeOf(await convert(root, input, out(), FORMAT.bin, root).catch((e) => e))).toBe('ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
  });

  it("stops one document's converter when its abort signal fires, and reports it as stopped", async () => {
    const started = path.join(root, 'started');
    await fakeX2t(`touch '${started}'; exec sleep 30`);
    const stop = new AbortController();
    const pending = convert(root, input, out(), FORMAT.bin, root, stop.signal).catch((e) => e);
    await vi.waitFor(() => expect(existsSync(started)).toBe(true)); // really running before it is stopped
    stop.abort();
    expect(codeOf(await pending)).toBe('stopped');
  });

  // The PDF font list runs through the same spawn-and-classify helper as a translation, so quit stops it too.
  it.each([
    ['a translation', () => convert(root, input, out(), FORMAT.bin, root)],
    ['the PDF font list', () => pdfFontData(root, root)],
  ])('stops %s at quit and reports it as stopped', async (_what, start) => {
    await fakeX2t('echo started; exec sleep 30');
    const pending = start().catch((e) => e);
    await vi.waitFor(() => expect(killRunningConverters()).toBeGreaterThan(0));
    expect(codeOf(await pending)).toBe('stopped');
  });

  // A presentation that took one of PowerPoint's themes points at the theme's pictures as "theme<N>/media/…"; the theme folder is a
  // hardlinked copy INSIDE the job, never the add-on in place, so a crafted theme-relative "../" name cannot escape it.
  it('hands x2t a theme folder contained inside the job, and delivers the output x2t was told to write', async () => {
    const task = path.join(root, 'task.xml');
    const pptx = path.join(root, 'out.pptx');
    // Parse m_sFileTo out of the task file and write there, as the real x2t would.
    await fakeX2t(`cp "$1" '${task}'; to=$(sed -n 's:.*<m_sFileTo>\\(.*\\)</m_sFileTo>.*:\\1:p' "$1"); printf x > "$to"`);
    await convert(root, input, pptx, FORMAT.pptx, root);
    const theme = (await readFile(task, 'utf8')).match(/<m_sThemeDir>(.*)<\/m_sThemeDir>/)?.[1] ?? '';
    expect(theme.startsWith(path.join(root, 'job-'))).toBe(true);
    expect(theme.endsWith(`${path.sep}w${path.sep}themes`)).toBe(true);
    expect(theme).not.toBe(path.join(root, 'editors', 'sdkjs', 'slide', 'themes'));
    expect((await stat(pptx)).size).toBeGreaterThan(0);
  });
});
