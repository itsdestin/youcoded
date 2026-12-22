// Comments inside a Word file: read and write `word/comments.xml`, `commentsExtended.xml` and the
// ranges in `document.xml`. Runs in the main process (linkedom, no browser DOMParser), so the
// assistant can use it with no window open.
import path from 'path';
import { randomBytes } from 'crypto';
import JSZip from 'jszip';
import { elementsByTag, nextRelId, parseXml, writePart } from './ooxml';
import { displayNameFor, personAuthor, replyOrdinalFromId } from './comment-names';
import type {
  CommentAuthor,
  CommentReply,
  CommentSelector,
  PersistedComment,
} from '../../shared/doc-comments-types';
import { checkNamedEntriesWithinCeiling, decompressBounded } from './zip-size-guard';
import { resolveSelector } from '../../shared/doc-comments-anchor';
import { writeFileMutation, type PipelineError } from './write-pipeline';
import { stripIllegalXmlChars } from './xml-text-safety';

// `archive-too-large` means only a real size overflow; see zip-size-guard.ts.
type DocxReadError = 'invalid-docx' | 'missing-document-part' | 'archive-too-large';
export type DocxReadResult = { ok: true; comments: PersistedComment[] } | { ok: false; error: DocxReadError };

function mapDecompressError(error: 'archive-too-large' | 'decompress-failed'): DocxReadError {
  return error === 'archive-too-large' ? 'archive-too-large' : 'invalid-docx';
}

const CONTEXT_CHARS = 32;
const RAW_WINDOW_MULTIPLIER = 4;

function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ');
}

function buildPrefix(fullText: string, start: number): string {
  const raw = fullText.slice(Math.max(0, start - CONTEXT_CHARS * RAW_WINDOW_MULTIPLIER), start);
  const collapsed = collapseWhitespace(raw);
  return collapsed.slice(Math.max(0, collapsed.length - CONTEXT_CHARS));
}

function buildSuffix(fullText: string, end: number): string {
  const raw = fullText.slice(end, Math.min(fullText.length, end + CONTEXT_CHARS * RAW_WINDOW_MULTIPLIER));
  const collapsed = collapseWhitespace(raw);
  return collapsed.slice(0, CONTEXT_CHARS);
}

/** The selector's `occurrence`. Informational: re-anchoring scores every match instead. */
function countOccurrencesBefore(fullText: string, exact: string, start: number): number {
  if (!exact) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = fullText.indexOf(exact, from);
    if (idx === -1 || idx >= start) break;
    count++;
    from = idx + 1;
  }
  return count;
}

interface RangeInfo {
  start: number;
  end: number;
}

/** One stack frame in `walkDocument`'s iterative walk: an element whose
 *  element-children we're partway through visiting. */
interface WalkFrame {
  el: Element;
  children: Element[];
  idx: number;
}

function elementChildren(el: Element): Element[] {
  const out: Element[] = [];
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 1 /* ELEMENT_NODE */) out.push(child as unknown as Element);
  }
  return out;
}

/** One contiguous, gap-free span of `fullText` from a single node. A leaf never caches its run, which
 *  a split would make stale: look it up with `runOf`. */
type WriteLeaf =
  | { kind: 'text'; start: number; end: number; textEl: Element }
  | { kind: 'atom'; start: number; end: number; node: Element }
  | { kind: 'parabreak'; start: number; end: number; paragraph: Element };

function nearestAncestor(el: Element, tagName: string): Element | null {
  let cur: Element | null = el;
  while (cur) {
    if (cur.tagName === tagName) return cur;
    cur = cur.parentNode as unknown as Element | null;
  }
  return null;
}

/** The document's text as one string, read from document.xml with an explicit stack, so a deeply nested
 *  file cannot overflow the call stack. */
/** `collectLeaves` (writes only) is built in the same pass, so it cannot disagree with `fullText`. */
function walkDocument(
  doc: Document,
  opts?: { collectLeaves?: boolean }
): { fullText: string; ranges: Map<string, RangeInfo>; leaves?: WriteLeaf[] } {
  const ranges = new Map<string, RangeInfo>();
  const leaves: WriteLeaf[] | undefined = opts?.collectLeaves ? [] : undefined;
  let fullText = '';
  const body = doc.getElementsByTagName('w:body')[0] as unknown as Element | undefined;
  if (!body) return { fullText, ranges, leaves };

  const stack: WalkFrame[] = [{ el: body, children: elementChildren(body), idx: 0 }];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.idx >= frame.children.length) {
      // Every child of this element has been visited — the post-order step,
      // mirroring the old recursive code's "append \n after the recursive
      // call returns" for a paragraph.
      if (frame.el.tagName === 'w:p') {
        if (leaves) leaves.push({ kind: 'parabreak', start: fullText.length, end: fullText.length + 1, paragraph: frame.el });
        fullText += '\n';
      }
      stack.pop();
      continue;
    }
    const el = frame.children[frame.idx++];
    const tag = el.tagName;
    if (tag === 'w:t') {
      const text = el.textContent ?? '';
      // An empty <w:t> contributes zero characters — no leaf needed (and
      // none would be addressable by any offset anyway).
      if (leaves && text.length > 0) {
        leaves.push({ kind: 'text', start: fullText.length, end: fullText.length + text.length, textEl: el });
      }
      fullText += text;
    } else if (tag === 'w:tab' && frame.el.tagName === 'w:r') {
      // Only a run's own child is a real tab: `<w:tab>` also names a tab stop in `<w:pPr><w:tabs>`.
      if (leaves) leaves.push({ kind: 'atom', start: fullText.length, end: fullText.length + 1, node: el });
      fullText += '\t';
    } else if ((tag === 'w:br' || tag === 'w:cr') && frame.el.tagName === 'w:r') {
      if (leaves) leaves.push({ kind: 'atom', start: fullText.length, end: fullText.length + 1, node: el });
      fullText += '\n';
    } else if (tag === 'w:commentRangeStart') {
      const id = el.getAttribute('w:id');
      if (id !== null) ranges.set(id, { start: fullText.length, end: fullText.length });
    } else if (tag === 'w:commentRangeEnd') {
      const id = el.getAttribute('w:id');
      if (id !== null) {
        const existing = ranges.get(id);
        if (existing) existing.end = fullText.length;
      }
    }
    // Descend into this element's own children next (pre-order for this
    // element's own tag handling above, matching the old `visit(el)` call).
    stack.push({ el, children: elementChildren(el), idx: 0 });
  }
  return { fullText, ranges, leaves };
}

interface RawComment {
  id: string;
  author: string;
  date: string;
  text: string;
  paraId: string | null;
}

function parseCommentsXml(xml: string): RawComment[] {
  const doc = parseXml(xml);
  const nodes = Array.from(doc.getElementsByTagName('w:comment'));
  return nodes.map((node) => {
    const el = node as unknown as Element;
    const id = el.getAttribute('w:id') ?? '';
    const author = el.getAttribute('w:author') ?? '';
    const date = el.getAttribute('w:date') ?? '';
    const paras = Array.from(el.getElementsByTagName('w:p'));
    // Paragraphs and `<w:br>` become newlines. The XML DOM has no `*` tag lookup, so recurse.
    const paraText = (node: Element): string => {
      let out = '';
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType !== 1) continue;
        const ce = c as unknown as Element;
        if (ce.tagName === 'w:t') out += ce.textContent ?? '';
        else if (ce.tagName === 'w:br') out += '\n';
        else out += paraText(ce);
      }
      return out;
    };
    const text = paras.map((p) => paraText(p as unknown as Element)).join('\n');
    // WHY: Word links commentsExtended.xml (resolved flag, reply parent) to the
    // LAST paragraph of a comment, not the first. Using the first made
    // multi-paragraph comments look open and split their replies off.
    const paraId = paras.length > 0 ? (paras[paras.length - 1] as unknown as Element).getAttribute('w14:paraId') : null;
    return { id, author, date, text, paraId };
  });
}

interface ExtendedInfo {
  done: boolean;
  paraIdParent: string | null;
}

