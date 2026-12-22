// Word, Excel and PowerPoint to plain text for the Read tool. Bytes in, lines out. Runs in a worker
// (office-text-worker.ts): parsing a big or hostile file must never hold the main process, so the app
// only ever loads this file there.
import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import mammoth from 'mammoth';
import { DOMParser } from 'linkedom';
import { sliceHead } from './tools/truncate';

export type OfficeKind = 'docx' | 'xlsx' | 'pptx';

export interface OfficeText {
  lines: string[];
  /** True when extraction stopped at `maxChars`: the file has more text than this. */
  cut: boolean;
}

/** The message finishes the sentence "<file path> …". */
class OfficeReadError extends Error {}

export interface OfficeLimits {
  /** Ceiling on the real unpacked size of the parts a parser reads as markup (zip-bomb guard). */
  maxUnpackedBytes: number;
  /** Ceiling on the unpacked size of everything in the package, pictures and media included. */
  maxTotalBytes: number;
  maxEntries: number;
  /** Ceiling on the extracted text. */
  maxChars: number;
}

// Not benchmarked. A spreadsheet of about a million cells unpacks to roughly 40-60 MB.
export const OFFICE_LIMITS: OfficeLimits = { maxUnpackedBytes: 100 * 1024 * 1024, maxTotalBytes: 250 * 1024 * 1024, maxEntries: 20_000, maxChars: 6_000_000 };

// Read cuts a line at 2000 characters, and a long Word paragraph passes that: wrap before it can.
const MAX_LINE = 1800;

const NOUN: Record<OfficeKind, string> = { docx: 'a Word document', xlsx: 'an Excel workbook', pptx: 'a PowerPoint presentation' };
const FOLDER: Record<OfficeKind, string> = { docx: 'word/', xlsx: 'xl/', pptx: 'ppt/' };
const TOO_LARGE = 'is too large to read: it unpacks to more than the app can safely open. Ask the user for a smaller copy, or for just the part that matters.';
const PASSWORD = 'is password-protected, so its text cannot be read. Ask the user to save a copy without the password.';

class Lines implements OfficeText {
  lines: string[] = [];
  cut = false;
  private chars = 0;
  constructor(private readonly max: number) {}

  /** False once full, so a parser can stop early. */
  push(text: string): boolean {
    for (const part of text.split(/\r\n?|\n/)) {
      let rest = part;
      do {
        let piece = rest;
        if (rest.length > MAX_LINE) {
          const space = rest.lastIndexOf(' ', MAX_LINE);
          piece = space > MAX_LINE / 2 ? rest.slice(0, space) : sliceHead(rest, MAX_LINE);
        }
        rest = rest.slice(piece.length).replace(/^ /, '');
        if (this.chars + piece.length > this.max) { this.cut = true; return false; }
        this.chars += piece.length + 1;
        this.lines.push(piece);
      } while (rest.length > 0);
    }
    return true;
  }

  /** A blank separator, never two in a row and never first. */
  gap(): void {
    if (this.lines.length && this.lines[this.lines.length - 1] !== '') this.push('');
  }
}

// ── The package ──

// Declared sizes can lie, so the real bytes are counted as they inflate, before any parser sees them.
function inflatedBytes(file: JSZip.JSZipObject, budget: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const stream = file.nodeStream('nodebuffer') as NodeJS.ReadableStream & { destroy?: () => void };
    stream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > budget) {
        stream.destroy?.();
        reject(new OfficeReadError(TOO_LARGE));
      }
    });
    stream.on('end', () => resolve(total));
    stream.on('error', (e: Error) => reject(new OfficeReadError(`is damaged: part of it could not be unpacked (${e.message}).`)));
  });
}

/** An OLE container: what a password turns a modern Office file into, and also the old .doc/.xls/.ppt. */
function oleMessage(bytes: Buffer, kind: OfficeKind): string {
  if (bytes.indexOf(Buffer.from('EncryptedPackage', 'utf16le')) >= 0) return PASSWORD;
  return `is not a .${kind} file inside: it is in an older Office format. Ask the user to save it as .${kind}.`;
}

