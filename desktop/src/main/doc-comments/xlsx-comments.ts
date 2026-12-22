// Threaded comments inside an Excel file. A thread is `threadedComment{N}.xml` plus a legacy
// placeholder `<comment>` (author `tc={root GUID}`) and a VML shape, which Excel requires. Genuine
// Notes are never shown or touched. Byte layout follows real Excel; see shared-fixtures/doc-comments.
// Never use exceljs here: `cell.note` cannot tell a Note from a threaded placeholder.
import { randomUUID } from 'crypto';
import JSZip from 'jszip';
import { elementsByTag, nextRelId, parseXml, writePart } from './ooxml';
import { displayNameFor, personAuthor, replyOrdinalFromId } from './comment-names';
import type { CellSelector, CommentAuthor, CommentReply, CommentSelector, PersistedComment } from '../../shared/doc-comments-types';
import { checkNamedEntriesWithinCeiling, decompressBounded } from './zip-size-guard';
import { writeFileMutation, type PipelineError } from './write-pipeline';
// A dependency-free file, so live-comments.ts can use it without loading this module at startup.
import { buildXlsxThreadId, isValidCellAddress, parseXlsxThreadId } from './xlsx-thread-id';
import { stripIllegalXmlChars } from './xml-text-safety';

// `archive-too-large` is about one named part, `too-many-comments` about the number of records.
type XlsxReadError = 'invalid-xlsx' | 'archive-too-large' | 'too-many-comments';
export type XlsxReadResult = { ok: true; comments: PersistedComment[] } | { ok: false; error: XlsxReadError };

const MAX_COMMENT_RECORDS = 20000;

// Every parsed part is size-bounded; this bounds the sum over sheets in the full-workbook id scan.
const MAX_FALLBACK_SCAN_BYTES = 50 * 1024 * 1024;

const SML_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const XR_NS = 'http://schemas.microsoft.com/office/spreadsheetml/2014/revision';
const THREADED_COMMENTS_NS = 'http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments';
const OFFICE_DOCUMENT_R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const COMMENTS_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml';
// No `+xml` suffix, unlike the content types around it.
const VML_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.vmlDrawing';
const THREADED_COMMENT_CONTENT_TYPE = 'application/vnd.ms-excel.threadedcomments+xml';
const PERSON_CONTENT_TYPE = 'application/vnd.ms-excel.person+xml';

const COMMENTS_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments';
const VML_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing';
const THREADED_COMMENT_REL_TYPE = 'http://schemas.microsoft.com/office/2017/10/relationships/threadedComment';
const PERSON_REL_TYPE = 'http://schemas.microsoft.com/office/2017/10/relationships/person';

// Excel's own placeholder wording, byte for byte.
const PLACEHOLDER_HEADER =
  '[Threaded comment]\n\n' +
  'Your version of Excel allows you to read this threaded comment; however, any edits to it will get removed if the file is opened in a newer version of Excel. Learn more: https://go.microsoft.com/fwlink/?linkid=870924\n\n' +
  'Comment:\n    ';

/** The whole placeholder is rebuilt from the thread (root, then replies by date), never patched. Lines
 *  inside a multi-line reply are not re-indented. */
function buildPlaceholderBody(commentText: string, replyTexts: readonly string[]): string {
  let body = PLACEHOLDER_HEADER + commentText;
  for (const reply of replyTexts) body += `\nReply:\n    ${reply}`;
  return body;
}

/** The only link from a legacy placeholder to its thread. Any other author is a genuine Note. */
const TC_AUTHOR_RE = /^tc=\{[0-9A-Fa-f-]{36}\}$/;

function isTcAuthorText(text: string): boolean {
  return TC_AUTHOR_RE.test(text);
}

/** Excel writes GUIDs uppercase and Google Sheets lowercase: compare through this. */
function normalizeGuid(raw: string): string {
  return raw.replace(/[{}]/g, '').toLowerCase();
}

function mintGuid(): string {
  return `{${randomUUID().toUpperCase()}}`;
}

/** Excel's format: local time, two fraction digits, no zone and no `Z`. */
function formatThreadedDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const y = d.getFullYear();
  const mo = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const h = pad(d.getHours());
  const mi = pad(d.getMinutes());
  const s = pad(d.getSeconds());
  const cs = pad(Math.floor(d.getMilliseconds() / 10));
  return `${y}-${mo}-${day}T${h}:${mi}:${s}.${cs}`;
}

/** `Date.parse` reads an offset-less value as local time. */
function parseThreadedDate(dT: string): number {
  const t = Date.parse(dT);
  return Number.isNaN(t) ? Date.now() : t;
}

/** linkedom's `getAttribute` does not decode entities in XML (`textContent` does). Setting an attribute
 *  encodes correctly, so only reads need this. */
function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (whole, ent: string) => {
    switch (ent) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const code = ent[1] === 'x' || ent[1] === 'X' ? Number.parseInt(ent.slice(2), 16) : Number.parseInt(ent.slice(1), 10);
        return Number.isNaN(code) ? whole : String.fromCodePoint(code);
      }
    }
  });
}

/** `B5` -> col 2, row 5, both 1-based. The address must already be validated. */
function colLettersToNumber(letters: string): number {
  let col = 0;
  for (let i = 0; i < letters.length; i++) col = col * 26 + (letters.charCodeAt(i) - 64);
  return col;
}

function parseCellRef(addr: string): { col: number; row: number } {
  const m = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(addr)!;
  return { col: colLettersToNumber(m[1]), row: Number.parseInt(m[2], 10) };
}

// ---- Relationship target paths ----

function dirnameOfPart(p: string): string {
  const i = p.lastIndexOf('/');
  return i === -1 ? '' : p.slice(0, i);
}

function basenameOfPart(p: string): string {
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(i + 1);
}