function parseCommentsExtendedXml(xml: string): Map<string, ExtendedInfo> {
  const doc = parseXml(xml);
  const nodes = Array.from(doc.getElementsByTagName('w15:commentEx'));
  const map = new Map<string, ExtendedInfo>();
  for (const node of nodes) {
    const el = node as unknown as Element;
    const paraId = el.getAttribute('w15:paraId');
    if (!paraId) continue;
    map.set(paraId, {
      done: el.getAttribute('w15:done') === '1',
      paraIdParent: el.getAttribute('w15:paraIdParent'),
    });
  }
  return map;
}

function parseDate(iso: string): number {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Date.now() : t;
}

/** A reply to a reply joins the root's flat list. A cycle in a malformed file stops the walk. */
function resolveRootParaId(paraId: string, extended: Map<string, ExtendedInfo>): string {
  let current = paraId;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(current)) return current;
    seen.add(current);
    const parent = extended.get(current)?.paraIdParent;
    if (!parent) return current;
    current = parent;
  }
}

/** A file with no `word/comments.xml` has no comments; that is not an error. */
export async function readDocxComments(bytes: Uint8Array | Buffer, path: string): Promise<DocxReadResult> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    return { ok: false, error: 'invalid-docx' };
  }

  const commentsFile = zip.file('word/comments.xml');
  if (!commentsFile) {
    return { ok: true, comments: [] };
  }
  const documentFile = zip.file('word/document.xml');
  if (!documentFile) {
    // A comments.xml part with no document.xml at all is not a real Word
    // file (every .docx has one) — refuse rather than silently reporting no
    // comments for what is actually a corrupt archive.
    return { ok: false, error: 'missing-document-part' };
  }
  const extendedFile = zip.file('word/commentsExtended.xml');

  // Refuse a decompression bomb before decompressing anything.
  const sizeCheck = checkNamedEntriesWithinCeiling(zip, [
    'word/comments.xml',
    'word/document.xml',
    'word/commentsExtended.xml',
  ]);
  if (!sizeCheck.ok) return { ok: false, error: sizeCheck.error };

  // Counts real inflated bytes, since declared sizes can lie. One at a time, so a bomb in an early part
  // is caught without inflating the rest.
  const commentsResult = await decompressBounded(commentsFile);
  if (!commentsResult.ok) return { ok: false, error: mapDecompressError(commentsResult.error) };
  const documentResult = await decompressBounded(documentFile);
  if (!documentResult.ok) return { ok: false, error: mapDecompressError(documentResult.error) };
  let extendedXml: string | null = null;
  if (extendedFile) {
    const extendedResult = await decompressBounded(extendedFile);
    if (!extendedResult.ok) return { ok: false, error: mapDecompressError(extendedResult.error) };
    extendedXml = extendedResult.text;
  }
  const commentsXml = commentsResult.text;
  const documentXml = documentResult.text;

  const rawComments = parseCommentsXml(commentsXml);
  const extended = extendedXml ? parseCommentsExtendedXml(extendedXml) : new Map<string, ExtendedInfo>();
  const { fullText, ranges } = walkDocument(parseXml(documentXml));

  const byParaId = new Map<string, RawComment>();
  for (const c of rawComments) if (c.paraId) byParaId.set(c.paraId, c);

  // Group every raw comment.xml entry into its root's replies[] (if it's a
  // reply, however deeply nested) or the top-level list (if it's a root).
  const repliesByRootParaId = new Map<string, CommentReply[]>();
  const topLevel: RawComment[] = [];
  for (const c of rawComments) {
    const rootParaId = c.paraId ? resolveRootParaId(c.paraId, extended) : null;
    const isReply = rootParaId !== null && rootParaId !== c.paraId && byParaId.has(rootParaId);
    if (isReply) {
      const root = byParaId.get(rootParaId!)!;
      const list = repliesByRootParaId.get(rootParaId!) ?? [];
      list.push({
        id: `w-${root.id}-r${list.length + 1}`,
        author: personAuthor(c.author),
        text: c.text,
        createdAt: parseDate(c.date),
      });
      repliesByRootParaId.set(rootParaId!, list);
    } else {
      topLevel.push(c);
    }
  }

  const comments: PersistedComment[] = topLevel.map((c) => {
    const range = ranges.get(c.id);
    const ext = c.paraId ? extended.get(c.paraId) : undefined;
    const exact = range ? fullText.slice(range.start, range.end) : '';
    const selector: CommentSelector = {
      kind: 'text',
      selector: {
        type: 'TextQuoteSelector',
        exact,
        prefix: range ? buildPrefix(fullText, range.start) : '',
        suffix: range ? buildSuffix(fullText, range.end) : '',
        occurrence: range ? countOccurrencesBefore(fullText, exact, range.start) : 0,
      },
    };
    return {
      id: `w-${c.id}`,
      path,
      selector,
      text: c.text,
      author: personAuthor(c.author),
      createdAt: parseDate(c.date),
      replies: (c.paraId && repliesByRootParaId.get(c.paraId)) || [],
      resolved: ext?.done ?? false,
      // Word records only the current done bit, no resolve history.
      history: [],
    };
  });

  return { ok: true, comments };
}

// ---- Writing ----

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const W14_NS = 'http://schemas.microsoft.com/office/word/2010/wordml';
const W15_NS = 'http://schemas.microsoft.com/office/word/2012/wordml';
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const COMMENTS_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml';
const COMMENTS_EXT_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml';
const COMMENTS_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments';
const COMMENTS_EXT_REL_TYPE = 'http://schemas.microsoft.com/office/2011/relationships/commentsExtended';

const EMPTY_COMMENTS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments xmlns:w="${W_NS}" xmlns:w14="${W14_NS}"></w:comments>`;
const EMPTY_EXTENDED_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w15:commentsEx xmlns:w15="${W15_NS}"></w15:commentsEx>`;
const EMPTY_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${RELS_NS}"></Relationships>`;

type DocxWriteError =
  | DocxReadError
  | 'comment-not-found'
  | 'selector-not-found'
  | 'invalid-selector'
  | PipelineError;

/** Attributes on `<w:r>` itself (Word's revision ids) must survive a run split, not only `w:rPr`. */
function copyAttributes(from: Element, to: Element): void {
  const attrs = (from as unknown as { attributes: ArrayLike<{ name: string; value: string }> }).attributes;
  for (let i = 0; i < attrs.length; i++) {
    to.setAttribute(attrs[i].name, attrs[i].value);
  }
}

function findByAttr(doc: Document, tag: string, attr: string, value: string): Element | null {
  for (const el of elementsByTag(doc, tag)) {
    if (el.getAttribute(attr) === value) return el;
  }
  return null;
}

/** `w-3` -> `3`. A reply id is never a target: these operations act on a whole thread. */
function stripWPrefix(id: string): string | null {
  const m = /^w-([^-]+)$/.exec(id);
  return m ? m[1] : null;
}

function maxExistingCommentId(commentsDoc: Document): number {
  let max = -1;
  for (const el of elementsByTag(commentsDoc, 'w:comment')) {
    const n = Number.parseInt(el.getAttribute('w:id') ?? '', 10);
    if (!Number.isNaN(n) && n > max) max = n;
  }
  return max;
}

/** WHY: Word keys commentsExtended.xml to a comment's LAST paragraph, so every
 *  lookup of "the comment's paraId" must use the last one (same as the first
 *  for one-paragraph comments). */
function commentParaIdOf(commentEl: Element): string | null {
  const paras = elementsByTag(commentEl as unknown as Document, 'w:p');
  const p = paras[paras.length - 1];
  return p ? p.getAttribute('w14:paraId') : null;
}

function findCommentParaId(commentsDoc: Document, rawId: string): string | null {
  const el = findByAttr(commentsDoc, 'w:comment', 'w:id', rawId);
  if (!el) return null;
  return commentParaIdOf(el);
}