async function openPackage(bytes: Buffer, kind: OfficeKind, limits: OfficeLimits): Promise<JSZip> {
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0xd0cf11e0) throw new OfficeReadError(oleMessage(bytes, kind));
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new OfficeReadError(`is not ${NOUN[kind]} inside: it is damaged, or another kind of file with a .${kind} name.`);
  }
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    throw new OfficeReadError(/encrypted/i.test(msg) ? PASSWORD : `is damaged and could not be opened (${msg}).`);
  }
  const entries = Object.values(zip.files).filter((f) => !f.dir);
  if (entries.length > limits.maxEntries) throw new OfficeReadError(TOO_LARGE);
  if (!entries.some((f) => f.name.startsWith(FOLDER[kind]))) {
    throw new OfficeReadError(`is not ${NOUN[kind]} inside: it has none of the parts one needs.`);
  }
  // Every entry is counted: the Word and PowerPoint readers follow relationships, so a bomb can sit under
  // any name. Markup has the tighter ceiling (exceljs unpacks every entry, so for a workbook it all is).
  let markup = 0;
  let total = 0;
  for (const file of entries) {
    const isMarkup = kind === 'xlsx' || /\.(xml|rels|vml)$/i.test(file.name);
    const room = limits.maxTotalBytes - total;
    const size = await inflatedBytes(file, isMarkup ? Math.min(room, limits.maxUnpackedBytes - markup) : room);
    total += size;
    if (isMarkup) markup += size;
  }
  return zip;
}

// ── Word ──