/** Resolves a relationship `Target` against the referring part's folder. */
export function resolveRelTarget(baseDir: string, target: string): string {
  // WHY: a leading '/' means package-root-relative in OOXML (openpyxl/SheetJS write
  // these). Without this the base dir was prepended, giving 'xl/xl/worksheets/...'
  // and the workbook's comments silently vanished.
  const base = target.startsWith('/') ? [] : baseDir.split('/');
  const segments = [...base, ...target.split('/')].filter((s) => s.length > 0);
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

/** The inverse of `resolveRelTarget`: expresses `toPath` as a path relative
 *  to `fromDir`, the shape a NEW `Relationship`'s own `Target` attribute
 *  needs. */
function relativizeTarget(fromDir: string, toPath: string): string {
  const fromParts = fromDir.split('/').filter(Boolean);
  const toParts = toPath.split('/').filter(Boolean);
  let i = 0;
  while (i < fromParts.length && i < toParts.length - 1 && fromParts[i] === toParts[i]) i++;
  const ups = fromParts.length - i;
  const downs = toParts.slice(i);
  return [...Array(ups).fill('..'), ...downs].join('/');
}

function worksheetRelsPathFor(partPath: string): string {
  return `${dirnameOfPart(partPath)}/_rels/${basenameOfPart(partPath)}.rels`;
}

// ---- XML helpers ----

/** Prefixes vary by writer (Excel none, Google Sheets `x18tc:`), and linkedom has neither a
 *  namespace-aware `localName` nor a working `getElementsByTagName('*')`. */
function localNameOf(el: Element): string {
  const tag = el.tagName;
  const i = tag.lastIndexOf(':');
  return i === -1 ? tag : tag.slice(i + 1);
}

function elementsByLocalName(root: Document | Element, name: string): Element[] {
  const all = Array.from((root as unknown as { querySelectorAll(sel: string): ArrayLike<Element> }).querySelectorAll('*'));
  return all.filter((el) => localNameOf(el) === name);
}

/** linkedom serializes attributes in reverse of the order they were set; this compensates. */
function setOrderedAttributes(el: Element, attrs: ReadonlyArray<readonly [string, string]>): void {
  for (let i = attrs.length - 1; i >= 0; i--) el.setAttribute(attrs[i][0], attrs[i][1]);
}

// ---- Templates for new parts ----

// The newline after the XML declaration is deliberate: real Excel parts have it.
const EMPTY_VML_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="1"/></o:shapelayout><v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype></xml>`;
const EMPTY_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${REL_NS}"></Relationships>`;
// `xr` is declared as Mac Excel does; `<authors>` starts empty, one `tc={GUID}` per thread.
const EMPTY_COMMENTS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<comments xmlns="${SML_NS}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="xr" xmlns:xr="${XR_NS}"><authors></authors><commentList></commentList></comments>`;
// Excel's convention is the unprefixed default namespace.
const EMPTY_THREADED_COMMENTS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<ThreadedComments xmlns="${THREADED_COMMENTS_NS}" xmlns:x="${SML_NS}"></ThreadedComments>`;
const EMPTY_PERSON_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<personList xmlns="${THREADED_COMMENTS_NS}" xmlns:x="${SML_NS}"></personList>`;

/** The prefix an existing part uses, so appended elements match it. */
function detectPrefix(doc: Document): string {
  const rootTag = doc.documentElement.tagName;
  const i = rootTag.indexOf(':');
  return i === -1 ? '' : rootTag.slice(0, i);
}

function tcTag(prefix: string, local: string): string {
  return prefix ? `${prefix}:${local}` : local;
}

/** The shape of a threaded placeholder, which differs from a legacy Note's. No <x:Locked>/<x:LockText>:
 *  real Excel omits them on threaded placeholders. */
function buildThreadedVmlShape(doc: Document, idNumber: number, col: number, row: number): Element {
  const shape = doc.createElement('v:shape');
  setOrderedAttributes(shape, [
    ['id', `_x0000_s${idNumber}`],
    ['type', '#_x0000_t202'],
    ['style', 'position:absolute; margin-left:105.3pt;margin-top:10.5pt;width:97.8pt;height:59.1pt;z-index:1;visibility:hidden'],
    ['fillcolor', 'infoBackground [80]'],
    ['strokecolor', 'none [81]'],
    ['o:insetmode', 'auto'],
  ]);

  const fill = doc.createElement('v:fill');
  fill.setAttribute('color2', 'infoBackground [80]');
  shape.appendChild(fill);
  const shadow = doc.createElement('v:shadow');
  setOrderedAttributes(shadow, [
    ['color', 'none [81]'],
    ['obscured', 't'],
  ]);
  shape.appendChild(shadow);
  const vpath = doc.createElement('v:path');
  vpath.setAttribute('o:connecttype', 'none');
  shape.appendChild(vpath);

  const textbox = doc.createElement('v:textbox');
  setOrderedAttributes(textbox, [
    ['style', 'mso-direction-alt:auto'],
    ['inset', '1.3mm,1.3mm,2.5mm,2.5mm'],
  ]);
  const div = doc.createElement('div');
  div.setAttribute('style', 'text-align:left');
  textbox.appendChild(div);
  shape.appendChild(textbox);

  const clientData = doc.createElement('x:ClientData');
  clientData.setAttribute('ObjectType', 'Note');
  clientData.appendChild(doc.createElement('x:MoveWithCells'));
  clientData.appendChild(doc.createElement('x:SizeWithCells'));
  // Default box, as exceljs computes it: two rows up, two columns right.
  const l = col;
  const t = Math.max(row - 2, 0);
  const r = col + 2;
  const b = t + 4;
  const anchor = doc.createElement('x:Anchor');
  anchor.textContent = [l, 6, t, 14, r, 2, b, 16].join(', ');
  clientData.appendChild(anchor);
  const autoFill = doc.createElement('x:AutoFill');
  autoFill.textContent = 'False';
  clientData.appendChild(autoFill);
  const rowEl = doc.createElement('x:Row');
  rowEl.textContent = String(row - 1);
  clientData.appendChild(rowEl);
  const colEl = doc.createElement('x:Column');
  colEl.textContent = String(col - 1);
  clientData.appendChild(colEl);
  shape.appendChild(clientData);

  return shape;
}

function nextVmlShapeId(vmlDoc: Document): number {
  let max = 1024;
  for (const el of elementsByTag(vmlDoc, 'v:shape')) {
    const m = /^_x0000_s(\d+)$/.exec(el.getAttribute('id') ?? '');
    if (m) max = Math.max(max, Number.parseInt(m[1], 10));
  }
  return max + 1;
}

/** Needed before adding `xr:uid` to a comments part another program wrote. */
function ensureXrNamespaceDeclared(doc: Document): void {
  if (!doc.documentElement.getAttribute('xmlns:xr')) {
    doc.documentElement.setAttribute('xmlns:xr', XR_NS);
  }
}

/** Reuses the thread's existing `tc={GUID}` author: a move within one file would otherwise add one each
 *  time. */
function resolveOrAppendTcAuthor(commentsDoc: Document, guidBraced: string): number {
  let authorsEl = elementsByTag(commentsDoc, 'authors')[0];
  if (!authorsEl) {
    authorsEl = commentsDoc.createElement('authors');
    commentsDoc.documentElement.insertBefore(authorsEl, commentsDoc.documentElement.firstChild);
  }
  const authorEls = elementsByTag(authorsEl, 'author');
  const target = normalizeGuid(guidBraced);
  const existingIdx = authorEls.findIndex((el) => {
    const text = el.textContent ?? '';
    return isTcAuthorText(text) && normalizeGuid(text.slice(3)) === target;
  });
  if (existingIdx !== -1) return existingIdx;
  const newAuthor = commentsDoc.createElement('author');
  newAuthor.textContent = `tc=${guidBraced}`;
  authorsEl.appendChild(newAuthor);
  return authorEls.length;
}

function findGenuineNoteAtCell(commentsDoc: Document, cell: string): boolean {
  const authorsEl = elementsByTag(commentsDoc, 'authors')[0];
  const authorEls = authorsEl ? elementsByTag(authorsEl, 'author') : [];
  for (const commentEl of elementsByTag(commentsDoc, 'comment')) {
    if (commentEl.getAttribute('ref') !== cell) continue;
    const idx = Number.parseInt(commentEl.getAttribute('authorId') ?? '', 10);
    const authorText = authorEls[idx]?.textContent ?? '';
    if (!isTcAuthorText(authorText)) return true;
  }
  return false;
}

function findTcComment(commentsDoc: Document, guidBraced: string): Element | null {
  const authorsEl = elementsByTag(commentsDoc, 'authors')[0];
  const authorEls = authorsEl ? elementsByTag(authorsEl, 'author') : [];
  const target = `tc=${normalizeGuid(guidBraced)}`;
  for (const commentEl of elementsByTag(commentsDoc, 'comment')) {
    const idx = Number.parseInt(commentEl.getAttribute('authorId') ?? '', 10);
    const authorText = authorEls[idx]?.textContent ?? '';
    if (isTcAuthorText(authorText) && `tc=${normalizeGuid(authorText.slice(3))}` === target) return commentEl;
  }
  return null;
}

/** One `<r><t>` run holds the whole placeholder body. */
function setXlsxCommentBody(doc: Document, commentEl: Element, bodyText: string): void {
  for (const existing of elementsByTag(commentEl, 'text')) {
    existing.parentNode?.removeChild(existing as unknown as Node);
  }
  const textEl = doc.createElement('text');
  const rEl = doc.createElement('r');
  const tEl = doc.createElement('t');
  if (/^\s|\n|\s$/.test(bodyText)) tEl.setAttribute('xml:space', 'preserve');
  tEl.textContent = bodyText;
  rEl.appendChild(tEl);
  textEl.appendChild(rEl);
  commentEl.appendChild(textEl);
}

function appendPlaceholderComment(commentsDoc: Document, cellAddr: string, authorIdx: number, guidBraced: string, bodyText: string): void {
  ensureXrNamespaceDeclared(commentsDoc);
  const commentList = elementsByTag(commentsDoc, 'commentList')[0];
  const commentEl = commentsDoc.createElement('comment');
  setOrderedAttributes(commentEl, [
    ['ref', cellAddr],
    ['authorId', String(authorIdx)],
    ['xr:uid', guidBraced],
  ]);
  setXlsxCommentBody(commentsDoc, commentEl, bodyText);
  commentList.appendChild(commentEl);
}

// ---- Workbook and worksheet wiring ----

interface SheetMeta {
  name: string;
  sheetId: number;
  rId: string;
  partPath: string;
  isChartsheet: boolean;
}

/** Chartsheets have no cells: they are excluded from every operation and from "single sheet". */
function parseSheetsFromWorkbook(workbookXml: string, workbookRelsXml: string): SheetMeta[] {
  const workbookDoc = parseXml(workbookXml);
  const relsDoc = parseXml(workbookRelsXml);
  const relMap = new Map<string, { target: string; type: string }>();
  for (const el of elementsByTag(relsDoc, 'Relationship')) {
    const id = el.getAttribute('Id');
    if (id) relMap.set(id, { target: el.getAttribute('Target') ?? '', type: el.getAttribute('Type') ?? '' });
  }
  const sheets: SheetMeta[] = [];
  for (const el of elementsByTag(workbookDoc, 'sheet')) {
    const name = decodeXmlEntities(el.getAttribute('name') ?? '');
    const sheetId = Number.parseInt(el.getAttribute('sheetId') ?? '', 10);
    const rId = el.getAttribute('r:id') ?? '';
    const rel = relMap.get(rId);
    if (!rel || Number.isNaN(sheetId)) continue; // malformed wiring — this sheet is simply not addressable
    sheets.push({
      name,
      sheetId,
      rId,
      partPath: resolveRelTarget('xl', rel.target),
      isChartsheet: rel.type.endsWith('/chartsheet'),
    });
  }
  return sheets;
}

interface WorksheetContext {
  partPath: string;
  sheetId: number;
  sheetName: string;
  worksheetDoc: Document;
  worksheetXmlOriginal: string;
  worksheetChanged: boolean;
  relsPartPath: string;
  relsDoc: Document;
  relsXmlOriginal: string;
  relsChanged: boolean;

  ambiguous: boolean;

  commentsPartPath: string | null;
  commentsDoc: Document | null;
  commentsXmlOriginal: string | null;
  commentsChanged: boolean;
  vmlPartPath: string | null;
  vmlDoc: Document | null;
  vmlXmlOriginal: string | null;
  vmlChanged: boolean;

  threadedPartPath: string | null;
  threadedDoc: Document | null;
  threadedXmlOriginal: string | null;
  threadedChanged: boolean;
}

interface XlsxArchive {
  zip: JSZip;
  sheets: SheetMeta[];
  contentTypesDoc: Document;
  contentTypesXmlOriginal: string;
  contentTypesChanged: boolean;
  workbookRelsDoc: Document;
  workbookRelsXmlOriginal: string;
  workbookRelsChanged: boolean;
  personsPartPath: string;
  personsDoc: Document | null;
  personsXmlOriginal: string | null;
  personsChanged: boolean;
  worksheetContexts: Map<string, WorksheetContext>;
  /** Bytes freshly parsed during this write, for MAX_FALLBACK_SCAN_BYTES. */
  parsedBytesTotal: number;
}

type PartReadResult = { ok: true; text: string | null } | { ok: false; error: 'archive-too-large' | 'invalid-xlsx' };

/** Only named parts are read, size-checked first and inflated with a real-byte bound. */
async function readOptionalPart(zip: JSZip, name: string): Promise<PartReadResult> {
  const file = zip.file(name);
  if (!file) return { ok: true, text: null };
  const sizeCheck = checkNamedEntriesWithinCeiling(zip, [name]);
  if (!sizeCheck.ok) return { ok: false, error: sizeCheck.error };
  const bounded = await decompressBounded(file);
  if (!bounded.ok) {
    return { ok: false, error: bounded.error === 'archive-too-large' ? 'archive-too-large' : 'invalid-xlsx' };
  }
  return { ok: true, text: bounded.text };
}

async function loadXlsxArchiveForWrite(bytes: Buffer): Promise<{ ok: true; archive: XlsxArchive } | { ok: false; error: XlsxWriteError }> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    return { ok: false, error: 'invalid-xlsx' };
  }

  const workbookFile = zip.file('xl/workbook.xml');
  const contentTypesFile = zip.file('[Content_Types].xml');
  if (!workbookFile || !contentTypesFile) return { ok: false, error: 'invalid-xlsx' };

  const sizeCheck = checkNamedEntriesWithinCeiling(zip, ['xl/workbook.xml', '[Content_Types].xml', 'xl/_rels/workbook.xml.rels']);
  if (!sizeCheck.ok) return { ok: false, error: sizeCheck.error };

  let workbookXml: string;
  let contentTypesXml: string;
  let workbookRelsXml: string;
  try {
    const workbookRelsFile = zip.file('xl/_rels/workbook.xml.rels');
    [workbookXml, contentTypesXml, workbookRelsXml] = await Promise.all([
      workbookFile.async('string'),
      contentTypesFile.async('string'),
      workbookRelsFile ? workbookRelsFile.async('string') : Promise.resolve(EMPTY_RELS_XML),
    ]);
  } catch {
    return { ok: false, error: 'invalid-xlsx' };
  }

  const sheets = parseSheetsFromWorkbook(workbookXml, workbookRelsXml);
  const workbookRelsDoc = parseXml(workbookRelsXml);

  // The persons part is per workbook, not per sheet.
  let personsPartPath = 'xl/persons/person.xml';
  let personsDoc: Document | null = null;
  let personsXmlOriginal: string | null = null;
  const personRel = elementsByTag(workbookRelsDoc, 'Relationship').find((el) => el.getAttribute('Type') === PERSON_REL_TYPE);
  if (personRel) {
    personsPartPath = resolveRelTarget('xl', personRel.getAttribute('Target') ?? '');
    const personRead = await readOptionalPart(zip, personsPartPath);
    if (!personRead.ok) return personRead;
    if (personRead.text !== null) {
      personsXmlOriginal = personRead.text;
      personsDoc = parseXml(personRead.text);
    }
  }

  return {
    ok: true,
    archive: {
      zip,
      sheets,
      contentTypesDoc: parseXml(contentTypesXml),
      contentTypesXmlOriginal: contentTypesXml,
      contentTypesChanged: false,
      workbookRelsDoc,
      workbookRelsXmlOriginal: workbookRelsXml,
      workbookRelsChanged: false,
      personsPartPath,
      personsDoc,
      personsXmlOriginal,
      personsChanged: false,
      worksheetContexts: new Map(),
      parsedBytesTotal: 0,
    },
  };
}