interface LoadedArchive {
  zip: JSZip;
  documentDoc: Document;
  /** A part the operation did not change is written back from this string, byte-identical. */
  documentXmlOriginal: string;
  documentChanged: boolean;
  commentsDoc: Document;
  commentsIsNew: boolean;
  /** A part that did not exist and was not created by this operation must stay absent: an empty one with
   *  no content-type override makes a broken package. */
  commentsTouched: boolean;
  commentsXmlOriginal: string | null;
  commentsChanged: boolean;
  extendedDoc: Document;
  extendedIsNew: boolean;
  extendedTouched: boolean;
  extendedXmlOriginal: string | null;
  extendedChanged: boolean;
  contentTypesDoc: Document;
  contentTypesXmlOriginal: string;
  contentTypesChanged: boolean;
  relsDoc: Document;
  relsXmlOriginal: string | null;
  /** Same rule as `commentsTouched`. */
  relsTouched: boolean;
  relsChanged: boolean;
  /** Word's extension parts (durable ids, UTC times). Kept consistent when present, never created. */
  commentsIdsDoc: Document | null;
  commentsIdsXmlOriginal: string | null;
  commentsIdsChanged: boolean;
  commentsExtensibleDoc: Document | null;
  commentsExtensibleXmlOriginal: string | null;
  commentsExtensibleChanged: boolean;
}

function collectAllParaIds(archive: LoadedArchive): Set<string> {
  const set = new Set<string>();
  for (const doc of [archive.documentDoc, archive.commentsDoc]) {
    for (const el of elementsByTag(doc, 'w:p')) {
      const id = el.getAttribute('w14:paraId');
      if (id) set.add(id);
    }
  }
  for (const el of elementsByTag(archive.extendedDoc, 'w15:commentEx')) {
    const id = el.getAttribute('w15:paraId');
    if (id) set.add(id);
  }
  return set;
}

/** Word "repairs" a file whose paragraph or comment id is 0 or has the top bit set; durable ids must
 *  stay under 0x7FFFFFFF. */
function randomWordId(): string | null {
  const n = randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  if (n === 0 || n === 0x7fffffff) return null;
  return n.toString(16).toUpperCase().padStart(8, '0');
}

function generateParaId(existing: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 100; attempt++) {
    const candidate = randomWordId();
    if (candidate && !existing.has(candidate)) return candidate;
  }
  throw new Error('docx-comments: could not generate a unique paraId');
}

function collectAllDurableIds(archive: LoadedArchive): Set<string> {
  const set = new Set<string>();
  if (archive.commentsIdsDoc) {
    for (const el of elementsByTag(archive.commentsIdsDoc, 'w16cid:commentId')) {
      const id = el.getAttribute('w16cid:durableId');
      if (id) set.add(id);
    }
  }
  if (archive.commentsExtensibleDoc) {
    for (const el of elementsByTag(archive.commentsExtensibleDoc, 'w16cex:commentExtensible')) {
      const id = el.getAttribute('w16cex:durableId');
      if (id) set.add(id);
    }
  }
  return set;
}

function generateDurableId(existing: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 100; attempt++) {
    const candidate = randomWordId();
    if (candidate && !existing.has(candidate)) return candidate;
  }
  throw new Error('docx-comments: could not generate a unique durableId');
}

function appendCommentIdsEntry(doc: Document, paraId: string, durableId: string): void {
  const el = doc.createElement('w16cid:commentId');
  el.setAttribute('w16cid:paraId', paraId);
  el.setAttribute('w16cid:durableId', durableId);
  doc.documentElement.appendChild(el);
}

function appendCommentExtensibleEntry(doc: Document, durableId: string, dateUtc: string): void {
  const el = doc.createElement('w16cex:commentExtensible');
  el.setAttribute('w16cex:durableId', durableId);
  el.setAttribute('w16cex:dateUtc', dateUtc);
  doc.documentElement.appendChild(el);
}

/** A reply is a new `<w:comment>` too. Neither extension part is ever created here. */
function recordCommentExtensionParts(archive: LoadedArchive, paraId: string): void {
  if (!archive.commentsIdsDoc && !archive.commentsExtensibleDoc) return;
  const durableId = generateDurableId(collectAllDurableIds(archive));
  if (archive.commentsIdsDoc) {
    appendCommentIdsEntry(archive.commentsIdsDoc, paraId, durableId);
    archive.commentsIdsChanged = true;
  }
  if (archive.commentsExtensibleDoc) {
    appendCommentExtensibleEntry(archive.commentsExtensibleDoc, durableId, new Date().toISOString());
    archive.commentsExtensibleChanged = true;
  }
}

function addContentTypeOverride(contentTypesDoc: Document, partName: string, contentType: string): void {
  const exists = elementsByTag(contentTypesDoc, 'Override').some((el) => el.getAttribute('PartName') === partName);
  if (exists) return;
  const el = contentTypesDoc.createElement('Override');
  el.setAttribute('PartName', partName);
  el.setAttribute('ContentType', contentType);
  contentTypesDoc.documentElement.appendChild(el);
}

function addRelationship(relsDoc: Document, type: string, target: string): void {
  const exists = elementsByTag(relsDoc, 'Relationship').some((el) => el.getAttribute('Target') === target);
  if (exists) return;
  const el = relsDoc.createElement('Relationship');
  el.setAttribute('Id', nextRelId(relsDoc));
  el.setAttribute('Type', type);
  el.setAttribute('Target', target);
  relsDoc.documentElement.appendChild(el);
}

function ensureCommentsPart(archive: LoadedArchive): void {
  addContentTypeOverride(archive.contentTypesDoc, '/word/comments.xml', COMMENTS_CONTENT_TYPE);
  addRelationship(archive.relsDoc, COMMENTS_REL_TYPE, 'comments.xml');
  archive.commentsTouched = true;
  // Without these flags the originals are written back and the new wiring is lost.
  archive.contentTypesChanged = true;
  archive.relsChanged = true;
}

function ensureExtendedPart(archive: LoadedArchive): void {
  addContentTypeOverride(archive.contentTypesDoc, '/word/commentsExtended.xml', COMMENTS_EXT_CONTENT_TYPE);
  addRelationship(archive.relsDoc, COMMENTS_EXT_REL_TYPE, 'commentsExtended.xml');
  archive.extendedTouched = true;
  archive.contentTypesChanged = true;
  archive.relsChanged = true;
}

/** Word 2007, LibreOffice and Google Docs exports do not declare `w14`; writing `w14:paraId` without
 *  the declaration makes XML that Word refuses. */
function ensureW14NamespaceDeclared(doc: Document): void {
  if (!doc.documentElement.getAttribute('xmlns:w14')) {
    doc.documentElement.setAttribute('xmlns:w14', W14_NS);
  }
}

function appendCommentEntry(
  commentsDoc: Document,
  entry: { id: number; author: string; date: string; paraId: string; text: string }
): void {
  ensureW14NamespaceDeclared(commentsDoc);
  const commentEl = commentsDoc.createElement('w:comment');
  commentEl.setAttribute('w:id', String(entry.id));
  commentEl.setAttribute('w:author', entry.author);
  commentEl.setAttribute('w:date', entry.date);
  const pEl = commentsDoc.createElement('w:p');
  pEl.setAttribute('w14:paraId', entry.paraId);
  const rEl = commentsDoc.createElement('w:r');
  const tEl = commentsDoc.createElement('w:t');
  tEl.setAttribute('xml:space', 'preserve');
  tEl.textContent = entry.text;
  rEl.appendChild(tEl);
  pEl.appendChild(rEl);
  commentEl.appendChild(pEl);
  commentsDoc.documentElement.appendChild(commentEl);
}

function upsertExtendedEntry(extendedDoc: Document, paraId: string, fields: { done: boolean; paraIdParent?: string }): void {
  const existing = findByAttr(extendedDoc, 'w15:commentEx', 'w15:paraId', paraId);
  const el = existing ?? extendedDoc.createElement('w15:commentEx');
  el.setAttribute('w15:paraId', paraId);
  el.setAttribute('w15:done', fields.done ? '1' : '0');
  if (fields.paraIdParent) el.setAttribute('w15:paraIdParent', fields.paraIdParent);
  if (!existing) extendedDoc.documentElement.appendChild(el);
}

function runOf(node: Element): Element | null {
  return nearestAncestor(node, 'w:r');
}