const tagOf = (el: Element): string => el.tagName.toLowerCase().replace(/^.*:/, '');
const BLOCKS = new Set(['p', 'ul', 'ol', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

function htmlInline(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? '';
  if (node.nodeType !== 1) return '';
  const el = node as Element;
  const tag = tagOf(el);
  if (tag === 'br') return '\n';
  if (tag === 'img') return el.getAttribute('alt') ? `[picture: ${el.getAttribute('alt')}]` : '[picture]';
  const inner = Array.from(el.childNodes).map(htmlInline).join('');
  if (tag !== 'a') return inner;
  const href = el.getAttribute('href') ?? '';
  // A footnote's "back to the text" arrow says nothing.
  if (/^#(footnote|endnote)-ref/.test(href)) return '';
  return /^(https?:|mailto:)/.test(href) && href !== inner ? `${inner} (${href})` : inner;
}

function cellText(cell: Element): string {
  const parts = Array.from(cell.children).map(htmlInline);
  return (parts.length ? parts.join(' / ') : htmlInline(cell)).replace(/\s*\n\s*/g, ' / ').trim();
}

function htmlBlock(el: Element, out: Lines, depth: number): void {
  if (out.cut) return;
  const tag = tagOf(el);
  const heading = /^h([1-6])$/.exec(tag);
  if (heading) {
    out.gap();
    out.push(`${'#'.repeat(Number(heading[1]))} ${htmlInline(el).trim()}`);
  } else if (tag === 'p') {
    const text = htmlInline(el).trim();
    if (text) out.push(text);
  } else if (tag === 'ul' || tag === 'ol') {
    let n = 0;
    for (const li of Array.from(el.children)) {
      n++;
      const own: string[] = [];
      const nested: Element[] = [];
      for (const child of Array.from(li.childNodes)) {
        const t = child.nodeType === 1 ? tagOf(child as Element) : '';
        if (t === 'ul' || t === 'ol') nested.push(child as Element);
        else own.push(htmlInline(child));
      }
      const text = own.join('').trim();
      if (text) out.push(`${'  '.repeat(depth)}${tag === 'ol' ? `${n}.` : '-'} ${text}`);
      for (const list of nested) htmlBlock(list, out, depth + 1);
    }
  } else if (tag === 'table') {
    out.gap();
    for (const row of Array.from(el.querySelectorAll('tr'))) {
      if (!out.push(`| ${Array.from(row.children).map(cellText).join(' | ')} |`)) return;
    }
    out.gap();
  } else if (Array.from(el.children).some((c) => BLOCKS.has(tagOf(c)))) {
    for (const child of Array.from(el.children)) htmlBlock(child, out, depth);
  } else {
    const text = htmlInline(el).trim();
    if (text) out.push(text);
  }
}

/** Just the words, paragraph by paragraph, for a document the converter trips over (a link that points
 *  nowhere is enough). Null when there are none to give. */
async function docxPlainText(zip: JSZip): Promise<string[] | null> {
  const root = await xmlPart(zip, 'word/document.xml');
  const paragraphs = descendants(root, 'p').map((p) => descendants(p, 't').map((t) => t.textContent ?? '').join('').trim()).filter(Boolean);
  return paragraphs.length ? paragraphs : null;
}

async function docxText(zip: JSZip, bytes: Buffer, out: Lines): Promise<void> {
  let result: { value: string };
  try {
    result = await mammoth.convertToHtml({ buffer: bytes }, {
      styleMap: ["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => h2:fresh"],
      // Pictures are out of scope: never read their bytes into the result.
      convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
    });
  } catch (e) {
    const plain = await docxPlainText(zip);
    if (!plain) throw e;
    out.push('(Headings, lists and tables could not be read from this file. This is its plain text.)');
    for (const line of plain) out.push(line);
    return;
  }
  const doc = new DOMParser().parseFromString(`<!DOCTYPE html><html><body>${result.value}</body></html>`, 'text/html') as unknown as Document;
  for (const el of Array.from(doc.body.children)) htmlBlock(el, out, 0);
  if (!out.lines.length) out.push('(This document has no text.)');
}

// ── Excel ──

const num = (n: number): string => String(Number(n.toPrecision(15)));

function dateText(d: Date): string {
  if (Number.isNaN(d.getTime())) return '(invalid date)';
  const [day, time] = d.toISOString().slice(0, 19).split('T');
  // Excel stores a time of day alone as a fraction of its day zero.
  if (d.getUTCFullYear() < 1900) return time;
  return time === '00:00:00' ? day : `${day} ${time}`;
}

function valueText(v: unknown, numFmt: string | undefined): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return dateText(v);
  // Show a percentage as the person sees it: 0.25 in a % cell is 25%.
  if (typeof v === 'number') return numFmt?.includes('%') ? `${num(v * 100)}%` : num(v);
  if (typeof v !== 'object') return String(v);
  const o = v as { richText?: Array<{ text: string }>; text?: unknown; hyperlink?: string; error?: string };
  if (o.richText) return o.richText.map((r) => r.text).join('');
  if (o.error) return o.error;
  if (o.hyperlink !== undefined) {
    const shown = valueText(o.text, numFmt);
    return shown && shown !== o.hyperlink ? `${shown} (${o.hyperlink})` : o.hyperlink;
  }
  return '';
}

function cellEntry(cell: ExcelJS.Cell): string {
  let text: string;
  if (cell.type === ExcelJS.ValueType.Formula) {
    const saved = valueText(cell.result, cell.numFmt);
    text = `${saved === '' ? '(no saved value)' : saved} [=${cell.formula}]`;
  } else {
    text = valueText(cell.value, cell.numFmt);
  }
  return text === '' ? '' : `${cell.address}: ${text.replace(/\s*[\r\n]+\s*/g, ' / ')}`;
}

async function xlsxText(bytes: Buffer, out: Lines, maxChars: number): Promise<void> {
  const workbook = new ExcelJS.Workbook();
  // exceljs expands every named range cell by cell (one name over A1:Z1048576 took 15 s and 3 GB). Nothing
  // here reads names, so they are never built.
  Object.defineProperty(workbook.definedNames, 'model', { get: () => [], set: () => {} });
  // These three lists are expanded cell by cell by exceljs: one rule over a whole column is a million
  // objects. None of them holds text.
  await workbook.xlsx.load(bytes as any, { ignoreNodes: ['dataValidations', 'mergeCells', 'conditionalFormatting'] } as any);
  const sheets: Array<{ title: string; rows: number; lines: string[] }> = [];
  let room = maxChars;
  for (const sheet of workbook.worksheets) {
    const title = `"${sheet.name}"${sheet.state && sheet.state !== 'visible' ? ' (hidden)' : ''}`;
    const lines: string[] = [];
    let rows = 0;
    sheet.eachRow((row) => {
      const cells: string[] = [];
      row.eachCell((cell) => {
        const entry = cellEntry(cell);
        if (entry) cells.push(entry);
      });
      if (!cells.length) return;
      // Every row is counted, so the list says how big the sheet really is.
      rows++;
      const line = cells.join(' | ');
      room -= line.length + 1;
      if (room >= 0) lines.push(line);
    });
    sheets.push({ title, rows, lines });
  }
  // A contents list first, so a later sheet can be reached with offset without reading what is before it.
  const bodies = sheets.map((s) => {
    const body = new Lines(Infinity);
    body.push(`## Sheet ${s.title}`);
    if (!s.rows) body.push('(empty)');
    for (const line of s.lines) body.push(line);
    return body.lines;
  });
  out.push(`Excel workbook with ${sheets.length} sheet${sheets.length === 1 ? '' : 's'}. Each cell is "reference: value"; a formula shows its last saved value, then [=formula].`);
  let start = 1 + sheets.length + 1;
  sheets.forEach((s, i) => {
    const left = s.rows - s.lines.length;
    if (left) out.cut = true;
    const missing = left ? ` (only the first ${s.lines.length} are below: the workbook is too big to include whole. Use a script through Bash for the rest)` : '';
    out.push(`- Sheet ${s.title}: ${s.rows} row${s.rows === 1 ? '' : 's'} with content${missing}, from line ${start + 1}`);
    start += bodies[i].length + 1;
  });
  for (const body of bodies) {
    out.gap();
    for (const line of body) out.push(line);
  }
}

// ── PowerPoint ──

const kids = (el: Element | undefined, tag?: string): Element[] =>
  el ? Array.from(el.children).filter((c) => !tag || tagOf(c) === tag) : [];
function descendants(el: Element | undefined, tag: string): Element[] {
  const found: Element[] = [];
  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      if (tagOf(child) === tag) found.push(child);
      else walk(child);
    }
  };
  if (el) walk(el);
  return found;
}