/** Cached per worksheet. `ambiguous` (a partial comments/VML/legacyDrawing set, or threads with no
 *  legacy pair) makes every write refuse with `ambiguous-comment-wiring` rather than guess. */
async function getWorksheetContext(
  archive: XlsxArchive,
  sheetMeta: SheetMeta
): Promise<{ ok: true; ctx: WorksheetContext } | { ok: false; error: 'invalid-selector' | 'archive-too-large' | 'invalid-xlsx' }> {
  const cached = archive.worksheetContexts.get(sheetMeta.partPath);
  if (cached) return { ok: true, ctx: cached };

  const worksheetRead = await readOptionalPart(archive.zip, sheetMeta.partPath);
  if (!worksheetRead.ok) return worksheetRead;
  if (worksheetRead.text === null) return { ok: false, error: 'invalid-selector' };
  const worksheetXmlOriginal = worksheetRead.text;
  const worksheetDoc = parseXml(worksheetXmlOriginal);

  const relsPartPath = worksheetRelsPathFor(sheetMeta.partPath);
  const relsRead = await readOptionalPart(archive.zip, relsPartPath);
  if (!relsRead.ok) return relsRead;
  const relsXmlOriginal = relsRead.text ?? EMPTY_RELS_XML;
  const relsDoc = parseXml(relsXmlOriginal);

  const legacyDrawingEl = elementsByTag(worksheetDoc, 'legacyDrawing')[0] ?? null;
  const relationshipEls = elementsByTag(relsDoc, 'Relationship');
  const commentsRel = relationshipEls.find((el) => el.getAttribute('Type') === COMMENTS_REL_TYPE) ?? null;
  const vmlRel = relationshipEls.find((el) => el.getAttribute('Type') === VML_REL_TYPE) ?? null;
  const threadedRel = relationshipEls.find((el) => el.getAttribute('Type') === THREADED_COMMENT_REL_TYPE) ?? null;

  let ambiguous = false;
  let commentsPartPath: string | null = null;
  let vmlPartPath: string | null = null;
  let commentsDoc: Document | null = null;
  let vmlDoc: Document | null = null;
  let commentsXmlOriginal: string | null = null;
  let vmlXmlOriginal: string | null = null;
  let legacyExisting = false;

  if (legacyDrawingEl || commentsRel || vmlRel) {
    if (legacyDrawingEl && commentsRel && vmlRel && legacyDrawingEl.getAttribute('r:id') === vmlRel.getAttribute('Id')) {
      const worksheetDir = dirnameOfPart(sheetMeta.partPath);
      commentsPartPath = resolveRelTarget(worksheetDir, commentsRel.getAttribute('Target') ?? '');
      vmlPartPath = resolveRelTarget(worksheetDir, vmlRel.getAttribute('Target') ?? '');
      const commentsRead = await readOptionalPart(archive.zip, commentsPartPath);
      if (!commentsRead.ok) return commentsRead;
      const vmlRead = await readOptionalPart(archive.zip, vmlPartPath);
      if (!vmlRead.ok) return vmlRead;
      if (commentsRead.text === null || vmlRead.text === null) {
        ambiguous = true;
        commentsPartPath = null;
        vmlPartPath = null;
      } else {
        commentsXmlOriginal = commentsRead.text;
        vmlXmlOriginal = vmlRead.text;
        commentsDoc = parseXml(commentsXmlOriginal);
        vmlDoc = parseXml(vmlXmlOriginal);
        legacyExisting = true;
      }
    } else {
      ambiguous = true;
    }
  }

  let threadedPartPath: string | null = null;
  let threadedDoc: Document | null = null;
  let threadedXmlOriginal: string | null = null;
  let threadedExisting = false;
  if (threadedRel) {
    threadedPartPath = resolveRelTarget(dirnameOfPart(sheetMeta.partPath), threadedRel.getAttribute('Target') ?? '');
    const threadedRead = await readOptionalPart(archive.zip, threadedPartPath);
    if (!threadedRead.ok) return threadedRead;
    if (threadedRead.text === null) {
      ambiguous = true;
      threadedPartPath = null;
    } else {
      threadedXmlOriginal = threadedRead.text;
      threadedDoc = parseXml(threadedXmlOriginal);
      threadedExisting = true;
    }
  }
  // No real writer produces threads without the legacy pair.
  if (threadedExisting && !legacyExisting) ambiguous = true;

  const ctx: WorksheetContext = {
    partPath: sheetMeta.partPath,
    sheetId: sheetMeta.sheetId,
    sheetName: sheetMeta.name,
    worksheetDoc,
    worksheetXmlOriginal,
    worksheetChanged: false,
    relsPartPath,
    relsDoc,
    relsXmlOriginal,
    relsChanged: false,
    ambiguous,
    commentsPartPath,
    commentsDoc,
    commentsXmlOriginal,
    commentsChanged: false,
    vmlPartPath,
    vmlDoc,
    vmlXmlOriginal,
    vmlChanged: false,
    threadedPartPath,
    threadedDoc,
    threadedXmlOriginal,
    threadedChanged: false,
  };
  archive.parsedBytesTotal +=
    worksheetXmlOriginal.length +
    relsXmlOriginal.length +
    (commentsXmlOriginal?.length ?? 0) +
    (vmlXmlOriginal?.length ?? 0) +
    (threadedXmlOriginal?.length ?? 0);
  archive.worksheetContexts.set(sheetMeta.partPath, ctx);
  return { ok: true, ctx };
}

function addXlsxRelationship(relsDoc: Document, id: string, type: string, target: string): void {
  const el = relsDoc.createElement('Relationship');
  setOrderedAttributes(el, [
    ['Id', id],
    ['Type', type],
    ['Target', target],
  ]);
  relsDoc.documentElement.appendChild(el);
}

function addContentTypeOverride(contentTypesDoc: Document, partName: string, contentType: string): void {
  const exists = elementsByTag(contentTypesDoc, 'Override').some((el) => el.getAttribute('PartName') === partName);
  if (exists) return;
  const el = contentTypesDoc.createElement('Override');
  setOrderedAttributes(el, [
    ['PartName', partName],
    ['ContentType', contentType],
  ]);
  contentTypesDoc.documentElement.appendChild(el);
}