interface InsertionAnchor {
  parent: Element;
  before: Element | null;
}

/** The position just before `child`. Comment markers must be siblings of runs, so the run is split
 *  there if needed. Nodes are moved, never rebuilt, so tabs, images and field codes survive. */
function splitRunBeforeNode(doc: Document, child: Element): InsertionAnchor {
  const run = runOf(child);
  if (!run || child.parentNode !== (run as unknown as Node)) {
    // Not a direct run child (malformed input) — the node itself is the best
    // position available, rather than guessing at a split.
    return { parent: child.parentNode as unknown as Element, before: child };
  }
  const parent = run.parentNode as unknown as Element;
  let hasContentBefore = false;
  for (let sib = child.previousSibling; sib; sib = sib.previousSibling) {
    if (sib.nodeType === 1 && (sib as unknown as Element).tagName !== 'w:rPr') {
      hasContentBefore = true;
      break;
    }
  }
  if (!hasContentBefore) return { parent, before: run };

  const newRun = doc.createElement('w:r');
  copyAttributes(run, newRun);
  const rPr = elementChildren(run).find((el) => el.tagName === 'w:rPr');
  if (rPr) newRun.appendChild(rPr.cloneNode(true) as unknown as Element);
  let cur: Node | null = child as unknown as Node;
  while (cur) {
    const next: Node | null = cur.nextSibling;
    newRun.appendChild(cur as unknown as Element);
    cur = next;
  }
  parent.insertBefore(newRun as unknown as Node, (run.nextSibling as unknown as Node) ?? null);
  return { parent, before: newRun };
}

/** The original node keeps the text before the cut, so earlier offsets stay valid: that is why the end
 *  marker is placed before the start marker. */
function cutTextNode(doc: Document, textEl: Element, offset: number): Element {
  const text = textEl.textContent ?? '';
  const tail = doc.createElement('w:t');
  tail.setAttribute('xml:space', 'preserve');
  tail.textContent = text.slice(offset);
  textEl.textContent = text.slice(0, offset);
  textEl.setAttribute('xml:space', 'preserve');
  textEl.parentNode!.insertBefore(tail as unknown as Node, (textEl.nextSibling as unknown as Node) ?? null);
  return tail;
}

/** The marker position for character `offset` (`before` null means append). */
function anchorForOffset(doc: Document, leaves: WriteLeaf[], offset: number): InsertionAnchor {
  const idx = leaves.findIndex((l) => offset >= l.start && offset < l.end);
  if (idx === -1) {
    // The offset is the end of the text.
    const last = leaves[leaves.length - 1];
    if (!last) throw new Error('docx-comments: no leaves to anchor an insertion against');
    if (last.kind === 'parabreak') return { parent: last.paragraph, before: null };
    const node = last.kind === 'text' ? last.textEl : last.node;
    const run = runOf(node) ?? node;
    return { parent: run.parentNode as unknown as Element, before: (run.nextSibling as unknown as Element) ?? null };
  }
  const leaf = leaves[idx];
  if (leaf.kind === 'parabreak') {
    // The only reachable offset here is leaf.start (leaf.end = start + 1) —
    // "immediately after the last real content of the paragraph that just
    // closed, before the implicit paragraph break".
    return { parent: leaf.paragraph, before: null };
  }
  if (leaf.kind === 'atom') return splitRunBeforeNode(doc, leaf.node);
  const offsetInText = offset - leaf.start;
  if (offsetInText === 0) return splitRunBeforeNode(doc, leaf.textEl);
  return splitRunBeforeNode(doc, cutTextNode(doc, leaf.textEl, offsetInText));
}

function buildCommentReferenceRun(doc: Document, id: string): Element {
  const refRun = doc.createElement('w:r');
  const rPr = doc.createElement('w:rPr');
  const rStyle = doc.createElement('w:rStyle');
  rStyle.setAttribute('w:val', 'CommentReference');
  rPr.appendChild(rStyle);
  refRun.appendChild(rPr);
  const ref = doc.createElement('w:commentReference');
  ref.setAttribute('w:id', id);
  refRun.appendChild(ref);
  return refRun;
}

/** Range start, range end, then the reference run right after the end. The end goes first, so the
 *  leaf offsets the start placement uses are still true. */
function insertCommentRangeMarkers(doc: Document, leaves: WriteLeaf[], start: number, end: number, id: string): void {
  const startMarker = doc.createElement('w:commentRangeStart');
  startMarker.setAttribute('w:id', id);
  const endMarker = doc.createElement('w:commentRangeEnd');
  endMarker.setAttribute('w:id', id);
  const refRun = buildCommentReferenceRun(doc, id);

  const endAnchor = anchorForOffset(doc, leaves, end);
  endAnchor.parent.insertBefore(endMarker as unknown as Node, endAnchor.before as unknown as Node);
  (endMarker.parentNode as unknown as Element).insertBefore(
    refRun as unknown as Node,
    (endMarker.nextSibling as unknown as Node) ?? null
  );
  const startAnchor = anchorForOffset(doc, leaves, start);
  startAnchor.parent.insertBefore(startMarker as unknown as Node, startAnchor.before as unknown as Node);
}

/** Removes a reference mark, and its run only when nothing but the run's properties would be left: the
 *  run can also hold the person's text, a tab, a drawing or a field. */
function removeReference(ref: Element): void {
  const run = nearestAncestor(ref, 'w:r');
  ref.parentNode?.removeChild(ref as unknown as Node);
  if (!run) return;
  const holdsMore = Array.from(run.childNodes as unknown as ArrayLike<Node>).some((n) =>
    n.nodeType === 1 ? (n as Element).tagName !== 'w:rPr' : !!n.textContent?.trim());
  if (!holdsMore) run.parentNode?.removeChild(run as unknown as Node);
}

/** False, removing nothing, unless all three pieces are there: a half-missing range is not guessed at. */
function removeCommentRangeAndReference(doc: Document, id: string, tolerateMissing = false): boolean {
  const start = findByAttr(doc, 'w:commentRangeStart', 'w:id', id);
  const end = findByAttr(doc, 'w:commentRangeEnd', 'w:id', id);
  const ref = findByAttr(doc, 'w:commentReference', 'w:id', id);
  // `tolerateMissing` (the deletes): remove whichever of the three exist instead of refusing.
  if (!tolerateMissing && (!start || !end || !ref)) return false;
  if (tolerateMissing) {
    if (!start && !end && !ref) return false;
    for (const el of [start, end]) el?.parentNode?.removeChild(el as unknown as Node);
    if (ref) removeReference(ref);
    return true;
  }
  if (!start || !end || !ref) return false;
  (start.parentNode as unknown as Element)?.removeChild(start as unknown as Node);
  (end.parentNode as unknown as Element)?.removeChild(end as unknown as Node);
  removeReference(ref);
  return true;
}

// ---- Edit and delete ----

/** Every part that can carry comment marks: the body, notes, headers and footers. */
function markPartNames(zip: JSZip, relsXml: string | null): string[] {
  const names = new Set(['word/document.xml']);
  for (const name of Object.keys(zip.files)) {
    if (/^word\/(footnotes|endnotes|header[^/]*|footer[^/]*)\.xml$/.test(name)) names.add(name);
  }
  // A part under another name is found through its relationship.
  for (const rel of relsXml === null ? [] : elementsByTag(parseXml(relsXml), 'Relationship')) {
    const target = rel.getAttribute('Target');
    if (!target || !/\/(footnotes|endnotes|header|footer)$/.test(rel.getAttribute('Type') ?? '')) continue;
    const name = target.startsWith('/') ? target.slice(1) : path.posix.join('word', target);
    if (zip.file(name)) names.add(name);
  }
  return [...names];
}

const MARK_TAGS = ['w:commentRangeStart', 'w:commentRangeEnd', 'w:commentReference'];
const holdsMark = (xml: string, ids: string[]): boolean =>
  ids.some((id) => MARK_TAGS.some((tag) => countAttrOccurrences(xml, tag, 'w:id', id) !== 0));

