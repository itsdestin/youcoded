// PDF text extraction for the native Read tool. Runs in the main process: extractions are serialized,
// pages cleaned up and the document destroyed, or parallel parses of one file OOM the app.
import * as fs from 'fs';
import * as path from 'path';
import type { ToolResultPayload } from './tools/types';

// The LEGACY build runs in Node without a DOM; it is ESM, so it is imported lazily.
type PdfJs = typeof import('pdfjs-dist');
let pdfjsLoad: Promise<PdfJs> | undefined;
function loadPdfJs(): Promise<PdfJs> {
  pdfjsLoad ??= import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as Promise<PdfJs>;
  return pdfjsLoad;
}

/** pdf.js font and CMap dirs, resolved at call time (asarUnpacked in a packaged app). The trailing
 * slash must be a forward slash on every platform: pdf.js rejects a `\` and every PDF read on
 * Windows throws. */
export function pdfjsAssetDirs(): { standardFontDataUrl?: string; cMapUrl?: string } {
  try {
    const root = path.dirname(require.resolve('pdfjs-dist/package.json'));
    // The trailing slash matters (see above).
    return {
      standardFontDataUrl: path.join(root, 'standard_fonts') + '/',
      cMapUrl: path.join(root, 'cmaps') + '/',
    };
  } catch {
    return {};
  }
}

export const DEFAULT_PDF_PAGES = 10;
export const MAX_PDF_PAGES_PER_CALL = 20;
// Fewer non-whitespace characters than this AND no letters = no text layer (a short real title page
// has letters).
const MIN_TEXT_CHARS = 20;

function hasNoTextLayer(text: string): boolean {
  const compact = text.replace(/\s/g, '');
  if (compact.length === 0) return true;
  return compact.length < MIN_TEXT_CHARS && !/\p{L}/u.test(compact);
}

// Never two extractions at once.
let chain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  // Rejections are swallowed by the chain so one bad PDF does not wedge later reads.
  const p = chain.then(fn, fn);
  chain = p.catch(() => undefined);
  return p;
}

// `pages` argument
export type PageRange = { from: number; to: number };

// Returns a range or an error sentence; past-the-end is checked after open.
export function parsePagesArg(pages: string): PageRange | { error: string } {
  const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(pages);
  if (!m) return { error: `pages must be a page number or a range like "3" or "1-5" (got "${pages}").` };
  const from = Number(m[1]);
  const to = m[2] === undefined ? from : Number(m[2]);
  if (from < 1) return { error: `pages="${pages}": pages are numbered from 1.` };
  if (to < from) return { error: `pages="${pages}": the range end is before its start.` };
  if (to - from + 1 > MAX_PDF_PAGES_PER_CALL) {
    return { error: `pages="${pages}" spans ${to - from + 1} pages; max ${MAX_PDF_PAGES_PER_CALL} per call.` };
  }
  return { from, to };
}

// e.g. "3–5 and 9".
function describePageRuns(pages: number[]): string {
  const runs: string[] = [];
  let i = 0;
  while (i < pages.length) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j] + 1) j++;
    runs.push(j === i ? String(pages[i]) : `${pages[i]}–${pages[j]}`);
    i = j + 1;
  }
  if (runs.length <= 1) return runs[0] ?? '';
  return `${runs.slice(0, -1).join(', ')} and ${runs[runs.length - 1]}`;
}

// Extraction
interface Extracted {
  totalPages: number;
  range: PageRange;
  pages: Array<{ page: number; text: string }>;
}

async function extract(absPath: string, requested: PageRange | undefined, maxChars: number): Promise<Extracted> {
  const pdfjs = await loadPdfJs();
  // pdf.js detaches the buffer it is given, so hand it its own copy.
  const data = new Uint8Array(await fs.promises.readFile(absPath));
  const task = pdfjs.getDocument({
    data,
    // Text layer only: no OS font probing.
    useSystemFonts: false,
    verbosity: 0,
    cMapPacked: true,
    ...pdfjsAssetDirs(),
  });
  try {
    const doc = await task.promise;
    const totalPages = doc.numPages;
    const range: PageRange = requested
      ? { from: requested.from, to: Math.min(requested.to, totalPages) }
      : { from: 1, to: Math.min(DEFAULT_PDF_PAGES, totalPages) };
    if (range.from > totalPages) {
      throw new Error(`pages="${requested!.from}${requested!.to !== requested!.from ? `-${requested!.to}` : ''}" starts past the end of the document (${totalPages} page${totalPages === 1 ? '' : 's'}).`);
    }
    const pages: Extracted['pages'] = [];
    // Room for the page headings and the scanned-pages note.
    let room = maxChars - 1_000;
    for (let n = range.from; n <= range.to; n++) {
      const page = await doc.getPage(n);
      try {
        const content = await page.getTextContent();
        // pdf.js inserts " " items and `hasEOL` itself; adding our own spaces would split words.
        let text = '';
        for (const item of content.items) {
          if (!('str' in item)) continue;
          text += item.str;
          if (item.hasEOL) text += '\n';
        }
        const clean = text.replace(/\n{3,}/g, '\n\n').trim();
        room -= clean.length + 20;
        // Stop at a page boundary rather than let the size cap cut the middle out. Always at least one page.
        if (room < 0 && pages.length > 0) {
          range.to = n - 1;
          break;
        }
        pages.push({ page: n, text: clean });
      } finally {
        page.cleanup();
      }
    }
    return { totalPages, range, pages };
  } finally {
    // Free worker-side state even when a page threw.
    await task.destroy().catch(() => undefined);
  }
}