/** The first number free across comments, VML and threaded parts, which share it. */
function mintPartNumber(archive: XlsxArchive): number {
  let max = 0;
  archive.zip.forEach((relPath) => {
    let m = /^xl\/comments(\d+)\.xml$/.exec(relPath);
    if (m) max = Math.max(max, Number.parseInt(m[1], 10));
    m = /^xl\/drawings\/vmlDrawing(\d+)\.vml$/.exec(relPath);
    if (m) max = Math.max(max, Number.parseInt(m[1], 10));
    m = /^xl\/threadedComments\/threadedComment(\d+)\.xml$/.exec(relPath);
    if (m) max = Math.max(max, Number.parseInt(m[1], 10));
  });
  return max + 1;
}

function extractPartNumber(partPath: string): number {
  const m = /(\d+)\.[a-z]+$/i.exec(partPath);
  return m ? Number.parseInt(m[1], 10) : 1;
}

/** `<legacyDrawing>` goes at its schema position (see LEGACY_DRAWING_SUCCESSORS), not at the end. */
function createLegacyPair(archive: XlsxArchive, ctx: WorksheetContext, n: number): void {
  ctx.commentsPartPath = `xl/comments${n}.xml`;
  ctx.vmlPartPath = `xl/drawings/vmlDrawing${n}.vml`;
  ctx.commentsXmlOriginal = null;
  ctx.vmlXmlOriginal = null;
  ctx.commentsDoc = parseXml(EMPTY_COMMENTS_XML);
  ctx.vmlDoc = parseXml(EMPTY_VML_XML);

  let vmlDefaultEl = elementsByTag(archive.contentTypesDoc, 'Default').find(
    (el) => (el.getAttribute('Extension') ?? '').toLowerCase() === 'vml'
  );
  if (!vmlDefaultEl) {
    vmlDefaultEl = archive.contentTypesDoc.createElement('Default');
    setOrderedAttributes(vmlDefaultEl, [
      ['Extension', 'vml'],
      ['ContentType', VML_CONTENT_TYPE],
    ]);
    archive.contentTypesDoc.documentElement.appendChild(vmlDefaultEl);
  }
  const override = archive.contentTypesDoc.createElement('Override');
  setOrderedAttributes(override, [
    ['PartName', `/${ctx.commentsPartPath}`],
    ['ContentType', COMMENTS_CONTENT_TYPE],
  ]);
  vmlDefaultEl.parentNode?.insertBefore(override as unknown as Node, vmlDefaultEl.nextSibling);
  archive.contentTypesChanged = true;

  const worksheetDir = dirnameOfPart(ctx.partPath);
  const commentsRelId = nextRelId(ctx.relsDoc);
  addXlsxRelationship(ctx.relsDoc, commentsRelId, COMMENTS_REL_TYPE, relativizeTarget(worksheetDir, ctx.commentsPartPath));
  const vmlRelId = nextRelId(ctx.relsDoc);
  addXlsxRelationship(ctx.relsDoc, vmlRelId, VML_REL_TYPE, relativizeTarget(worksheetDir, ctx.vmlPartPath));
  ctx.relsChanged = true;

  // An `r:id` without a declared `r` prefix is invalid XML.
  if (!ctx.worksheetDoc.documentElement.getAttribute('xmlns:r')) {
    ctx.worksheetDoc.documentElement.setAttribute('xmlns:r', OFFICE_DOCUMENT_R_NS);
  }
  const legacyDrawing = ctx.worksheetDoc.createElement('legacyDrawing');
  legacyDrawing.setAttribute('r:id', vmlRelId);
  const root = ctx.worksheetDoc.documentElement;
  const successor = Array.from(root.childNodes).find(
    (node) => node.nodeType === 1 && LEGACY_DRAWING_SUCCESSORS.has(localNameOf(node as unknown as Element))
  );
  root.insertBefore(legacyDrawing as unknown as Node, (successor as unknown as Node) ?? null);
  ctx.worksheetChanged = true;
}

/** Elements the worksheet schema places after `<legacyDrawing>`. Appending after them makes Excel report
 *  a problem with the content and drop the comment. */
const LEGACY_DRAWING_SUCCESSORS = new Set(['legacyDrawingHF', 'drawingHF', 'picture', 'oleObjects', 'controls', 'webPublishItems', 'tableParts', 'extLst']);

/** Excel finds this part by relationship alone: nothing in the sheet points at it. */
function createThreadedPart(archive: XlsxArchive, ctx: WorksheetContext, n: number): void {
  ctx.threadedPartPath = `xl/threadedComments/threadedComment${n}.xml`;
  ctx.threadedXmlOriginal = null;
  ctx.threadedDoc = parseXml(EMPTY_THREADED_COMMENTS_XML);

  const worksheetDir = dirnameOfPart(ctx.partPath);
  const relId = nextRelId(ctx.relsDoc);
  addXlsxRelationship(ctx.relsDoc, relId, THREADED_COMMENT_REL_TYPE, relativizeTarget(worksheetDir, ctx.threadedPartPath));
  ctx.relsChanged = true;

  addContentTypeOverride(archive.contentTypesDoc, `/${ctx.threadedPartPath}`, THREADED_COMMENT_CONTENT_TYPE);
  archive.contentTypesChanged = true;
}

/** Called only just before a sheet's first thread. Reuses the legacy pair's number when it exists. */
function ensureThreadedWiring(archive: XlsxArchive, ctx: WorksheetContext): void {
  if (!ctx.commentsDoc) {
    const n = mintPartNumber(archive);
    createLegacyPair(archive, ctx, n);
    createThreadedPart(archive, ctx, n);
  } else if (!ctx.threadedDoc) {
    const n = extractPartNumber(ctx.commentsPartPath!);
    createThreadedPart(archive, ctx, n);
  }
}

function ensurePersonsPart(archive: XlsxArchive): void {
  if (archive.personsDoc) return;
  archive.personsDoc = parseXml(EMPTY_PERSON_XML);
  archive.personsXmlOriginal = null;
  archive.personsChanged = true;

  const alreadyWired = elementsByTag(archive.workbookRelsDoc, 'Relationship').some((el) => el.getAttribute('Type') === PERSON_REL_TYPE);
  if (!alreadyWired) {
    const relId = nextRelId(archive.workbookRelsDoc);
    addXlsxRelationship(archive.workbookRelsDoc, relId, PERSON_REL_TYPE, relativizeTarget('xl', archive.personsPartPath));
    archive.workbookRelsChanged = true;
  }
  addContentTypeOverride(archive.contentTypesDoc, `/${archive.personsPartPath}`, PERSON_CONTENT_TYPE);
  archive.contentTypesChanged = true;
}

/** Reuses the `providerId="YouCoded"` person with this display name. A new one has no `userId`, as in
 *  Google Sheets. */
function resolveOrCreatePerson(archive: XlsxArchive, author: CommentAuthor): string {
  ensurePersonsPart(archive);
  const displayName = displayNameFor(author);
  const existing = elementsByLocalName(archive.personsDoc!, 'person').find(
    (el) => el.getAttribute('providerId') === 'YouCoded' && decodeXmlEntities(el.getAttribute('displayName') ?? '') === displayName
  );
  if (existing) {
    const id = existing.getAttribute('id');
    if (id) return id;
  }
  const id = mintGuid();
  const personEl = archive.personsDoc!.createElement('person');
  setOrderedAttributes(personEl, [
    ['displayName', displayName],
    ['id', id],
    ['providerId', 'YouCoded'],
  ]);
  archive.personsDoc!.documentElement.appendChild(personEl);
  archive.personsChanged = true;
  return id;
}

// -----------------------------------------------------------------------
// Thread lookup — root/reply element helpers, shared by read and write.
// -----------------------------------------------------------------------

function isRootThreadedComment(el: Element): boolean {
  return !el.getAttribute('parentId');
}

function repliesOfRoot(threadedDoc: Document, rootIdBraced: string): Element[] {
  const target = normalizeGuid(rootIdBraced);
  return elementsByLocalName(threadedDoc, 'threadedComment').filter(
    (el) => normalizeGuid(el.getAttribute('parentId') ?? '') === target
  );
}

function textOfThreadedComment(el: Element): string {
  const textEl = elementsByLocalName(el, 'text')[0];
  return textEl?.textContent ?? '';
}

function findRootByRefAndGuid(threadedDoc: Document, ref: string, guidNorm: string): Element | null {
  return (
    elementsByLocalName(threadedDoc, 'threadedComment').find(
      (el) => isRootThreadedComment(el) && el.getAttribute('ref') === ref && normalizeGuid(el.getAttribute('id') ?? '') === guidNorm
    ) ?? null
  );
}

function findAnyRootAtRef(threadedDoc: Document, ref: string): Element | null {
  return elementsByLocalName(threadedDoc, 'threadedComment').find((el) => isRootThreadedComment(el) && el.getAttribute('ref') === ref) ?? null;
}

function findRootsByGuid(threadedDoc: Document, guidNorm: string): Element[] {
  return elementsByLocalName(threadedDoc, 'threadedComment').filter(
    (el) => isRootThreadedComment(el) && normalizeGuid(el.getAttribute('id') ?? '') === guidNorm
  );
}

interface ThreadTarget {
  ctx: WorksheetContext;
  cell: string;
  rootEl: Element;
}

/** The hinted sheet and cell first, then a whole-workbook search by GUID; two matches there are refused.
 *  Never "the nth thread at this cell". */