/** Removes every mark of `ids` from every part. A part holding none keeps its original bytes. */
async function removeMarksEverywhere(archive: LoadedArchive, ids: string[]): Promise<DocxWriteError | null> {
  const strip = (doc: Document): boolean => {
    let removed = false;
    for (const id of ids) while (removeCommentRangeAndReference(doc, id, true)) removed = true;
    return removed;
  };
  if (strip(archive.documentDoc)) archive.documentChanged = true;
  try {
    for (const name of markPartNames(archive.zip, archive.relsXmlOriginal)) {
      if (name === 'word/document.xml') continue;
      const xml = await readPartBounded(archive.zip, name);
      if (xml === null || !holdsMark(xml, ids)) continue;
      const doc = parseXml(xml);
      if (strip(doc)) writePart(archive.zip, name, true, doc, xml);
    }
  } catch (e) {
    return e instanceof BoundedReadError ? e.error : 'invalid-docx';
  }
  return null;
}

/** Only the paragraphs are replaced: id, author and date stay. The `w14:paraId` is kept because the
 *  other comment parts are keyed on it. */
function replaceCommentParagraphText(commentsDoc: Document, commentEl: Element, text: string): void {
  const paras = elementsByTag(commentEl as unknown as Document, 'w:p');
  // WHY: keep the LAST paragraph's id, the one commentsExtended.xml points at.
  const paraId = paras[paras.length - 1]?.getAttribute('w14:paraId') ?? null;
  for (const p of paras) {
    (p.parentNode as unknown as Element)?.removeChild(p as unknown as Node);
  }
  // WHY: the read path joins paragraphs with a newline, so write one
  // paragraph per line to keep an edited multi-paragraph comment's structure.
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const pEl = commentsDoc.createElement('w:p');
    // WHY: the id goes on the LAST new paragraph, because that is the one the
    // read side looks at; on the first, a multi-line edit lost its replies/resolved link.
    if (paraId && i === lines.length - 1) {
      ensureW14NamespaceDeclared(commentsDoc);
      pEl.setAttribute('w14:paraId', paraId);
    }
    const rEl = commentsDoc.createElement('w:r');
    const tEl = commentsDoc.createElement('w:t');
    tEl.setAttribute('xml:space', 'preserve');
    tEl.textContent = line;
    rEl.appendChild(tEl);
    pEl.appendChild(rEl);
    commentEl.appendChild(pEl);
  });
}

function buildExtendedMap(extendedDoc: Document): Map<string, ExtendedInfo> {
  const map = new Map<string, ExtendedInfo>();
  for (const el of elementsByTag(extendedDoc, 'w15:commentEx')) {
    const paraId = el.getAttribute('w15:paraId');
    if (paraId) map.set(paraId, { done: el.getAttribute('w15:done') === '1', paraIdParent: el.getAttribute('w15:paraIdParent') });
  }
  return map;
}

/** A root's replies in file order, which is what reply ordinals count. */
function collectReplyEntries(archive: LoadedArchive, rootParaId: string): Element[] {
  const extended = buildExtendedMap(archive.extendedDoc);
  const out: Element[] = [];
  for (const el of elementsByTag(archive.commentsDoc, 'w:comment')) {
    const paraId = commentParaIdOf(el);
    if (!paraId || paraId === rootParaId) continue;
    if (resolveRootParaId(paraId, extended) === rootParaId) out.push(el);
  }
  return out;
}

function removeElement(el: Element): void {
  (el.parentNode as unknown as Element)?.removeChild(el as unknown as Node);
}

function removeExtendedEntry(extendedDoc: Document, paraId: string): void {
  const el = findByAttr(extendedDoc, 'w15:commentEx', 'w15:paraId', paraId);
  if (el) removeElement(el);
}

/** The extensible entry is found through the durable id on the ids entry, so read that first. */
function removeCommentExtensionEntries(archive: LoadedArchive, paraId: string): void {
  let durableId: string | null = null;
  if (archive.commentsIdsDoc) {
    const el = findByAttr(archive.commentsIdsDoc, 'w16cid:commentId', 'w16cid:paraId', paraId);
    if (el) {
      durableId = el.getAttribute('w16cid:durableId');
      removeElement(el);
      archive.commentsIdsChanged = true;
    }
  }
  if (durableId && archive.commentsExtensibleDoc) {
    const el = findByAttr(archive.commentsExtensibleDoc, 'w16cex:commentExtensible', 'w16cex:durableId', durableId);
    if (el) {
      removeElement(el);
      archive.commentsExtensibleChanged = true;
    }
  }
}

function countAttrOccurrences(xml: string, tag: string, attr: string, value: string): number {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // XML allows either quote style.
  const re = new RegExp(`<${tag}\\b[^>]*\\b${attr}=(["'])${escaped}\\1`, 'g');
  return (xml.match(re) ?? []).length;
}

/** Security: every read is bounded by real inflated bytes, so a crafted file cannot freeze the app. */
class BoundedReadError extends Error {
  constructor(readonly error: DocxReadError) {
    super(error);
  }
}

/** Reads one named part as text, bounded by real inflated bytes. `null` when
 *  the part does not exist. Throws `BoundedReadError` on overflow/corruption. */
async function readPartBounded(zip: JSZip, name: string): Promise<string | null> {
  const file = zip.file(name);
  if (!file) return null;
  const result = await decompressBounded(file);
  if (!result.ok) throw new BoundedReadError(mapDecompressError(result.error));
  return result.text;
}

async function loadArchiveForWrite(
  bytes: Buffer
): Promise<{ ok: true; archive: LoadedArchive } | { ok: false; error: DocxWriteError }> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    return { ok: false, error: 'invalid-docx' };
  }
  const documentFile = zip.file('word/document.xml');
  const contentTypesFile = zip.file('[Content_Types].xml');
  if (!documentFile || !contentTypesFile) return { ok: false, error: 'missing-document-part' };

  const sizeCheck = checkNamedEntriesWithinCeiling(zip, [
    'word/document.xml',
    'word/comments.xml',
    'word/commentsExtended.xml',
    '[Content_Types].xml',
    'word/_rels/document.xml.rels',
    'word/commentsIds.xml',
    'word/commentsExtensible.xml',
  ]);
  if (!sizeCheck.ok) return { ok: false, error: sizeCheck.error };

  // Sequential (not Promise.all) so an oversized part stops the work before
  // the later parts are inflated too.
  let documentXml: string | null;
  let contentTypesXml: string | null;
  let commentsXml: string | null;
  let extendedXml: string | null;
  let relsXml: string | null;
  let commentsIdsXml: string | null;
  let commentsExtensibleXml: string | null;
  try {
    documentXml = await readPartBounded(zip, 'word/document.xml');
    contentTypesXml = await readPartBounded(zip, '[Content_Types].xml');
    commentsXml = await readPartBounded(zip, 'word/comments.xml');
    extendedXml = await readPartBounded(zip, 'word/commentsExtended.xml');
    relsXml = await readPartBounded(zip, 'word/_rels/document.xml.rels');
    commentsIdsXml = await readPartBounded(zip, 'word/commentsIds.xml');
    commentsExtensibleXml = await readPartBounded(zip, 'word/commentsExtensible.xml');
  } catch (e) {
    if (e instanceof BoundedReadError) return { ok: false, error: e.error };
    return { ok: false, error: 'invalid-docx' };
  }
  // Both were confirmed present above; narrow the types.
  if (documentXml === null || contentTypesXml === null) return { ok: false, error: 'missing-document-part' };

  const archive: LoadedArchive = {
    zip,
    documentDoc: parseXml(documentXml),
    documentXmlOriginal: documentXml,
    documentChanged: false,
    commentsDoc: parseXml(commentsXml ?? EMPTY_COMMENTS_XML),
    commentsIsNew: commentsXml === null,
    commentsTouched: commentsXml !== null,
    commentsXmlOriginal: commentsXml,
    commentsChanged: false,
    extendedDoc: parseXml(extendedXml ?? EMPTY_EXTENDED_XML),
    extendedIsNew: extendedXml === null,
    extendedTouched: extendedXml !== null,
    extendedXmlOriginal: extendedXml,
    extendedChanged: false,
    contentTypesDoc: parseXml(contentTypesXml),
    contentTypesXmlOriginal: contentTypesXml,
    contentTypesChanged: false,
    relsDoc: parseXml(relsXml ?? EMPTY_RELS_XML),
    relsXmlOriginal: relsXml,
    relsTouched: relsXml !== null,
    relsChanged: false,
    commentsIdsDoc: commentsIdsXml !== null ? parseXml(commentsIdsXml) : null,
    commentsIdsXmlOriginal: commentsIdsXml,
    commentsIdsChanged: false,
    commentsExtensibleDoc: commentsExtensibleXml !== null ? parseXml(commentsExtensibleXml) : null,
    commentsExtensibleXmlOriginal: commentsExtensibleXml,
    commentsExtensibleChanged: false,
  };
  return { ok: true, archive };
}