async function xmlPart(zip: JSZip, name: string): Promise<Element | undefined> {
  const xml = await zip.file(name)?.async('string');
  if (xml === undefined) return undefined;
  return (new DOMParser().parseFromString(xml, 'text/xml') as unknown as Document).documentElement;
}

/** `ppt/slides/slide1.xml` + its rels → relationship id to the target's path in the zip. */
async function relsOf(zip: JSZip, part: string): Promise<Map<string, { type: string; path: string }>> {
  const at = part.lastIndexOf('/');
  const dir = part.slice(0, at);
  const root = await xmlPart(zip, `${dir}/_rels/${part.slice(at + 1)}.rels`);
  const out = new Map<string, { type: string; path: string }>();
  for (const rel of kids(root, 'relationship')) {
    const target = rel.getAttribute('Target') ?? '';
    const segments = target.startsWith('/') ? [] : dir.split('/');
    for (const s of target.split('/')) {
      if (s === '..') segments.pop();
      else if (s && s !== '.') segments.push(s);
    }
    out.set(rel.getAttribute('Id') ?? '', { type: rel.getAttribute('Type') ?? '', path: segments.join('/') });
  }
  return out;
}

function paragraphText(p: Element): string {
  let text = '';
  for (const child of kids(p)) {
    const tag = tagOf(child);
    if (tag === 'br') text += '\n';
    else if (tag === 'r' || tag === 'fld') text += kids(child, 't').map((t) => t.textContent ?? '').join('');
  }
  return text.trim();
}

const placeholderType = (shape: Element): string | null => {
  const ph = descendants(kids(shape)[0], 'ph')[0];
  return ph ? ph.getAttribute('type') ?? 'body' : null;
};

interface Slide { title: string; body: string[] }