async function resolveXlsxThreadTarget(
  archive: XlsxArchive,
  id: string
): Promise<{
  ok: true;
  target: ThreadTarget;
} | {
  ok: false;
  error: 'comment-not-found' | 'ambiguous-comment-id' | 'ambiguous-comment-wiring' | 'archive-too-large' | 'invalid-xlsx' | 'comment-scan-too-large';
}> {
  const parsed = parseXlsxThreadId(id);
  if (!parsed) return { ok: false, error: 'comment-not-found' };
  const guidNorm = normalizeGuid(parsed.guid);

  const hintedSheet = archive.sheets.find((s) => s.sheetId === parsed.sheetId && !s.isChartsheet);
  if (hintedSheet) {
    const ctxResult = await getWorksheetContext(archive, hintedSheet);
    if (!ctxResult.ok) {
      // A broken or oversized archive stops here; it is not the same as a missing part.
      if (ctxResult.error === 'archive-too-large' || ctxResult.error === 'invalid-xlsx') return { ok: false, error: ctxResult.error };
      // 'invalid-selector' here means the worksheet part itself is missing —
      // fall through to the workbook-wide scan below rather than failing
      // outright, since the hint is only ever a locate-first shortcut.
    } else {
      const ctx = ctxResult.ctx;
      if (ctx.ambiguous) return { ok: false, error: 'ambiguous-comment-wiring' };
      if (ctx.threadedDoc) {
        const hit = findRootByRefAndGuid(ctx.threadedDoc, parsed.cell, guidNorm);
        if (hit) return { ok: true, target: { ctx, cell: parsed.cell, rootEl: hit } };
      }
    }
  }

  const matches: ThreadTarget[] = [];
  // A skipped ambiguous sheet may hold the thread, so "not found" would be untrue.
  let sawAmbiguousSheet = false;
  // Only new parsing counts against the budget; cached sheets are free.
  let scanBudgetExceeded = false;
  for (const sheetMeta of archive.sheets) {
    if (sheetMeta.isChartsheet) continue;
    if (!archive.worksheetContexts.has(sheetMeta.partPath) && archive.parsedBytesTotal > MAX_FALLBACK_SCAN_BYTES) {
      scanBudgetExceeded = true;
      continue;
    }
    const ctxResult = await getWorksheetContext(archive, sheetMeta);
    if (!ctxResult.ok) {
      // Same hard-stop reasoning as the hinted-sheet branch above.
      if (ctxResult.error === 'archive-too-large' || ctxResult.error === 'invalid-xlsx') return { ok: false, error: ctxResult.error };
      continue;
    }
    const ctx = ctxResult.ctx;
    if (ctx.ambiguous) {
      sawAmbiguousSheet = true;
      continue;
    }
    if (!ctx.threadedDoc) continue;
    for (const rootEl of findRootsByGuid(ctx.threadedDoc, guidNorm)) {
      matches.push({ ctx, cell: rootEl.getAttribute('ref') ?? '', rootEl });
    }
  }
  if (matches.length === 0) {
    if (sawAmbiguousSheet) return { ok: false, error: 'ambiguous-comment-wiring' };
    if (scanBudgetExceeded) return { ok: false, error: 'comment-scan-too-large' };
    return { ok: false, error: 'comment-not-found' };
  }
  if (matches.length > 1) return { ok: false, error: 'ambiguous-comment-id' };
  return { ok: true, target: matches[0] };
}

/** `sheet` is required only when there is more than one worksheet. */
async function resolveWorksheetForSelector(
  archive: XlsxArchive,
  sel: CellSelector
): Promise<{ ok: true; ctx: WorksheetContext } | { ok: false; error: 'sheet-not-found' | 'invalid-selector' | 'ambiguous-comment-wiring' | 'archive-too-large' | 'invalid-xlsx' }> {
  if (!isValidCellAddress(sel.cell)) return { ok: false, error: 'invalid-selector' };
  const realSheets = archive.sheets.filter((s) => !s.isChartsheet);
  let sheetMeta: SheetMeta;
  if (sel.sheet) {
    const match = realSheets.find((s) => s.name === sel.sheet);
    if (!match) return { ok: false, error: 'sheet-not-found' };
    sheetMeta = match;
  } else {
    if (realSheets.length !== 1) return { ok: false, error: 'invalid-selector' };
    sheetMeta = realSheets[0];
  }
  const ctxResult = await getWorksheetContext(archive, sheetMeta);
  if (!ctxResult.ok) {
    // Same hard-stop reasoning as resolveXlsxThreadTarget above: neither
    // 'archive-too-large' nor 'invalid-xlsx' means "part missing," so neither
    // gets reinterpreted as 'invalid-selector'.
    if (ctxResult.error === 'archive-too-large' || ctxResult.error === 'invalid-xlsx') return ctxResult;
    return { ok: false, error: 'invalid-selector' };
  }
  if (ctxResult.ctx.ambiguous) return { ok: false, error: 'ambiguous-comment-wiring' };
  return { ok: true, ctx: ctxResult.ctx };
}

/** Removes the thread, its placeholder and its shape (matched by row and column). The <author> entry
 *  stays: `authorId` is positional, so removing one renumbers the rest. */
function removeThreadFromWorksheet(ctx: WorksheetContext, cell: string, rootEl: Element): void {
  const rootId = rootEl.getAttribute('id') ?? '';
  for (const reply of repliesOfRoot(ctx.threadedDoc!, rootId)) {
    reply.parentNode?.removeChild(reply as unknown as Node);
  }
  rootEl.parentNode?.removeChild(rootEl as unknown as Node);
  ctx.threadedChanged = true;

  const commentEl = ctx.commentsDoc ? findTcComment(ctx.commentsDoc, rootId) : null;
  if (commentEl) {
    commentEl.parentNode?.removeChild(commentEl as unknown as Node);
    ctx.commentsChanged = true;
  }
  const { col, row } = parseCellRef(cell);
  const zeroRow = String(row - 1);
  const zeroCol = String(col - 1);
  if (ctx.vmlDoc) {
    for (const shape of elementsByTag(ctx.vmlDoc, 'v:shape')) {
      const clientData = elementsByTag(shape, 'x:ClientData')[0];
      if (!clientData) continue;
      const rowEl = elementsByTag(clientData, 'x:Row')[0];
      const colEl = elementsByTag(clientData, 'x:Column')[0];
      if (rowEl?.textContent === zeroRow && colEl?.textContent === zeroCol) {
        shape.parentNode?.removeChild(shape as unknown as Node);
        ctx.vmlChanged = true;
        break;
      }
    }
  }
}

// ---- Edit and delete ----

/** Only the text changes; author, date and ids stay. */
function setThreadedCommentText(doc: Document, el: Element, text: string): void {
  const existing = elementsByLocalName(el, 'text')[0];
  if (existing) {
    existing.textContent = text;
    return;
  }
  const prefix = detectPrefix(doc);
  const textEl = doc.createElement(tcTag(prefix, 'text'));
  textEl.textContent = text;
  el.appendChild(textEl);
}

function rebuildPlaceholderForRoot(ctx: WorksheetContext, rootEl: Element): void {
  if (!ctx.commentsDoc || !ctx.threadedDoc) return;
  const rootId = rootEl.getAttribute('id') ?? '';
  const commentEl = findTcComment(ctx.commentsDoc, rootId);
  if (!commentEl) return;
  const repliesSorted = repliesOfRoot(ctx.threadedDoc, rootId)
    .slice()
    .sort((a, b) => parseThreadedDate(a.getAttribute('dT') ?? '') - parseThreadedDate(b.getAttribute('dT') ?? ''));
  const body = buildPlaceholderBody(
    textOfThreadedComment(rootEl),
    repliesSorted.map((r) => textOfThreadedComment(r))
  );
  setXlsxCommentBody(ctx.commentsDoc, commentEl, body);
  ctx.commentsChanged = true;
}

function personDisplayName(archive: XlsxArchive, personIdBraced: string): string {
  if (!archive.personsDoc) return 'Unknown';
  const target = normalizeGuid(personIdBraced);
  for (const el of elementsByLocalName(archive.personsDoc, 'person')) {
    if (normalizeGuid(el.getAttribute('id') ?? '') === target) {
      return decodeXmlEntities(el.getAttribute('displayName') ?? 'Unknown');
    }
  }
  return 'Unknown';
}

/** Removes a sheet's comment parts once no thread and no legacy comment (a genuine Note keeps them) is
 *  left. */