async function serializeArchive(archive: LoadedArchive): Promise<Buffer> {
  writePart(archive.zip, 'word/document.xml', archive.documentChanged, archive.documentDoc, archive.documentXmlOriginal);
  if (archive.commentsTouched) {
    writePart(archive.zip, 'word/comments.xml', archive.commentsChanged, archive.commentsDoc, archive.commentsXmlOriginal);
  }
  if (archive.extendedTouched) {
    writePart(archive.zip, 'word/commentsExtended.xml', archive.extendedChanged, archive.extendedDoc, archive.extendedXmlOriginal);
  }
  writePart(archive.zip, '[Content_Types].xml', archive.contentTypesChanged, archive.contentTypesDoc, archive.contentTypesXmlOriginal);
  if (archive.relsTouched) {
    writePart(archive.zip, 'word/_rels/document.xml.rels', archive.relsChanged, archive.relsDoc, archive.relsXmlOriginal);
  }
  if (archive.commentsIdsDoc) {
    writePart(archive.zip, 'word/commentsIds.xml', archive.commentsIdsChanged, archive.commentsIdsDoc, archive.commentsIdsXmlOriginal);
  }
  if (archive.commentsExtensibleDoc) {
    writePart(
      archive.zip,
      'word/commentsExtensible.xml',
      archive.commentsExtensibleChanged,
      archive.commentsExtensibleDoc,
      archive.commentsExtensibleXmlOriginal
    );
  }
  // DEFLATE, not JSZip's default STORE, which grew a 6 KB file to 3 MB. Untouched parts keep their
  // original compressed bytes.
  return archive.zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// ---- In-memory mutations: bytes in, bytes out ----

async function mutateAddComment(
  currentBytes: Buffer,
  args: { selector: CommentSelector; text: string; author: CommentAuthor }
): Promise<{ ok: true; bytes: Buffer; id: string; text: string } | { ok: false; error: DocxWriteError }> {
  if (args.selector.kind !== 'text') return { ok: false, error: 'invalid-selector' };
  // Illegal XML characters (they arrive by paste) are dropped rather than refused. The stripped text is
  // both written and returned.
  const text = stripIllegalXmlChars(args.text);
  const loaded = await loadArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;

  const { fullText, leaves } = walkDocument(archive.documentDoc, { collectLeaves: true });
  const resolved = resolveSelector(fullText, args.selector.selector);
  if (resolved === 'detached') return { ok: false, error: 'selector-not-found' };

  const newId = maxExistingCommentId(archive.commentsDoc) + 1;
  const paraId = generateParaId(collectAllParaIds(archive));

  if (archive.commentsIsNew) ensureCommentsPart(archive);
  insertCommentRangeMarkers(archive.documentDoc, leaves!, resolved.start, resolved.end, String(newId));
  archive.documentChanged = true;
  appendCommentEntry(archive.commentsDoc, {
    id: newId,
    author: displayNameFor(args.author),
    date: new Date().toISOString(),
    paraId,
    text,
  });
  archive.commentsChanged = true;
  recordCommentExtensionParts(archive, paraId);

  const bytes = await serializeArchive(archive);
  return { ok: true, bytes, id: `w-${newId}`, text };
}

function nextReplyOrdinal(archive: LoadedArchive, targetParaId: string): number {
  return collectReplyEntries(archive, targetParaId).length + 1;
}

async function mutateReplyToComment(
  currentBytes: Buffer,
  args: { id: string; text: string; author: CommentAuthor }
): Promise<{ ok: true; bytes: Buffer; reply: CommentReply } | { ok: false; error: DocxWriteError }> {
  // WHY strip rather than refuse: same as Add — see its own comment there.
  const text = stripIllegalXmlChars(args.text);
  const rawId = stripWPrefix(args.id);
  if (rawId === null) return { ok: false, error: 'comment-not-found' };
  const loaded = await loadArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;

  const targetParaId = findCommentParaId(archive.commentsDoc, rawId);
  if (targetParaId === null) return { ok: false, error: 'comment-not-found' };

  // The reply's id depends on the file as it is now, before this reply is appended.
  const ordinal = nextReplyOrdinal(archive, targetParaId);
  const createdAtIso = new Date().toISOString();

  const newId = maxExistingCommentId(archive.commentsDoc) + 1;
  const paraId = generateParaId(collectAllParaIds(archive));
  appendCommentEntry(archive.commentsDoc, {
    id: newId,
    author: displayNameFor(args.author),
    date: createdAtIso,
    paraId,
    text,
  });
  archive.commentsChanged = true;

  if (archive.extendedIsNew) ensureExtendedPart(archive);
  upsertExtendedEntry(archive.extendedDoc, paraId, { done: false, paraIdParent: targetParaId });
  archive.extendedChanged = true;
  recordCommentExtensionParts(archive, paraId);

  const bytes = await serializeArchive(archive);
  const reply: CommentReply = {
    id: `w-${rawId}-r${ordinal}`,
    author: args.author,
    text,
    createdAt: parseDate(createdAtIso),
  };
  return { ok: true, bytes, reply };
}

async function mutateSetResolved(
  currentBytes: Buffer,
  args: { id: string },
  done: boolean
): Promise<{ ok: true; bytes: Buffer } | { ok: false; error: DocxWriteError }> {
  const rawId = stripWPrefix(args.id);
  if (rawId === null) return { ok: false, error: 'comment-not-found' };
  const loaded = await loadArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;

  const targetParaId = findCommentParaId(archive.commentsDoc, rawId);
  if (targetParaId === null) return { ok: false, error: 'comment-not-found' };

  if (archive.extendedIsNew) ensureExtendedPart(archive);
  upsertExtendedEntry(archive.extendedDoc, targetParaId, { done });
  archive.extendedChanged = true;

  const bytes = await serializeArchive(archive);
  return { ok: true, bytes };
}

async function mutateMoveComment(
  currentBytes: Buffer,
  args: { id: string; newSelector: CommentSelector }
): Promise<{ ok: true; bytes: Buffer } | { ok: false; error: DocxWriteError }> {
  if (args.newSelector.kind !== 'text') return { ok: false, error: 'invalid-selector' };
  const rawId = stripWPrefix(args.id);
  if (rawId === null) return { ok: false, error: 'comment-not-found' };
  const loaded = await loadArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;

  if (!findCommentParaId(archive.commentsDoc, rawId)) return { ok: false, error: 'comment-not-found' };
  if (!removeCommentRangeAndReference(archive.documentDoc, rawId)) return { ok: false, error: 'comment-not-found' };
  archive.documentChanged = true;

  // On `selector-not-found` the in-memory copy is discarded, so the file keeps the old range.
  const { fullText, leaves } = walkDocument(archive.documentDoc, { collectLeaves: true });
  const resolved = resolveSelector(fullText, args.newSelector.selector);
  if (resolved === 'detached') return { ok: false, error: 'selector-not-found' };

  insertCommentRangeMarkers(archive.documentDoc, leaves!, resolved.start, resolved.end, rawId);

  const bytes = await serializeArchive(archive);
  return { ok: true, bytes };
}

/** The anchor does not move, so document.xml is untouched. */
async function mutateEditComment(
  currentBytes: Buffer,
  args: { id: string; text: string }
): Promise<{ ok: true; bytes: Buffer; text: string } | { ok: false; error: DocxWriteError }> {
  const text = stripIllegalXmlChars(args.text);
  const rawId = stripWPrefix(args.id);
  if (rawId === null) return { ok: false, error: 'comment-not-found' };
  const loaded = await loadArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;
  const commentEl = findByAttr(archive.commentsDoc, 'w:comment', 'w:id', rawId);
  if (!commentEl) return { ok: false, error: 'comment-not-found' };
  replaceCommentParagraphText(archive.commentsDoc, commentEl, text);
  archive.commentsChanged = true;
  const bytes = await serializeArchive(archive);
  return { ok: true, bytes, text };
}

/** Edit build: `id` names the THREAD's root (matches every other
 *  reply/resolve/reopen/move call shape); `replyId` (`w-{id}-r{n}`, its
 *  ordinal read via `replyOrdinalFromId`) selects which reply within it. */
async function mutateEditReply(
  currentBytes: Buffer,
  args: { id: string; replyId: string; text: string }
): Promise<{ ok: true; bytes: Buffer; reply: CommentReply } | { ok: false; error: DocxWriteError }> {
  const text = stripIllegalXmlChars(args.text);
  const rawRootId = stripWPrefix(args.id);
  const ordinal = replyOrdinalFromId(args.replyId);
  if (rawRootId === null || ordinal === null) return { ok: false, error: 'comment-not-found' };
  const loaded = await loadArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;
  const rootParaId = findCommentParaId(archive.commentsDoc, rawRootId);
  if (rootParaId === null) return { ok: false, error: 'comment-not-found' };
  const target = collectReplyEntries(archive, rootParaId)[ordinal - 1];
  if (!target) return { ok: false, error: 'comment-not-found' };
  const author = target.getAttribute('w:author') ?? '';
  const date = target.getAttribute('w:date') ?? '';
  replaceCommentParagraphText(archive.commentsDoc, target, text);
  archive.commentsChanged = true;
  const bytes = await serializeArchive(archive);
  return { ok: true, bytes, reply: { id: args.replyId, author: personAuthor(author), text, createdAt: parseDate(date) } };
}

/** Deleting a thread's first comment deletes the whole thread. */
async function mutateDeleteThread(
  currentBytes: Buffer,
  args: { id: string }
): Promise<{ ok: true; bytes: Buffer } | { ok: false; error: DocxWriteError }> {
  const rawId = stripWPrefix(args.id);
  if (rawId === null) return { ok: false, error: 'comment-not-found' };
  const loaded = await loadArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;
  const rootEl = findByAttr(archive.commentsDoc, 'w:comment', 'w:id', rawId);
  if (!rootEl) return { ok: false, error: 'comment-not-found' };
  const rootParaId = commentParaIdOf(rootEl);
  if (!rootParaId) return { ok: false, error: 'comment-not-found' };

  const replies = collectReplyEntries(archive, rootParaId);
  // Replies written by Word have marks of their own. A mark left behind, in any part, makes Word call the
  // file damaged. A comment whose range an edit already removed is still deletable.
  const replyIds = replies.map((el) => el.getAttribute('w:id')).filter((v): v is string => v !== null);
  const failed = await removeMarksEverywhere(archive, [rawId, ...replyIds]);
  if (failed) return { ok: false, error: failed };

  for (const replyEl of replies) {
    const paraId = commentParaIdOf(replyEl);
    removeElement(replyEl);
    if (paraId) {
      removeExtendedEntry(archive.extendedDoc, paraId);
      removeCommentExtensionEntries(archive, paraId);
    }
  }
  removeElement(rootEl);
  removeExtendedEntry(archive.extendedDoc, rootParaId);
  removeCommentExtensionEntries(archive, rootParaId);
  archive.commentsChanged = true;
  archive.extendedChanged = true;

  const bytes = await serializeArchive(archive);
  return { ok: true, bytes };
}

/** Removes one reply: its `<w:comment>`, its extension entries and, for a reply Word wrote, its own
 *  marks. A reply made here has none. The root and other replies are untouched. */
async function mutateDeleteReply(
  currentBytes: Buffer,
  args: { id: string; replyId: string }
): Promise<{ ok: true; bytes: Buffer } | { ok: false; error: DocxWriteError }> {
  const rawRootId = stripWPrefix(args.id);
  const ordinal = replyOrdinalFromId(args.replyId);
  if (rawRootId === null || ordinal === null) return { ok: false, error: 'comment-not-found' };
  const loaded = await loadArchiveForWrite(currentBytes);
  if (!loaded.ok) return loaded;
  const { archive } = loaded;
  const rootParaId = findCommentParaId(archive.commentsDoc, rawRootId);
  if (rootParaId === null) return { ok: false, error: 'comment-not-found' };
  const target = collectReplyEntries(archive, rootParaId)[ordinal - 1];
  if (!target) return { ok: false, error: 'comment-not-found' };
  const paraId = commentParaIdOf(target);
  // A reply written by Word has marks of its own; left behind they make Word call the file damaged.
  const replyRawId = target.getAttribute('w:id');
  const failed = replyRawId === null ? null : await removeMarksEverywhere(archive, [replyRawId]);
  if (failed) return { ok: false, error: failed };
  removeElement(target);
  archive.commentsChanged = true;
  if (paraId) {
    removeExtendedEntry(archive.extendedDoc, paraId);
    archive.extendedChanged = true;
    removeCommentExtensionEntries(archive, paraId);
  }
  const bytes = await serializeArchive(archive);
  return { ok: true, bytes };
}

// ---- Write, verify, roll back (write-pipeline.ts) ----

// Exported so a test can locate a specific write's backup file directly
// (via write-pipeline.ts's `backupPathFor`) rather than guessing its path.
export const DOCX_BACKUP_SUFFIX = '.docx.bak';

type MutateFn<Extra extends Record<string, unknown>> = (
  currentBytes: Buffer
) => Promise<({ ok: true; bytes: Buffer } & Extra) | { ok: false; error: DocxWriteError }>;

/** Exported so a test can force a failed `verify` and check the rollback. */
export async function writeDocxMutation<Extra extends Record<string, unknown>>(
  absolutePath: string,
  mutate: MutateFn<Extra>,
  verify: (newBytes: Buffer, extra: Extra, originalBytes: Buffer) => Promise<boolean>
): Promise<({ ok: true } & Extra) | { ok: false; error: DocxWriteError }> {
  const result = await writeFileMutation<Extra, { ok: false; error: DocxWriteError }>(
    absolutePath,
    DOCX_BACKUP_SUFFIX,
    mutate,
    verify
  );
  return result as ({ ok: true } & Extra) | { ok: false; error: DocxWriteError };
}

/** Every `r:id` in document.xml resolves, and every comments part present has a content-type override.
 *  Ids already broken before this write are not held against it. */
async function collectDanglingRIds(bytes: Buffer): Promise<Set<string>> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    return new Set();
  }
  let documentXml: string | null;
  let relsXml: string | null;
  try {
    documentXml = await readPartBounded(zip, 'word/document.xml');
    relsXml = await readPartBounded(zip, 'word/_rels/document.xml.rels');
  } catch {
    return new Set();
  }
  if (documentXml === null) return new Set();
  const relIds = new Set<string>();
  if (relsXml) {
    for (const el of elementsByTag(parseXml(relsXml), 'Relationship')) {
      const id = el.getAttribute('Id');
      if (id) relIds.add(id);
    }
  }
  const dangling = new Set<string>();
  for (const ref of documentXml.match(/r:id="[^"]*"/g) ?? []) {
    const id = ref.slice('r:id="'.length, -1);
    if (!relIds.has(id)) dangling.add(id);
  }
  return dangling;
}