// Tool-facing entry point.
export interface ReadPdfOptions {
  displayPath: string;
  pages?: string;
  // A text-only model must not be told to render pages to PNG.
  supportsVision: boolean;
  /** Stop adding pages past this many characters. */
  maxChars?: number;
}

// Never throws for a bad PDF: every failure is an `isError` result with the real reason.
export async function readPdfAsToolResult(absPath: string, opts: ReadPdfOptions): Promise<ToolResultPayload> {
  let requested: PageRange | undefined;
  if (opts.pages !== undefined) {
    const parsed = parsePagesArg(opts.pages);
    if ('error' in parsed) return { text: `Read failed: ${parsed.error}`, isError: true };
    requested = parsed;
  }

  let ex: Extracted;
  try {
    ex = await serialized(() => extract(absPath, requested, opts.maxChars ?? Infinity));
  } catch (err: any) {
    // pdf.js's own message is specific ("Invalid PDF structure.").
    const msg = err?.message ?? String(err);
    const detail = err?.name === 'PasswordException'
      ? `${opts.displayPath} is password-protected (${msg})`
      : `${opts.displayPath}: ${msg}`;
    return { text: `Read failed: ${detail}`, isError: true };
  }

  const empty = ex.pages.filter((p) => hasNoTextLayer(p.text)).map((p) => p.page);
  const coversWholeDoc = ex.range.from === 1 && ex.range.to === ex.totalPages;
  const pageWord = (n: number) => `${n} page${n === 1 ? '' : 's'}`;

  if (empty.length === ex.pages.length) {
    // An empty success would read as "the document is blank".
    const where = coversWholeDoc
      ? `has no text layer (${pageWord(ex.totalPages)}; likely scanned images)`
      : `has no text layer in pages ${ex.range.from}–${ex.range.to} (of ${pageWord(ex.totalPages)}; likely scanned images)`;
    return { text: `Read failed: ${opts.displayPath} ${where}.${visionAdvice(opts, empty)}`, isError: true };
  }

  const body = ex.pages
    .filter((p) => !empty.includes(p.page))
    .map((p) => `--- page ${p.page} ---\n${p.text}`)
    .join('\n\n');

  // First, so the char cap cannot drop it.
  let note = '';
  if (empty.length > 0) {
    const list = describePageRuns(empty);
    note = `${empty.length === 1 ? `Page ${list} contains` : `Pages ${list} contain`} no text layer (likely scanned images); their content is not included.${visionAdvice(opts, empty)}\n\n`;
  }

  const more = ex.range.to < ex.totalPages;
  const nextFrom = ex.range.to + 1;
  // Suggest the default window, not the 20-page ceiling.
  const nextTo = Math.min(nextFrom + DEFAULT_PDF_PAGES - 1, ex.totalPages);
  return {
    text: note + body,
    bounds: more
      ? {
        shown: ex.pages.length,
        total: ex.totalPages,
        unit: 'pages',
        moreHint: `pass pages="${nextFrom}-${nextTo}" for the next range`,
      }
      : undefined,
  };
}

function visionAdvice(opts: ReadPdfOptions, emptyPages: number[]): string {
  if (!opts.supportsVision || emptyPages.length === 0) return '';
  const first = emptyPages[0];
  const last = emptyPages[emptyPages.length - 1];
  const file = path.basename(opts.displayPath);
  return ` To see them, convert those pages to images (e.g. Bash: \`pdftoppm -png -f ${first} -l ${last} ${file} out\`) and Read the PNGs.`;
}