function cleanupEmptyCommentPartsIfNeeded(archive: XlsxArchive, ctx: WorksheetContext): void {
  if (!ctx.threadedDoc || !ctx.commentsDoc || !ctx.vmlDoc) return;
  const anyThreaded = elementsByLocalName(ctx.threadedDoc, 'threadedComment').length > 0;
  const anyLegacyComment = elementsByTag(ctx.commentsDoc, 'comment').length > 0;
  if (anyThreaded || anyLegacyComment) return;

  if (ctx.commentsPartPath) archive.zip.remove(ctx.commentsPartPath);
  if (ctx.vmlPartPath) archive.zip.remove(ctx.vmlPartPath);
  if (ctx.threadedPartPath) archive.zip.remove(ctx.threadedPartPath);

  // Header and footer pictures use the same relationship type: drop only the one `<legacyDrawing>` points
  // at, or Excel reports the file as corrupt.
  const commentsVmlRelId = elementsByTag(ctx.worksheetDoc, 'legacyDrawing')[0]?.getAttribute('r:id') ?? null;
  for (const el of elementsByTag(ctx.relsDoc, 'Relationship')) {
    const type = el.getAttribute('Type');
    if (
      type === COMMENTS_REL_TYPE ||
      type === THREADED_COMMENT_REL_TYPE ||
      (type === VML_REL_TYPE && el.getAttribute('Id') === commentsVmlRelId)
    ) {
      el.parentNode?.removeChild(el as unknown as Node);
    }
  }
  ctx.relsChanged = true;

  // The shared `vml` Default extension entry in [Content_Types].xml is left
  // alone — it may still be needed by another worksheet's own vmlDrawing
  // part; only the two per-worksheet Overrides this sheet minted are removed.
  for (const el of elementsByTag(archive.contentTypesDoc, 'Override')) {
    const name = el.getAttribute('PartName');
    if (name === `/${ctx.commentsPartPath}` || name === `/${ctx.threadedPartPath}`) {
      el.parentNode?.removeChild(el as unknown as Node);
    }
  }
  archive.contentTypesChanged = true;

  const legacyDrawingEl = elementsByTag(ctx.worksheetDoc, 'legacyDrawing')[0];
  legacyDrawingEl?.parentNode?.removeChild(legacyDrawingEl as unknown as Node);
  ctx.worksheetChanged = true;

  // Nulled so `serializeXlsxArchive`'s own `ctx.commentsDoc && ctx.commentsPartPath`-
  // shaped gates never try to write a part this function just removed from
  // the zip outright.
  ctx.commentsPartPath = null;
  ctx.vmlPartPath = null;
  ctx.threadedPartPath = null;
  ctx.commentsDoc = null;
  ctx.vmlDoc = null;
  ctx.threadedDoc = null;
}

/** A thread's reply elements, oldest first: the order reply ordinals count in. */
function sortByDate(replies: Element[]): Element[] {
  return replies.slice().sort((a, b) => parseThreadedDate(a.getAttribute('dT') ?? '') - parseThreadedDate(b.getAttribute('dT') ?? ''));
}

interface ThreadSnapshotReply {
  id: string;
  personId: string;
  dT: string;
  text: string;
}

interface ThreadSnapshot {
  id: string;
  personId: string;
  dT: string;
  done: boolean;
  text: string;
  replies: ThreadSnapshotReply[];
}

function snapshotThread(ctx: WorksheetContext, rootEl: Element): ThreadSnapshot {
  const rootId = rootEl.getAttribute('id') ?? '';
  const replies = sortByDate(repliesOfRoot(ctx.threadedDoc!, rootId))
    .map((r) => ({
      id: r.getAttribute('id') ?? '',
      personId: r.getAttribute('personId') ?? '',
      dT: r.getAttribute('dT') ?? '',
      text: textOfThreadedComment(r),
    }));
  return {
    id: rootId,
    personId: rootEl.getAttribute('personId') ?? '',
    dT: rootEl.getAttribute('dT') ?? '',
    done: rootEl.getAttribute('done') === '1',
    text: textOfThreadedComment(rootEl),
    replies,
  };
}

function appendThreadedElement(
  threadedDoc: Document,
  attrs: { ref: string; dT: string; personId: string; id: string; parentId?: string; done?: boolean },
  text: string
): void {
  const prefix = detectPrefix(threadedDoc);
  const el = threadedDoc.createElement(tcTag(prefix, 'threadedComment'));
  const orderedAttrs: Array<[string, string]> = [
    ['ref', attrs.ref],
    ['dT', attrs.dT],
    ['personId', attrs.personId],
    ['id', attrs.id],
  ];
  if (attrs.parentId) orderedAttrs.push(['parentId', attrs.parentId]);
  if (attrs.done) orderedAttrs.push(['done', '1']);
  setOrderedAttributes(el, orderedAttrs);
  const textEl = threadedDoc.createElement(tcTag(prefix, 'text'));
  textEl.textContent = text;
  el.appendChild(textEl);
  threadedDoc.documentElement.appendChild(el);
}

/** Writes a whole thread into a cell, keeping its ids, dates and state (used by add and move). */
function insertThreadIntoWorksheet(archive: XlsxArchive, ctx: WorksheetContext, cell: string, snapshot: ThreadSnapshot): void {
  ensureThreadedWiring(archive, ctx);

  appendThreadedElement(
    ctx.threadedDoc!,
    { ref: cell, dT: snapshot.dT, personId: snapshot.personId, id: snapshot.id, done: snapshot.done },
    snapshot.text
  );
  ctx.threadedChanged = true;
  for (const reply of snapshot.replies) {
    appendThreadedElement(ctx.threadedDoc!, { ref: cell, dT: reply.dT, personId: reply.personId, id: reply.id, parentId: snapshot.id }, reply.text);
  }

  const authorIdx = resolveOrAppendTcAuthor(ctx.commentsDoc!, snapshot.id);
  const body = buildPlaceholderBody(
    snapshot.text,
    snapshot.replies.map((r) => r.text)
  );
  appendPlaceholderComment(ctx.commentsDoc!, cell, authorIdx, snapshot.id, body);
  ctx.commentsChanged = true;

  const { col, row } = parseCellRef(cell);
  const shape = buildThreadedVmlShape(ctx.vmlDoc!, nextVmlShapeId(ctx.vmlDoc!), col, row);
  ctx.vmlDoc!.documentElement.appendChild(shape);
  ctx.vmlChanged = true;
}

function serializeXlsxArchive(archive: XlsxArchive): Promise<Buffer> {
  if (archive.contentTypesChanged) {
    writePart(archive.zip, '[Content_Types].xml', true, archive.contentTypesDoc, archive.contentTypesXmlOriginal);
  }
  if (archive.workbookRelsChanged) {
    writePart(archive.zip, 'xl/_rels/workbook.xml.rels', true, archive.workbookRelsDoc, archive.workbookRelsXmlOriginal);
  }
  if (archive.personsChanged && archive.personsDoc) {
    writePart(archive.zip, archive.personsPartPath, true, archive.personsDoc, archive.personsXmlOriginal);
  }
  for (const ctx of archive.worksheetContexts.values()) {
    if (ctx.worksheetChanged) writePart(archive.zip, ctx.partPath, true, ctx.worksheetDoc, ctx.worksheetXmlOriginal);
    if (ctx.relsChanged) writePart(archive.zip, ctx.relsPartPath, true, ctx.relsDoc, ctx.relsXmlOriginal);
    if (ctx.commentsChanged && ctx.commentsDoc && ctx.commentsPartPath) {
      writePart(archive.zip, ctx.commentsPartPath, true, ctx.commentsDoc, ctx.commentsXmlOriginal);
    }
    if (ctx.vmlChanged && ctx.vmlDoc && ctx.vmlPartPath) {
      writePart(archive.zip, ctx.vmlPartPath, true, ctx.vmlDoc, ctx.vmlXmlOriginal);
    }
    if (ctx.threadedChanged && ctx.threadedDoc && ctx.threadedPartPath) {
      writePart(archive.zip, ctx.threadedPartPath, true, ctx.threadedDoc, ctx.threadedXmlOriginal);
    }
  }
  // DEFLATE, not JSZip's default STORE, which grew files many times over. Untouched parts keep their
  // original compressed bytes.
  return archive.zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// ---- Read ----

/** Threaded comments only, never legacy Notes. `path` is the caller's own and is stamped on each record. */
export async function readXlsxComments(bytes: Uint8Array | Buffer, path: string): Promise<XlsxReadResult> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    return { ok: false, error: 'invalid-xlsx' };
  }

  const workbookFile = zip.file('xl/workbook.xml');
  if (!workbookFile) return { ok: false, error: 'invalid-xlsx' };
  const sizeCheck0 = checkNamedEntriesWithinCeiling(zip, ['xl/workbook.xml', 'xl/_rels/workbook.xml.rels']);
  if (!sizeCheck0.ok) return { ok: false, error: sizeCheck0.error };

  let workbookXml: string;
  let workbookRelsXml: string;
  try {
    const workbookRelsFile = zip.file('xl/_rels/workbook.xml.rels');
    [workbookXml, workbookRelsXml] = await Promise.all([
      workbookFile.async('string'),
      workbookRelsFile ? workbookRelsFile.async('string') : Promise.resolve(EMPTY_RELS_XML),
    ]);
  } catch {
    return { ok: false, error: 'invalid-xlsx' };
  }

  const sheets = parseSheetsFromWorkbook(workbookXml, workbookRelsXml);
  const realSheets = sheets.filter((s) => !s.isChartsheet);
  const singleSheet = realSheets.length <= 1;
  const workbookRelsDoc = parseXml(workbookRelsXml);

  const personMap = new Map<string, string>();
  const personRel = elementsByTag(workbookRelsDoc, 'Relationship').find((el) => el.getAttribute('Type') === PERSON_REL_TYPE);
  if (personRel) {
    const personPath = resolveRelTarget('xl', personRel.getAttribute('Target') ?? '');
    const personRead = await readOptionalPart(zip, personPath);
    if (!personRead.ok) return personRead;
    if (personRead.text !== null) {
      const personDoc = parseXml(personRead.text);
      for (const el of elementsByLocalName(personDoc, 'person')) {
        const id = el.getAttribute('id');
        if (id) personMap.set(normalizeGuid(id), decodeXmlEntities(el.getAttribute('displayName') ?? ''));
      }
    }
  }

  let totalRecords = 0;
  const comments: PersistedComment[] = [];

  for (const sheetMeta of realSheets) {
    const relsPath = worksheetRelsPathFor(sheetMeta.partPath);
    const relsRead = await readOptionalPart(zip, relsPath);
    if (!relsRead.ok) return relsRead;
    if (relsRead.text === null) continue;
    const relsDoc = parseXml(relsRead.text);
    const threadedRel = elementsByTag(relsDoc, 'Relationship').find((el) => el.getAttribute('Type') === THREADED_COMMENT_REL_TYPE);
    if (!threadedRel) continue;
    const threadedPath = resolveRelTarget(dirnameOfPart(sheetMeta.partPath), threadedRel.getAttribute('Target') ?? '');
    const threadedRead = await readOptionalPart(zip, threadedPath);
    if (!threadedRead.ok) return threadedRead;
    if (threadedRead.text === null) continue; // dangling relationship — skip this sheet rather than fail the whole read

    const threadedDoc = parseXml(threadedRead.text);
    const all = elementsByLocalName(threadedDoc, 'threadedComment');
    totalRecords += all.length;
    if (totalRecords > MAX_COMMENT_RECORDS) return { ok: false, error: 'too-many-comments' };

    const repliesByRoot = new Map<string, Element[]>();
    const roots: Element[] = [];
    for (const el of all) {
      const parentId = el.getAttribute('parentId');
      if (parentId) {
        const key = normalizeGuid(parentId);
        const list = repliesByRoot.get(key) ?? [];
        list.push(el);
        repliesByRoot.set(key, list);
      } else {
        roots.push(el);
      }
    }

    for (const rootEl of roots) {
      const rootId = rootEl.getAttribute('id') ?? '';
      const ref = rootEl.getAttribute('ref') ?? '';
      const personId = rootEl.getAttribute('personId') ?? '';
      const dT = rootEl.getAttribute('dT') ?? '';
      const resolved = rootEl.getAttribute('done') === '1';
      const text = textOfThreadedComment(rootEl);
      const replyEls = sortByDate(repliesByRoot.get(normalizeGuid(rootId)) ?? []);

      const appId = buildXlsxThreadId(sheetMeta.sheetId, ref, rootId);
      const replies: CommentReply[] = replyEls.map((r, i) => ({
        id: `${appId}-r${i + 1}`,
        author: personAuthor(personMap.get(normalizeGuid(r.getAttribute('personId') ?? '')) ?? 'Unknown'),
        text: textOfThreadedComment(r),
        createdAt: parseThreadedDate(r.getAttribute('dT') ?? ''),
      }));

      const cellSelector: CellSelector = {
        type: 'CellSelector',
        cell: ref,
        ...(singleSheet ? {} : { sheet: sheetMeta.name }),
      };

      comments.push({
        id: appId,
        path,
        selector: { kind: 'cell', selector: cellSelector },
        text,
        author: personAuthor(personMap.get(normalizeGuid(personId)) ?? 'Unknown'),
        createdAt: parseThreadedDate(dT),
        replies,
        resolved,
        // Only the current done bit is recorded, no resolve history.
        history: [],
      });
    }
  }

  return { ok: true, comments };
}