async function verifyOoxmlWiring(bytes: Buffer, originalBytes: Buffer): Promise<boolean> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    return false;
  }
  let documentXml: string | null;
  let contentTypesXml: string | null;
  let relsXml: string | null;
  try {
    documentXml = await readPartBounded(zip, 'word/document.xml');
    contentTypesXml = await readPartBounded(zip, '[Content_Types].xml');
    relsXml = await readPartBounded(zip, 'word/_rels/document.xml.rels');
  } catch {
    return false; // too large / corrupt: fail verification, which rolls back
  }
  if (documentXml === null || contentTypesXml === null) return false;

  const relIds = new Set<string>();
  if (relsXml) {
    for (const el of elementsByTag(parseXml(relsXml), 'Relationship')) {
      const id = el.getAttribute('Id');
      if (id) relIds.add(id);
    }
  }
  const preExistingDangling = await collectDanglingRIds(originalBytes);
  const referenced = documentXml.match(/r:id="[^"]*"/g) ?? [];
  for (const ref of referenced) {
    const id = ref.slice('r:id="'.length, -1);
    if (!relIds.has(id) && !preExistingDangling.has(id)) return false;
  }

  const contentTypesDoc = parseXml(contentTypesXml);
  const overrides = new Set(elementsByTag(contentTypesDoc, 'Override').map((el) => el.getAttribute('PartName')));
  if (zip.file('word/comments.xml') && !overrides.has('/word/comments.xml')) return false;
  if (zip.file('word/commentsExtended.xml') && !overrides.has('/word/commentsExtended.xml')) return false;
  return true;
}