function readShapes(tree: Element | undefined, slide: Slide): void {
  for (const shape of kids(tree)) {
    const tag = tagOf(shape);
    if (tag === 'grpsp') readShapes(shape, slide);
    // The same drawing written twice for old and new readers: take the first.
    else if (tag === 'alternatecontent') readShapes(kids(shape)[0], slide);
    else if (tag === 'sp') {
      const type = placeholderType(shape);
      const paragraphs = kids(kids(shape, 'txbody')[0], 'p');
      if ((type === 'title' || type === 'ctrTitle') && !slide.title) {
        slide.title = paragraphs.map(paragraphText).filter(Boolean).join(' ').replace(/\n/g, ' ');
        continue;
      }
      if (type === 'sldNum' || type === 'dt' || type === 'ftr') continue;
      for (const p of paragraphs) {
        const text = paragraphText(p);
        const level = Number(kids(p, 'ppr')[0]?.getAttribute('lvl') ?? 0);
        if (text) slide.body.push(`${'  '.repeat(level)}${text}`);
      }
    } else if (tag === 'graphicframe') {
      const table = descendants(shape, 'tbl')[0];
      if (!table) {
        slide.body.push('[chart or diagram: its contents are not included]');
        continue;
      }
      for (const row of kids(table, 'tr')) {
        const cells = kids(row, 'tc').map((c) => descendants(c, 'p').map(paragraphText).filter(Boolean).join(' / ').replace(/\n/g, ' '));
        slide.body.push(`| ${cells.join(' | ')} |`);
      }
    } else if (tag === 'pic') {
      const alt = descendants(shape, 'cnvpr')[0]?.getAttribute('descr');
      slide.body.push(alt ? `[picture: ${alt.replace(/\s+/g, ' ')}]` : '[picture]');
    }
  }
}

async function pptxText(zip: JSZip, out: Lines): Promise<void> {
  const presentation = await xmlPart(zip, 'ppt/presentation.xml');
  if (!presentation) throw new OfficeReadError('is damaged: it has no list of slides.');
  const rels = await relsOf(zip, 'ppt/presentation.xml');
  const slides = kids(kids(presentation, 'sldidlst')[0], 'sldid')
    .map((s) => rels.get(s.getAttribute('r:id') ?? '')?.path)
    .filter((p): p is string => !!p);
  out.push(`PowerPoint presentation with ${slides.length} slide${slides.length === 1 ? '' : 's'}.`);
  for (let i = 0; i < slides.length && !out.cut; i++) {
    const root = await xmlPart(zip, slides[i]);
    if (!root) throw new OfficeReadError(`is damaged: slide ${i + 1} is missing.`);
    const slide: Slide = { title: '', body: [] };
    readShapes(kids(kids(root, 'csld')[0], 'sptree')[0], slide);
    out.gap();
    const hidden = root.getAttribute('show') === '0' ? ' (hidden)' : '';
    out.push(`## Slide ${i + 1}${hidden}${slide.title ? `: ${slide.title}` : ''}`);
    for (const line of slide.body) out.push(line);
    const notesPath = [...(await relsOf(zip, slides[i])).values()].find((r) => r.type.endsWith('/notesSlide'))?.path;
    if (!notesPath) continue;
    const tree = kids(kids(await xmlPart(zip, notesPath), 'csld')[0], 'sptree')[0];
    // Not only the notes placeholder: some exporters put the notes in a plain text box.
    const notes = kids(tree, 'sp')
      .filter((s) => !['sldNum', 'sldImg', 'dt', 'ftr', 'hdr'].includes(placeholderType(s) ?? ''))
      .flatMap((s) => kids(kids(s, 'txbody')[0], 'p').map(paragraphText))
      .filter(Boolean);
    if (!notes.length) continue;
    out.push('Speaker notes:');
    for (const note of notes) out.push(`  ${note}`);
  }
}

/** Throws OfficeReadError with a message fit to show; anything else is a parser failure. */
export async function extractOffice(bytes: Buffer, kind: OfficeKind, limits: OfficeLimits = OFFICE_LIMITS): Promise<OfficeText> {
  const zip = await openPackage(bytes, kind, limits);
  // A workbook holds its rows to the ceiling itself, so its headings and contents list are never cut.
  const out = new Lines(kind === 'xlsx' ? Infinity : limits.maxChars);
  try {
    if (kind === 'docx') await docxText(zip, bytes, out);
    else if (kind === 'xlsx') await xlsxText(bytes, out, limits.maxChars);
    else await pptxText(zip, out);
  } catch (e: any) {
    if (e instanceof OfficeReadError) throw e;
    throw new OfficeReadError(`could not be read as ${NOUN[kind]}; it may be damaged (${String(e?.message ?? e)}).`);
  }
  // Said first, so it is seen before anything is concluded from a partial file. A workbook says it per sheet.
  if (out.cut && kind !== 'xlsx') {
    out.lines.unshift('(This file is too big to include whole: only the first part of its text is below. Use a script through Bash for the rest.)');
  }
  return { lines: out.lines, cut: out.cut };
}