// ---- Writing ----

type XlsxWriteError =
  | XlsxReadError
  | 'comment-not-found'
  | 'ambiguous-comment-id'
  | 'invalid-selector'
  | 'sheet-not-found'
  | 'cell-has-note'
  | 'cell-already-has-comment'
  | 'destination-cell-occupied'
  | 'ambiguous-comment-wiring'
  | 'comment-scan-too-large'
  | PipelineError;

export type XlsxWriteResult<Extra extends Record<string, unknown> = {}> = ({ ok: true } & Extra) | { ok: false; error: XlsxWriteError };

type XlsxErrorResult = { ok: false; error: XlsxWriteError };
type XlsxMutateResult<Extra extends Record<string, unknown>> = ({ ok: true } & Extra) | XlsxErrorResult;

const XLSX_BACKUP_SUFFIX = '.xlsx.bak';

async function mutateAddXlsxComment(
  currentBytes: Buffer,
  args: { selector: CommentSelector; text: string; author: CommentAuthor }
): Promise<XlsxMutateResult<{ bytes: Buffer; id: string; text: string }>> {
  if (args.selector.kind !== 'cell') return { ok: false, error: 'invalid-selector' };
  // Illegal XML characters (they arrive by paste) are dropped rather than refused. The stripped text is
  // both written and returned.
  const text = stripIllegalXmlChars(args.text);
  const loaded = await loadXlsxArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;

  const wsResult = await resolveWorksheetForSelector(archive, args.selector.selector);
  if (!wsResult.ok) return wsResult;
  const ctx = wsResult.ctx;
  const cellAddr = args.selector.selector.cell;

  // A real file can hold several threads on one cell; this app adds only one.
  if (ctx.threadedDoc && findAnyRootAtRef(ctx.threadedDoc, cellAddr)) {
    return { ok: false, error: 'cell-already-has-comment' };
  }
  // Excel's handling of a Note and a thread on one cell is unverified.
  if (ctx.commentsDoc && findGenuineNoteAtCell(ctx.commentsDoc, cellAddr)) {
    return { ok: false, error: 'cell-has-note' };
  }

  const personId = resolveOrCreatePerson(archive, args.author);
  const snapshot: ThreadSnapshot = {
    id: mintGuid(),
    personId,
    dT: formatThreadedDate(new Date()),
    done: false,
    text,
    replies: [],
  };
  insertThreadIntoWorksheet(archive, ctx, cellAddr, snapshot);

  const bytes = await serializeXlsxArchive(archive);
  return { ok: true, bytes, id: buildXlsxThreadId(ctx.sheetId, cellAddr, snapshot.id), text };
}

async function mutateReplyToXlsxComment(
  currentBytes: Buffer,
  args: { id: string; text: string; author: CommentAuthor }
): Promise<XlsxMutateResult<{ bytes: Buffer; reply: CommentReply }>> {
  // WHY strip rather than refuse: same as Add — see its own comment there.
  const text = stripIllegalXmlChars(args.text);
  const loaded = await loadXlsxArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;
  const found = await resolveXlsxThreadTarget(archive, args.id);
  if (!found.ok) return found;
  const { ctx, cell, rootEl } = found.target;

  const rootId = rootEl.getAttribute('id') ?? '';
  const ref = rootEl.getAttribute('ref') ?? cell;
  const personId = resolveOrCreatePerson(archive, args.author);
  const replyId = mintGuid();
  const createdAtIso = formatThreadedDate(new Date());
  appendThreadedElement(ctx.threadedDoc!, { ref, dT: createdAtIso, personId, id: replyId, parentId: rootId }, text);
  ctx.threadedChanged = true;

  // Read back from the part, so the placeholder and the reply's ordinal cannot disagree with it.
  const repliesSorted = sortByDate(repliesOfRoot(ctx.threadedDoc!, rootId));
  const ordinal = repliesSorted.findIndex((r) => normalizeGuid(r.getAttribute('id') ?? '') === normalizeGuid(replyId)) + 1;
  const replyTexts = repliesSorted.map((r) => textOfThreadedComment(r));

  const commentEl = ctx.commentsDoc ? findTcComment(ctx.commentsDoc, rootId) : null;
  if (commentEl && ctx.commentsDoc) {
    setXlsxCommentBody(ctx.commentsDoc, commentEl, buildPlaceholderBody(textOfThreadedComment(rootEl), replyTexts));
    ctx.commentsChanged = true;
  }

  const bytes = await serializeXlsxArchive(archive);
  const reply: CommentReply = {
    id: `${buildXlsxThreadId(ctx.sheetId, ref, rootId)}-r${ordinal}`,
    author: args.author,
    text,
    createdAt: parseThreadedDate(createdAtIso),
  };
  return { ok: true, bytes, reply };
}

async function mutateSetResolvedXlsx(
  currentBytes: Buffer,
  args: { id: string },
  done: boolean
): Promise<XlsxMutateResult<{ bytes: Buffer }>> {
  const loaded = await loadXlsxArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;
  const found = await resolveXlsxThreadTarget(archive, args.id);
  if (!found.ok) return found;
  const { ctx, rootEl } = found.target;

  // Only the root carries `done`; reopening removes it rather than writing "0".
  if (done) rootEl.setAttribute('done', '1');
  else rootEl.removeAttribute('done');
  ctx.threadedChanged = true;

  const bytes = await serializeXlsxArchive(archive);
  return { ok: true, bytes };
}

async function mutateMoveXlsxComment(
  currentBytes: Buffer,
  args: { id: string; newSelector: CommentSelector }
): Promise<XlsxMutateResult<{ bytes: Buffer; id: string }>> {
  if (args.newSelector.kind !== 'cell') return { ok: false, error: 'invalid-selector' };
  const loaded = await loadXlsxArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;

  const found = await resolveXlsxThreadTarget(archive, args.id);
  if (!found.ok) return found;
  const { ctx: oldCtx, cell: oldCell, rootEl } = found.target;
  // Read before anything is removed; ids are never re-minted.
  const snapshot = snapshotThread(oldCtx, rootEl);

  const wsResult = await resolveWorksheetForSelector(archive, args.newSelector.selector);
  if (!wsResult.ok) return wsResult;
  const newCtx = wsResult.ctx;
  const newCell = args.newSelector.selector.cell;

  const isSameCell = newCtx.partPath === oldCtx.partPath && newCell === oldCell;
  if (!isSameCell && newCtx.threadedDoc) {
    const existingAtDest = findAnyRootAtRef(newCtx.threadedDoc, newCell);
    if (existingAtDest) return { ok: false, error: 'destination-cell-occupied' };
  }
  if (!isSameCell && newCtx.commentsDoc && findGenuineNoteAtCell(newCtx.commentsDoc, newCell)) {
    return { ok: false, error: 'cell-has-note' };
  }

  removeThreadFromWorksheet(oldCtx, oldCell, rootEl);
  insertThreadIntoWorksheet(archive, newCtx, newCell, snapshot);

  const bytes = await serializeXlsxArchive(archive);
  // The id embeds the cell, so a move returns the new one.
  return { ok: true, bytes, id: buildXlsxThreadId(newCtx.sheetId, newCell, snapshot.id) };
}