// ---- The public operations. `path` is the caller's own, used to re-read during verify ----

/** One write: apply `mutate`, then check the package wiring and re-read; a failure rolls back. */
function docxWrite<Extra extends Record<string, unknown>>(
  args: { absolutePath: string; path: string },
  mutate: MutateFn<Extra>,
  check: (comments: PersistedComment[], extra: Extra, newBytes: Buffer, originalBytes: Buffer) => boolean | Promise<boolean>
): Promise<({ ok: true } & Extra) | { ok: false; error: DocxWriteError }> {
  return writeDocxMutation<Extra>(args.absolutePath, mutate, async (newBytes, extra, originalBytes) => {
    if (!(await verifyOoxmlWiring(newBytes, originalBytes))) return false;
    const result = await readDocxComments(newBytes, args.path);
    return result.ok && check(result.comments, extra, newBytes, originalBytes);
  });
}

export async function addDocxComment(args: {
  absolutePath: string;
  path: string;
  selector: CommentSelector;
  text: string;
  author: CommentAuthor;
}): Promise<{ ok: true; id: string; text: string } | { ok: false; error: DocxWriteError }> {
  return docxWrite<{ id: string; text: string }>(args, (bytes) => mutateAddComment(bytes, args), (comments, extra) =>
    comments.find((c) => c.id === extra.id)?.text === extra.text);
}

export async function replyToDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
  text: string;
  author: CommentAuthor;
}): Promise<{ ok: true; reply: CommentReply } | { ok: false; error: DocxWriteError }> {
  return docxWrite<{ reply: CommentReply }>(args, (bytes) => mutateReplyToComment(bytes, args), (comments, extra) =>
    !!comments.find((c) => c.id === args.id)?.replies.some((r) => r.id === extra.reply.id && r.text === extra.reply.text));
}

/** `by` is not accepted: Word has nowhere to record who resolved. */
export async function resolveDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
}): Promise<{ ok: true } | { ok: false; error: DocxWriteError }> {
  return docxWrite<{}>(args, (bytes) => mutateSetResolved(bytes, args, true), (comments) => comments.find((c) => c.id === args.id)?.resolved === true);
}

export async function reopenDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
}): Promise<{ ok: true } | { ok: false; error: DocxWriteError }> {
  return docxWrite<{}>(args, (bytes) => mutateSetResolved(bytes, args, false), (comments) => comments.find((c) => c.id === args.id)?.resolved === false);
}

/** A move left exactly one start, end and reference marker, on the asked-for text. */
async function movedOnce(newBytes: Buffer, comments: PersistedComment[], args: { id: string; newSelector: CommentSelector }): Promise<boolean> {
  const rawId = stripWPrefix(args.id);
  if (rawId === null || args.newSelector.kind !== 'text') return false;

  // Counted in the XML: the reader cannot tell one range from two.
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(newBytes);
  } catch {
    return false;
  }
  let documentXml: string | null;
  try {
    documentXml = await readPartBounded(zip, 'word/document.xml');
  } catch {
    return false;
  }
  if (documentXml === null) return false;
  if (countAttrOccurrences(documentXml, 'w:commentRangeStart', 'w:id', rawId) !== 1) return false;
  if (countAttrOccurrences(documentXml, 'w:commentRangeEnd', 'w:id', rawId) !== 1) return false;
  if (countAttrOccurrences(documentXml, 'w:commentReference', 'w:id', rawId) !== 1) return false;
  const target = comments.find((c) => c.id === args.id);
  if (!target || target.selector.kind !== 'text') return false;
  return target.selector.selector.exact === args.newSelector.selector.exact;
}

export async function moveDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
  newSelector: CommentSelector;
}): Promise<{ ok: true } | { ok: false; error: DocxWriteError }> {
  return docxWrite<{}>(args, (bytes) => mutateMoveComment(bytes, args), (comments, _extra, newBytes) => movedOnce(newBytes, comments, args));
}

export async function editDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
  text: string;
}): Promise<{ ok: true; text: string } | { ok: false; error: DocxWriteError }> {
  return docxWrite<{ text: string }>(args, (bytes) => mutateEditComment(bytes, args), (comments, extra) => comments.find((c) => c.id === args.id)?.text === extra.text);
}

export async function editDocxReply(args: {
  absolutePath: string;
  path: string;
  id: string;
  replyId: string;
  text: string;
}): Promise<{ ok: true; reply: CommentReply } | { ok: false; error: DocxWriteError }> {
  return docxWrite<{ reply: CommentReply }>(args, (bytes) => mutateEditReply(bytes, args), (comments, extra) =>
    !!comments.find((c) => c.id === args.id)?.replies.some((r) => r.id === extra.reply.id && r.text === extra.reply.text));
}

/** No part holds a mark for any comment that this write removed, or for `alsoId`. */
async function noMarksLeft(newBytes: Buffer, originalBytes: Buffer, alsoId: string | null): Promise<boolean> {
  try {
    const zip = await JSZip.loadAsync(newBytes);
    const idsOf = async (archive: JSZip): Promise<string[]> => {
      const xml = await readPartBounded(archive, 'word/comments.xml');
      if (xml === null) return [];
      return elementsByTag(parseXml(xml), 'w:comment')
        .map((el) => el.getAttribute('w:id'))
        .filter((v): v is string => v !== null);
    };
    const stillThere = new Set(await idsOf(zip));
    const removed = (await idsOf(await JSZip.loadAsync(originalBytes))).filter((v) => !stillThere.has(v));
    if (alsoId !== null) removed.push(alsoId);
    for (const name of markPartNames(zip, await readPartBounded(zip, 'word/_rels/document.xml.rels'))) {
      const xml = await readPartBounded(zip, name);
      if (xml !== null && holdsMark(xml, removed)) return false;
    }
    return true;
  } catch {
    return false; // unreadable: fail the check, which rolls back
  }
}

export async function deleteDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
}): Promise<{ ok: true } | { ok: false; error: DocxWriteError }> {
  return docxWrite<{}>(args, (bytes) => mutateDeleteThread(bytes, args), async (comments, _extra, newBytes, originalBytes) => {
    const rawId = stripWPrefix(args.id);
    if (rawId === null || comments.some((c) => c.id === args.id)) return false;
    return noMarksLeft(newBytes, originalBytes, rawId);
  });
}

export async function deleteDocxReply(args: {
  absolutePath: string;
  path: string;
  id: string;
  replyId: string;
}): Promise<{ ok: true } | { ok: false; error: DocxWriteError }> {
  return docxWrite<{}>(args, (bytes) => mutateDeleteReply(bytes, args), async (comments, _extra, newBytes, originalBytes) => {
    const target = comments.find((c) => c.id === args.id);
    if (!target || target.replies.some((r) => r.id === args.replyId)) return false;
    return noMarksLeft(newBytes, originalBytes, null);
  });
}