async function mutateEditXlsxComment(
  currentBytes: Buffer,
  args: { id: string; text: string }
): Promise<XlsxMutateResult<{ bytes: Buffer; text: string }>> {
  const text = stripIllegalXmlChars(args.text);
  const loaded = await loadXlsxArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;
  const found = await resolveXlsxThreadTarget(archive, args.id);
  if (!found.ok) return found;
  const { ctx, rootEl } = found.target;
  setThreadedCommentText(ctx.threadedDoc!, rootEl, text);
  ctx.threadedChanged = true;
  rebuildPlaceholderForRoot(ctx, rootEl);
  const bytes = await serializeXlsxArchive(archive);
  return { ok: true, bytes, text };
}

async function mutateEditXlsxReply(
  currentBytes: Buffer,
  args: { id: string; replyId: string; text: string }
): Promise<XlsxMutateResult<{ bytes: Buffer; reply: CommentReply }>> {
  const text = stripIllegalXmlChars(args.text);
  const ordinal = replyOrdinalFromId(args.replyId);
  if (ordinal === null) return { ok: false, error: 'comment-not-found' };
  const loaded = await loadXlsxArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;
  const found = await resolveXlsxThreadTarget(archive, args.id);
  if (!found.ok) return found;
  const { ctx, rootEl } = found.target;
  const rootId = rootEl.getAttribute('id') ?? '';
  const repliesSorted = sortByDate(repliesOfRoot(ctx.threadedDoc!, rootId));
  const target = repliesSorted[ordinal - 1];
  if (!target) return { ok: false, error: 'comment-not-found' };
  setThreadedCommentText(ctx.threadedDoc!, target, text);
  ctx.threadedChanged = true;
  rebuildPlaceholderForRoot(ctx, rootEl);
  const personId = target.getAttribute('personId') ?? '';
  const bytes = await serializeXlsxArchive(archive);
  const reply: CommentReply = {
    id: args.replyId,
    author: personAuthor(personDisplayName(archive, personId)),
    text,
    createdAt: parseThreadedDate(target.getAttribute('dT') ?? ''),
  };
  return { ok: true, bytes, reply };
}

async function mutateDeleteXlsxComment(
  currentBytes: Buffer,
  args: { id: string }
): Promise<XlsxMutateResult<{ bytes: Buffer }>> {
  const loaded = await loadXlsxArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;
  const found = await resolveXlsxThreadTarget(archive, args.id);
  if (!found.ok) return found;
  const { ctx, cell, rootEl } = found.target;
  removeThreadFromWorksheet(ctx, cell, rootEl);
  cleanupEmptyCommentPartsIfNeeded(archive, ctx);
  const bytes = await serializeXlsxArchive(archive);
  return { ok: true, bytes };
}

/** Delete build: removes ONE reply and rebuilds the placeholder from what's
 *  left — never touches the root, other replies, or the VML shape/legacy
 *  `<comment>`'s own existence (the thread itself still has its root). */
async function mutateDeleteXlsxReply(
  currentBytes: Buffer,
  args: { id: string; replyId: string }
): Promise<XlsxMutateResult<{ bytes: Buffer }>> {
  const ordinal = replyOrdinalFromId(args.replyId);
  if (ordinal === null) return { ok: false, error: 'comment-not-found' };
  const loaded = await loadXlsxArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;
  const found = await resolveXlsxThreadTarget(archive, args.id);
  if (!found.ok) return found;
  const { ctx, rootEl } = found.target;
  const rootId = rootEl.getAttribute('id') ?? '';
  const repliesSorted = sortByDate(repliesOfRoot(ctx.threadedDoc!, rootId));
  const target = repliesSorted[ordinal - 1];
  if (!target) return { ok: false, error: 'comment-not-found' };
  target.parentNode?.removeChild(target as unknown as Node);
  ctx.threadedChanged = true;
  rebuildPlaceholderForRoot(ctx, rootEl);
  const bytes = await serializeXlsxArchive(archive);
  return { ok: true, bytes };
}

// ---- The public operations. `path` is the caller's own, used to re-read during verify ----

/** One write: apply `mutate`, then re-read the result; a failed `check` rolls the file back. */
function xlsxWrite<Extra extends Record<string, unknown>>(
  args: { absolutePath: string; path: string },
  mutate: (bytes: Buffer) => Promise<XlsxMutateResult<Extra & { bytes: Buffer }>>,
  check: (comments: PersistedComment[], extra: Extra) => boolean
): Promise<XlsxWriteResult<Extra>> {
  return writeFileMutation<Extra, XlsxErrorResult>(args.absolutePath, XLSX_BACKUP_SUFFIX, mutate, async (newBytes, extra) => {
    const result = await readXlsxComments(newBytes, args.path);
    return result.ok && check(result.comments, extra);
  });
}

export async function addXlsxComment(args: {
  absolutePath: string;
  path: string;
  selector: CommentSelector;
  text: string;
  author: CommentAuthor;
}): Promise<XlsxWriteResult<{ id: string; text: string }>> {
  return xlsxWrite<{ id: string; text: string }>(args, (bytes) => mutateAddXlsxComment(bytes, args), (comments, extra) => {
    const added = comments.find((c) => c.id === extra.id);
    return !!added && added.text === extra.text && added.replies.length === 0;
  });
}

export async function replyToXlsxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
  text: string;
  author: CommentAuthor;
}): Promise<XlsxWriteResult<{ reply: CommentReply }>> {
  return xlsxWrite<{ reply: CommentReply }>(args, (bytes) => mutateReplyToXlsxComment(bytes, args), (comments, extra) =>
    !!findByThreadIdPrefix(comments, args.id)?.replies.some((r) => r.id === extra.reply.id && r.text === extra.reply.text));
}

/** `by` is not accepted: a threaded comment records no one for resolve or reopen. */
export async function resolveXlsxComment(args: { absolutePath: string; path: string; id: string }): Promise<XlsxWriteResult> {
  return xlsxWrite(args, (bytes) => mutateSetResolvedXlsx(bytes, args, true), (comments) => findByThreadIdPrefix(comments, args.id)?.resolved === true);
}

export async function reopenXlsxComment(args: { absolutePath: string; path: string; id: string }): Promise<XlsxWriteResult> {
  return xlsxWrite(args, (bytes) => mutateSetResolvedXlsx(bytes, args, false), (comments) => findByThreadIdPrefix(comments, args.id)?.resolved === false);
}

export async function moveXlsxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
  newSelector: CommentSelector;
}): Promise<XlsxWriteResult<{ id: string }>> {
  return xlsxWrite<{ id: string }>(args, (bytes) => mutateMoveXlsxComment(bytes, args), (comments, extra) => {
    if (args.newSelector.kind !== 'cell') return false;
    const target = comments.find((c) => c.id === extra.id) ?? findByThreadIdPrefix(comments, args.id);
    if (!target || target.selector.kind !== 'cell') return false;
    const want = args.newSelector.selector;
    const got = target.selector.selector;
    return got.cell === want.cell && (want.sheet ?? '') === (got.sheet ?? '');
  });
}

/** Matches on the GUID, which survives a move; the id's cell part does not. */
function findByThreadIdPrefix(comments: readonly PersistedComment[], id: string): PersistedComment | undefined {
  const parsed = parseXlsxThreadId(id);
  if (!parsed) return undefined;
  const guidNorm = normalizeGuid(parsed.guid);
  return comments.find((c) => {
    const p = parseXlsxThreadId(c.id);
    return !!p && normalizeGuid(p.guid) === guidNorm;
  });
}

export async function editXlsxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
  text: string;
}): Promise<XlsxWriteResult<{ text: string }>> {
  return xlsxWrite<{ text: string }>(args, (bytes) => mutateEditXlsxComment(bytes, args), (comments, extra) => findByThreadIdPrefix(comments, args.id)?.text === extra.text);
}

export async function editXlsxReply(args: {
  absolutePath: string;
  path: string;
  id: string;
  replyId: string;
  text: string;
}): Promise<XlsxWriteResult<{ reply: CommentReply }>> {
  return xlsxWrite<{ reply: CommentReply }>(args, (bytes) => mutateEditXlsxReply(bytes, args), (comments, extra) =>
    !!findByThreadIdPrefix(comments, args.id)?.replies.some((r) => r.id === extra.reply.id && r.text === extra.reply.text));
}

export async function deleteXlsxComment(args: { absolutePath: string; path: string; id: string }): Promise<XlsxWriteResult> {
  return xlsxWrite(args, (bytes) => mutateDeleteXlsxComment(bytes, args), (comments) => !findByThreadIdPrefix(comments, args.id));
}

export async function deleteXlsxReply(args: {
  absolutePath: string;
  path: string;
  id: string;
  replyId: string;
}): Promise<XlsxWriteResult> {
  return xlsxWrite(args, (bytes) => mutateDeleteXlsxReply(bytes, args), (comments) => {
    const target = findByThreadIdPrefix(comments, args.id);
    return !!target && !target.replies.some((r) => r.id === args.replyId);
  });
}
