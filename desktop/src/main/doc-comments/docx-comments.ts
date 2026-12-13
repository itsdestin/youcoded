// Word (.docx) comment READING — T10 of the doc-comments build
// (docs/archive/specs/2026-09-26-doc-comments-build-design.md §3.2, §8 T10).
// Parses word/comments.xml + word/commentsExtended.xml (Word 2013+'s
// resolve/reply-thread part) into PersistedComment-shaped records, run in
// the Electron MAIN process — not the renderer, and not through mammoth.
//
// WHY main, not the renderer (§3.2, review 1 F1 — blocker): T8's native
// harness tools and T9's MCP pending-mutation queue must be able to read (and
// later mutate) a Word comment even when no renderer window has that file
// open at all — an assistant tool call is not scoped to an open tab. Electron's
// main process is a plain Node context with no DOM
// (`node -e "console.log(typeof DOMParser)"` prints `undefined` — verified
// against this repo's own Node at the time this was written), which is why
// this can't just reuse a browser `DOMParser` the way an earlier design draft
// assumed.
//
// XML LIBRARY CHOICE (T10's own "spike to confirm which" — §3.2 offered
// `@xmldom/xmldom` or `fast-xml-parser` as candidates): neither is used.
// `linkedom` is already a DIRECT dependency of desktop/package.json
// (src/main/harness/tools/web-fetch.ts already imports its `DOMParser`+
// `parseHTML` for Readability), and its `DOMParser().parseFromString(xml,
// 'text/xml')` handles namespaced OOXML tags/attributes (`w:comment`,
// `w:id`, `w15:paraIdParent`, …) correctly — confirmed empirically before
// writing this module. Using it means promoting only `jszip` to a direct
// dependency for this task, not two new packages.
//
// jszip promotion (review 2, F10): jszip was present only TRANSITIVELY
// (hoisted via mammoth's/exceljs's own dependency trees, `desktop/CLAUDE.md`
// `allowScripts`' own warning that "a dependency's own dependency tree is not
// a contract"). It is now a direct dependency of desktop/package.json,
// pinned to the exact version (3.10.1) already resolved in this worktree's
// node_modules — added by hand-editing package.json/package-lock.json rather
// than running `npm install` (which, tested against this exact package,
// silently re-resolved to a newer 3.10.2 from the registry — precisely the
// "resolved version changes underfoot" risk §8's own task notes for T10
// warn about — and per docs/PITFALLS.md's Worktrees section, `npm install`
// also writes `node_modules/.package-lock.json` IN PLACE through a shared
// hardlink). No node_modules write of any kind was needed since jszip@3.10.1
// was already present on disk; this is a metadata-only declaration.
import { randomBytes } from 'crypto';
import JSZip from 'jszip';
import { DOMParser } from 'linkedom';
import type {
  CommentAuthor,
  CommentReply,
  CommentSelector,
  PersistedComment,
} from '../../shared/doc-comments-types';
import { checkNamedEntriesWithinCeiling, decompressBounded } from './zip-size-guard';
import { resolveSelector } from '../../shared/doc-comments-anchor';
// T11 review (F1/F5): docx's own write pipeline is now a thin wrapper around
// this shared one — see the doc comment on `writeDocxMutation` below.
import { writeFileMutation } from './write-pipeline';
import { stripIllegalXmlChars } from './xml-text-safety';

// Not exported: nothing outside this module needs the error union by name
// (knip flags an exported type nothing ever imports as dead code — same
// convention doc-comments-store.ts's own `DocCommentsError` already uses).
// Callers only need the shape of `DocxReadResult`, which IS exported.
//
// 'archive-too-large' (implementation-review F2 — major): refused BEFORE any
// entry is decompressed, when word/document.xml, word/comments.xml, or
// word/commentsExtended.xml declares an implausibly large uncompressed size —
// see zip-size-guard.ts for why this check is possible cheaply and what it
// actually guards against.
type DocxReadError = 'invalid-docx' | 'missing-document-part' | 'archive-too-large';
export type DocxReadResult = { ok: true; comments: PersistedComment[] } | { ok: false; error: DocxReadError };

// Code review 2026-09-27, desktop F2: `decompressBounded`'s own
// `'decompress-failed'` (a genuinely broken/truncated stream, nothing to do
// with size) isn't a `DocxReadError` — it maps to the SAME code this module
// already uses for "this archive doesn't look valid" (`'invalid-docx'`,
// e.g. `missing-document-part`'s sibling case below), never to
// `'archive-too-large'`, which now means ONLY a genuine size overflow.
function mapDecompressError(error: 'archive-too-large' | 'decompress-failed'): DocxReadError {
  return error === 'archive-too-large' ? 'archive-too-large' : 'invalid-docx';
}

// ~32 chars, per §1.1's TextQuoteSelector doc comment ("~32 chars before,
// whitespace-collapsed"). A generous raw window is sliced first so
// `collapseWhitespace` never has to scan more than a few hundred characters
// even on a large document.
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

/** How many times `exact` (verbatim) appears in `fullText` strictly before
 *  `start` — §1.1's `occurrence`, "which match of exact this was, at
 *  creation time". T2's `resolveSelector` (src/shared/doc-comments-anchor.ts)
 *  does not actually consult this field when re-anchoring (it scores every
 *  remaining occurrence instead — see its own doc comment), so this value is
 *  informational/for-display, not load-bearing for anchoring correctness;
 *  it's still computed honestly rather than hardcoded to 0. */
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

/**
 * T11's write-path addition to T10's `walkDocument`: a leaf is one
 * contiguous span of `fullText` that came from a single DOM unit — a `<w:t>`
 * run's text, a single-character `w:tab`/`w:br`/`w:cr`, or the synthetic
 * paragraph-break `\n` a `</w:p>` contributes. Contiguous and gap-free by
 * construction (every character in `fullText` comes from exactly one leaf),
 * which is what lets `resolveSelector`'s character OFFSETS be translated
 * back into an exact DOM insertion point for `AddComment`/`MoveComment`
 * (§3.3) — something T10's read-only `ranges` map never needed, since the
 * read path only ever looks up an id Word ALREADY marked, never inserts one.
 *
 * WHY a leaf keeps its own `<w:t>`/`<w:tab>`/`<w:br>` NODE and never a cached
 * `<w:r>` (2026-09-28 PR review): a run commonly holds several content
 * children (`<w:tab/><w:t>…</w:t>`, `<w:t>…</w:t><w:br/><w:t>…</w:t>`). The
 * old code cached each leaf's run, rebuilt a split run from only the one
 * `<w:t>` being cut — silently deleting every tab, break, image and second
 * text node in it — and then reused cached runs that the split had already
 * removed from the tree (a crash). Splitting now MOVES the real child nodes
 * into the new run (`splitRunBeforeNode`), so a leaf's node is always still
 * in the document and its current run is simply its nearest `<w:r>`
 * ancestor, looked up at the moment it's needed (`runOf`).
 */
type WriteLeaf =
  | { kind: 'text'; start: number; end: number; textEl: Element }
  | { kind: 'atom'; start: number; end: number; node: Element }
  | { kind: 'parabreak'; start: number; end: number; paragraph: Element };

/** Walks up from `el` (inclusive) for the nearest ancestor with `tagName`,
 *  or `null` if none exists before the document root. Used to find a
 *  `<w:t>`'s owning `<w:r>` — comment range markers are always inserted as
 *  RUN siblings, never inside a run's own children. */
function nearestAncestor(el: Element, tagName: string): Element | null {
  let cur: Element | null = el;
  while (cur) {
    if (cur.tagName === tagName) return cur;
    cur = cur.parentNode as unknown as Element | null;
  }
  return null;
}

/**
 * Walks `<w:body>` in document order, building the same kind of flat text a
 * text-only viewer would render (§3.2: "Word's own range becomes the anchor
 * text, matched against mammoth's rendered HTML the same way findQuote/
 * resolveSelector matches anything else") — but read straight from
 * document.xml's own markup, never mammoth. Mammoth needs a browser
 * `DOMParser` (`mammoth/mammoth.browser`, used only for the reading VIEW in
 * `DocxView.tsx`) and only runs in the renderer; this main-process module
 * has no access to its rendered HTML and doesn't need it — `w:commentRangeStart`
 * /`End` already mark exactly which run text a comment covers, straight off
 * the same document.xml this walk reads.
 *
 * `w:commentRangeStart`/`End` are recorded by their `w:id` (never
 * `w15:paraId` — that identifier only exists on `<w:p>` elements inside
 * comments.xml, and only commentsExtended.xml's `w15:commentEx` entries key
 * off it).
 *
 * F3 (implementation review, major): this walk is ITERATIVE, with an
 * explicit stack, rather than a recursive `visit()` call per element (the
 * original shape). A recursive walk's call-stack depth grows with the DOM's
 * NESTING depth, not its byte size — a document.xml that nests an element
 * (e.g. `w:sdt`/`w:sdtContent`) thousands of levels deep costs only ~20
 * bytes per level, so it can sit comfortably under zip-size-guard.ts's F2
 * byte-size ceiling while still being deep enough to overflow a recursive
 * call stack. F2's ceiling therefore does NOT bound recursion depth — it
 * bounds total bytes read, and by extension the total amount of synchronous
 * WORK this walk does (each element is visited once, so total work is
 * linear in element count, which the byte ceiling does cap). Depth itself
 * needed a structural fix, not a bigger or smarter limit: an explicit stack
 * lives on the heap, so it has no call-stack ceiling to hit regardless of
 * how deep the document nests — F2's size ceiling remains what bounds how
 * much synchronous work one call to this function can demand.
 */
/**
 * `collectLeaves` (T11, write path only): also build the `WriteLeaf[]` array
 * above, in the SAME single pass that builds `fullText` — never a second,
 * separately-maintained walk that could disagree with this one about what
 * `fullText` actually contains. Left `undefined` by every T10 read-path call
 * (unchanged behaviour, unchanged return shape for existing callers/tests).
 */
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
      // WHY the parent check (2026-09-28 PR review): `<w:tab>` also names a
      // tab-STOP definition inside a paragraph's `<w:pPr><w:tabs>` — layout
      // settings, not a character. Counting those added phantom tabs to the
      // text and gave the write path an insertion point inside `<w:pPr>`.
      // Only a tab that is a run's own child is real text.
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
  const doc = new DOMParser().parseFromString(xml, 'text/xml') as unknown as Document;
  const nodes = Array.from(doc.getElementsByTagName('w:comment'));
  return nodes.map((node) => {
    const el = node as unknown as Element;
    const id = el.getAttribute('w:id') ?? '';
    const author = el.getAttribute('w:author') ?? '';
    const date = el.getAttribute('w:date') ?? '';
    const paras = Array.from(el.getElementsByTagName('w:p'));
    // WHY: a multi-paragraph Word comment used to read as one run-together
    // string. Each paragraph's text is now joined with a newline, and a
    // w:br inside a paragraph counts as a newline too.
    // Plain recursive walk (the XML DOM here has no '*' tag lookup).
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
  const doc = new DOMParser().parseFromString(xml, 'text/xml') as unknown as Document;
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

function toCommentAuthor(name: string): CommentAuthor {
  // Every Word comment author is a real, named colleague from this reader's
  // point of view (§3.4: "a colleague's Word comment reads as an ordinary
  // thread... person:Priya Shah") — reading never has grounds to claim an
  // author is 'user' or 'assistant' (those only apply to comments THIS app
  // itself created, a write-path concern, not this read path's).
  return `person:${name || 'Unknown'}`;
}

function parseDate(iso: string): number {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Date.now() : t;
}

/**
 * Follows a `w15:paraIdParent` chain up to its root — a reply-to-a-reply
 * collapses into the SAME flat `replies[]` array as a direct reply, since
 * `PersistedComment` has no nested-thread shape (§1.1). A cycle (malformed
 * input) stops the walk rather than looping forever; the paraId where it
 * stopped is treated as the root.
 */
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

/**
 * Reads every Word comment out of a `.docx`'s raw bytes. `path` is the
 * file's own (project-relative) path, stamped onto each returned record —
 * these are never stored in a JSON sidecar (§1.1: Word/Excel comments live
 * inside the file itself), but the field still lets a caller identify which
 * file a record came from, the same as any other `PersistedComment`.
 *
 * Never throws on ordinary "nothing to read" shapes: a docx with no
 * `word/comments.xml` part at all (§3.2: "a .docx may simply not have this
 * part") returns an EMPTY list, not an error.
 */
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

  // F2 (major): refuse a decompression-bomb-shaped archive BEFORE spending
  // any CPU/memory decompressing it — checked against the central-directory
  // metadata `loadAsync` already parsed, never against actually-decompressed
  // bytes (zip-size-guard.ts).
  const sizeCheck = checkNamedEntriesWithinCeiling(zip, [
    'word/comments.xml',
    'word/document.xml',
    'word/commentsExtended.xml',
  ]);
  if (!sizeCheck.ok) return { ok: false, error: sizeCheck.error };

  // F3 (implementation review): `decompressBounded` — never `.async('string')`
  // — counts REAL decompressed bytes as they arrive and refuses the moment
  // they exceed the ceiling, regardless of what the archive's own metadata
  // declared (see zip-size-guard.ts's own header for why the check above
  // isn't a sufficient guard on its own). Sequential rather than
  // `Promise.all` so a bomb on an EARLIER part is caught without also paying
  // to decompress the later ones first.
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
  const { fullText, ranges } = walkDocument(new DOMParser().parseFromString(documentXml, 'text/xml') as unknown as Document);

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
        author: toCommentAuthor(c.author),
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
      author: toCommentAuthor(c.author),
      createdAt: parseDate(c.date),
      replies: (c.paraId && repliesByRootParaId.get(c.paraId)) || [],
      resolved: ext?.done ?? false,
      // Word's own OOXML has no separate resolve/reopen AUDIT TRAIL — only
      // the CURRENT `w15:done` bit. Never invent a by/at this file doesn't
      // record; `history` starts empty for a freshly-read native comment and
      // only grows once this app's own resolve/reopen calls append to it
      // (a write-path task, not this one).
      history: [],
    };
  });

  return { ok: true, comments };
}

// =============================================================================
// Word (.docx) comment WRITING — T11 of the doc-comments build
// (docs/archive/specs/2026-09-26-doc-comments-build-design.md §3.3, §8 T11).
// add / reply / resolve / reopen / move, all in the SAME module as the reader
// above (§3.3: "Same module, mirrored write functions, applied to the loaded
// JSZip archive in memory") and run in the same Electron MAIN process for the
// identical reason T10 does (§3.2, F1): a native tool call or the MCP
// pending-mutation queue (T9b) must be able to mutate a Word comment with no
// renderer window open on that file at all.
//
// Every mutation goes through `writeDocxMutation` (bottom of this section):
// backup-before-write, atomic tmp-then-rename replace, and verify-after-write
// with AUTOMATIC ROLLBACK on failure (§3.3 steps 1 and 6) — the file the user
// has open is always either the successfully-mutated version or byte-
// identical to what it was before, never a half-written third state.
// =============================================================================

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

// Not exported: same knip convention as DocxReadError above — callers only
// need the exported *Result/*Error unions of the specific functions they call.
// 'comment-not-found': a reply/resolve/reopen/move `id` that isn't (or is no
//   longer) a real comment in this file's comments.xml.
// 'selector-not-found': add's `selector`, or move's `newSelector`, doesn't
//   resolve against the CURRENT document.xml text (§3.3 step 5's own "refused
//   ... rather than silently leaving the old range removed" rule).
// 'invalid-selector': a `kind: 'cell'` selector reached a Word target — Word
//   has no cells; this is a caller bug (dispatch should never construct one),
//   refused honestly rather than silently coerced.
// 'read-failed' / 'backup-failed' / 'write-failed' / 'verify-failed': the
//   write pipeline's own stages (§3.3 steps 1 and 6).
// 'file-open-elsewhere' (T11 follow-up, design §3.3's new step 0, review
//   round 3 F4): a real Word/Excel `~$<name>` owner file or a LibreOffice
//   `.~lock.<name>#` lock file sits beside the target — refused before step 1
//   (backup) even runs, in the SHARED write-pipeline.ts every caller goes
//   through.
type DocxWriteError =
  | DocxReadError
  | 'comment-not-found'
  | 'selector-not-found'
  | 'invalid-selector'
  | 'read-failed'
  | 'backup-failed'
  | 'write-failed'
  | 'verify-failed'
  | 'file-open-elsewhere';

function parseXml(xml: string): Document {
  return new DOMParser().parseFromString(xml, 'text/xml') as unknown as Document;
}

/** Copies every ATTRIBUTE (not child element) from `from` onto `to` — used by
 *  `splitRunAtOffsets` (F3, T11 review — major) so a run's own `<w:r
 *  w:rsidR="..." w:rsidRPr="...">` attributes survive a split. The prior code
 *  only cloned the run's `w:rPr` CHILD element, silently dropping every
 *  attribute Word stamps directly on `<w:r>` itself — a real Word 365 file
 *  always carries rsid attributes on its runs, so every add/move that landed
 *  on an already-typed document was quietly stripping Word's own revision-
 *  tracking data from the pieces it split. */
function copyAttributes(from: Element, to: Element): void {
  const attrs = (from as unknown as { attributes: ArrayLike<{ name: string; value: string }> }).attributes;
  for (let i = 0; i < attrs.length; i++) {
    to.setAttribute(attrs[i].name, attrs[i].value);
  }
}

function elementsByTag(doc: Document, tag: string): Element[] {
  return Array.from(doc.getElementsByTagName(tag)) as unknown as Element[];
}

function findByAttr(doc: Document, tag: string, attr: string, value: string): Element | null {
  for (const el of elementsByTag(doc, tag)) {
    if (el.getAttribute(attr) === value) return el;
  }
  return null;
}

/** `"w-3"` -> `"3"`; `null` for anything not shaped like a Word-native id
 *  T10's own reader mints (§1.1's `id: \`w-${c.id}\``). A reply id
 *  (`w-3-r1`) is never a valid target for reply/resolve/reopen/move — those
 *  four always act on a whole THREAD (the sidecar store's own `findComment`
 *  precedent), never a single reply within it. */
function stripWPrefix(id: string): string | null {
  const m = /^w-([^-]+)$/.exec(id);
  return m ? m[1] : null;
}

/** §3.4: a reply/add made from this app must round-trip back into
 *  `w:author` naming "the account's display name or 'You'" — NEVER
 *  overwriting a colleague's own original `w:author` (this function is only
 *  ever called to author a BRAND NEW `<w:comment>` this app is creating,
 *  never to rewrite an existing one). No accounts exist yet (§1.2), so
 *  `'user'` is literally "You"; `'assistant'` is a plain, honest label
 *  rather than inventing a persona name nobody configured. */
function commentAuthorToDisplayName(author: CommentAuthor): string {
  if (author === 'user') return 'You';
  if (author === 'assistant') return 'Assistant';
  if (author.startsWith('person:')) return author.slice('person:'.length) || 'Unknown';
  return 'Unknown';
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
  /** F2 (T11 review — major): the ORIGINAL, unparsed bytes of every part this
   *  module might write back, captured before any mutation touches the DOM.
   *  `serializeArchive` writes these back VERBATIM (not `doc.toString()`) for
   *  any part this operation's own `*Changed` flag stayed `false` — the only
   *  way to guarantee a part this operation never touched comes out BYTE-
   *  IDENTICAL, since a full parse-then-reserialize round trip through
   *  linkedom always changes the XML declaration and self-closing-tag
   *  spacing even when nothing in the document itself changed. */
  documentXmlOriginal: string;
  /** F2: whether THIS operation actually mutated `documentDoc`'s tree (vs.
   *  merely having it parsed and in memory, which every operation does) —
   *  distinct from `commentsTouched`'s "should this part exist in the
   *  output at all" question below. Only `add`/`move` ever set this; reply/
   *  resolve/reopen never touch document.xml. */
  documentChanged: boolean;
  commentsDoc: Document;
  commentsIsNew: boolean;
  /** Whether `commentsDoc` should actually be written back into the zip.
   *  Starts `true` when the part already existed (any mutation of it just
   *  keeps it), and is flipped to `true` by `ensureCommentsPart` when a
   *  brand-new part is genuinely being created. A part that started absent
   *  and stays untouched by THIS operation (e.g. an `add` that only touches
   *  comments.xml, never commentsExtended.xml) must stay absent from the
   *  output archive — writing an untouched empty shell back would create an
   *  orphan part with no `[Content_Types].xml` override, exactly the class
   *  of bug F17's own verify step exists to catch (confirmed by that check
   *  failing during this module's own implementation). */
  commentsTouched: boolean;
  /** F2: the ORIGINAL bytes of comments.xml, or `null` when `commentsIsNew`
   *  (nothing to preserve — there is no "original" for a part that didn't
   *  exist). See `documentXmlOriginal`'s own doc comment for why this exists. */
  commentsXmlOriginal: string | null;
  /** F2: whether THIS operation mutated `commentsDoc`'s tree (append/edit a
   *  `<w:comment>`) — reply and add set this; resolve/reopen/move never do. */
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
  /** Mirrors `commentsTouched`: must this part be written back at all (it
   *  existed originally, or this operation created it via `ensureCommentsPart`
   *  / `ensureExtendedPart`)? A file with no rels part at all (structurally
   *  unusual, but not ruled out) that no operation ever adds a relationship to
   *  must not gain a fabricated one. */
  relsTouched: boolean;
  relsChanged: boolean;
  /** F4: `word/commentsIds.xml` (the w16cid part pairing each comment's
   *  `w14:paraId` with a durable id) and `word/commentsExtensible.xml` (the
   *  w16cex part pairing that durable id with a UTC timestamp) — Word 2016+'s
   *  own extension parts. Both are `null` when the file doesn't have the part
   *  at all, and this module NEVER creates either one — see `appendCommentEntry`
   *  call sites below: "if absent, don't create them" (F4) is the whole rule.
   *  When present, a brand-new comment/reply gets a matching entry so the two
   *  parts stay internally consistent with comments.xml/commentsExtended.xml. */
  commentsIdsDoc: Document | null;
  commentsIdsXmlOriginal: string | null;
  commentsIdsChanged: boolean;
  commentsExtensibleDoc: Document | null;
  commentsExtensibleXmlOriginal: string | null;
  commentsExtensibleChanged: boolean;
}

/** Union of every `w14:paraId`/`w15:paraId` already in use anywhere in the
 *  archive — document.xml's own paragraphs, comments.xml's comment
 *  paragraphs, AND commentsExtended.xml's own entries — so a freshly
 *  generated one (§3.3, F6) can never collide with ANY of them, not just
 *  with other comments. */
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

/** WHY: Word treats a paragraph/comment id of 0x80000000 or higher (or 0) as
 *  invalid and may "repair" the file. Random 32-bit values land there half the
 *  time, so clear the top bit and re-roll zero and 0x7FFFFFFF (durable ids
 *  must stay strictly under 0x7FFFFFFF). */
function randomWordId(): string | null {
  const n = randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  if (n === 0 || n === 0x7fffffff) return null;
  return n.toString(16).toUpperCase().padStart(8, '0');
}

/** An 8-hex-digit value "the way Word itself does" (§3.3, F6) — never
 *  sequential, and re-rolled on the rare collision against every paraId
 *  already in the archive. 100 attempts is generous: a 32-bit space colliding
 *  even once against a real document's (at most a few thousand) existing ids
 *  is already vanishingly unlikely. */
function generateParaId(existing: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 100; attempt++) {
    const candidate = randomWordId();
    if (candidate && !existing.has(candidate)) return candidate;
  }
  throw new Error('docx-comments: could not generate a unique paraId');
}

/** F4: union of every `w16cid:durableId`/`w16cex:durableId` already in use —
 *  mirrors `collectAllParaIds`'s own reasoning, so a freshly minted durable id
 *  can never collide with one either extension part already has. Reads
 *  whichever of the two parts is actually present; a file can have one
 *  without the other (unusual, but this module doesn't assume both-or-
 *  neither). */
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

/** F4: an 8-hex-digit durable id, same shape/collision-retry policy as
 *  `generateParaId` above (real Word durable ids are also 8 hex digits) —
 *  kept as its own function rather than sharing `generateParaId` directly so
 *  a future change to one id kind's shape doesn't silently affect the other. */
function generateDurableId(existing: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 100; attempt++) {
    const candidate = randomWordId();
    if (candidate && !existing.has(candidate)) return candidate;
  }
  throw new Error('docx-comments: could not generate a unique durableId');
}

/** F4: appends one `<w16cid:commentId>` entry — `word/commentsIds.xml`'s own
 *  shape, pairing a comment's `w14:paraId` (same value comments.xml's own
 *  `<w:p w14:paraId="...">` carries) with a durable id. */
function appendCommentIdsEntry(doc: Document, paraId: string, durableId: string): void {
  const el = doc.createElement('w16cid:commentId');
  el.setAttribute('w16cid:paraId', paraId);
  el.setAttribute('w16cid:durableId', durableId);
  doc.documentElement.appendChild(el);
}

/** F4: appends one `<w16cex:commentExtensible>` entry — `word/
 *  commentsExtensible.xml`'s own shape, keyed by the SAME durable id
 *  `appendCommentIdsEntry` just used (never by paraId — this part's own
 *  schema keys off durableId only), carrying the UTC creation timestamp. */
function appendCommentExtensibleEntry(doc: Document, durableId: string, dateUtc: string): void {
  const el = doc.createElement('w16cex:commentExtensible');
  el.setAttribute('w16cex:durableId', durableId);
  el.setAttribute('w16cex:dateUtc', dateUtc);
  doc.documentElement.appendChild(el);
}

/** F4: adds matching entries to whichever of commentsIds.xml/
 *  commentsExtensible.xml is actually present for a BRAND-NEW `<w:comment>`
 *  this operation just created (`add` or `reply` — a reply is its own new
 *  `<w:comment>`, same as a top-level add). Does nothing if NEITHER part
 *  exists — this module never creates them (F4's own "if absent, don't
 *  create them" rule). */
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

function nextRelId(relsDoc: Document): string {
  let max = 0;
  for (const el of elementsByTag(relsDoc, 'Relationship')) {
    const m = /^rId(\d+)$/.exec(el.getAttribute('Id') ?? '');
    if (m) max = Math.max(max, Number.parseInt(m[1], 10));
  }
  return `rId${max + 1}`;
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

/** §3.3 step 2: "creating the part + its [Content_Types].xml override + the
 *  word/_rels/document.xml.rels relationship if the file had no comments
 *  before" — called only when `archive.commentsIsNew`. Idempotent (checks
 *  before appending), though every real caller only invokes it once per
 *  archive. */
function ensureCommentsPart(archive: LoadedArchive): void {
  addContentTypeOverride(archive.contentTypesDoc, '/word/comments.xml', COMMENTS_CONTENT_TYPE);
  addRelationship(archive.relsDoc, COMMENTS_REL_TYPE, 'comments.xml');
  archive.commentsTouched = true;
  // F2: creating the part necessarily changes contentTypes/rels too — without
  // this, a first-ever `add` on a comments-less file would leave
  // `contentTypesChanged`/`relsChanged` `false` and `serializeArchive` would
  // write back the PRE-mutation original bytes, silently discarding the
  // override/relationship this function just added.
  archive.contentTypesChanged = true;
  archive.relsChanged = true;
}

/** §3.3 steps 3/4: "creating commentsExtended.xml if absent" (reply) / "if
 *  this is the file's first resolve" (resolve). */
function ensureExtendedPart(archive: LoadedArchive): void {
  addContentTypeOverride(archive.contentTypesDoc, '/word/commentsExtended.xml', COMMENTS_EXT_CONTENT_TYPE);
  addRelationship(archive.relsDoc, COMMENTS_EXT_REL_TYPE, 'commentsExtended.xml');
  archive.extendedTouched = true;
  // F2: see the identical note in `ensureCommentsPart` above.
  archive.contentTypesChanged = true;
  archive.relsChanged = true;
}

/** WHY (2026-09-28 PR review): every comment this module writes carries a
 *  `w14:paraId`, but a comments.xml saved by Word 2007, LibreOffice or a
 *  Google Docs export never declares the `w14` prefix. Writing the attribute
 *  anyway produced XML that is not well-formed, and Word refused or
 *  "repaired" the file. Declaring it on the root (a no-op when already
 *  there) keeps the part valid for every producer. */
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

/** §3.3 step 4 (and step 3's `w15:paraIdParent`): update an EXISTING
 *  `w15:commentEx` entry in place when one already exists for `paraId`
 *  (never duplicated), or create a fresh one when it doesn't — covers both
 *  "this file has never been resolved before" (no commentsExtended.xml part
 *  at all — `ensureExtendedPart` handles that half) and "this specific
 *  comment has never had an extended entry" (a comments.xml-only file that
 *  DOES already have commentsExtended.xml for some OTHER comment). */
function upsertExtendedEntry(extendedDoc: Document, paraId: string, fields: { done: boolean; paraIdParent?: string }): void {
  const existing = findByAttr(extendedDoc, 'w15:commentEx', 'w15:paraId', paraId);
  const el = existing ?? extendedDoc.createElement('w15:commentEx');
  el.setAttribute('w15:paraId', paraId);
  el.setAttribute('w15:done', fields.done ? '1' : '0');
  if (fields.paraIdParent) el.setAttribute('w15:paraIdParent', fields.paraIdParent);
  if (!existing) extendedDoc.documentElement.appendChild(el);
}

/** The `<w:r>` that currently holds `node` (a leaf's `<w:t>`/`<w:tab>`/
 *  `<w:br>`), looked up fresh — see `WriteLeaf`'s doc comment for why a leaf
 *  never caches this. `null` only for a malformed document whose text sits
 *  outside any run. */
function runOf(node: Element): Element | null {
  return nearestAncestor(node, 'w:r');
}

interface InsertionAnchor {
  parent: Element;
  before: Element | null;
}

/**
 * Returns the DOM position (`parent.insertBefore(marker, before)`) that sits
 * immediately BEFORE `child`, a content child of a `<w:r>`. Comment markers
 * must be siblings of runs, never inside one, so when `child` is not the
 * run's first content child the run is split in two right there:
 *
 *   <w:r><w:rPr/><w:tab/><w:t>Hello</w:t></w:r>   split before <w:t>
 *   → <w:r><w:rPr/><w:tab/></w:r>  ◀here▶  <w:r><w:rPr/><w:t>Hello</w:t></w:r>
 *
 * WHY moving, never rebuilding (2026-09-28 PR review): the second run gets a
 * copy of the original run's attributes (rsids — F3) and `w:rPr`
 * (formatting), then `child` and every node after it are MOVED into it. Tabs,
 * breaks, images, field codes and further text nodes all survive untouched,
 * and every other leaf's node stays in the document.
 */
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

/** Cuts a `<w:t>`'s text at `offset` (strictly inside it): the original node
 *  keeps the text BEFORE the cut, and a new `<w:t>` holding the rest is
 *  inserted right after it inside the same run. Returns the new node. The
 *  original keeping the prefix is what lets `insertCommentRangeMarkers` place
 *  the END marker first and the START marker second against the same leaf
 *  table: every offset before the cut still means the same character. */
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

/** Resolves WHERE (as a DOM `parent`/`before` pair, `before === null`
 *  meaning "append") a comment marker for character `offset` goes: right
 *  before the character at `offset`, which is the same place as right after
 *  the character at `offset - 1`. Runs are split as needed via
 *  `splitRunBeforeNode`; nothing but the marker's own position changes. */
function anchorForOffset(doc: Document, leaves: WriteLeaf[], offset: number): InsertionAnchor {
  const idx = leaves.findIndex((l) => offset >= l.start && offset < l.end);
  if (idx === -1) {
    // offset === fullText.length (or the document has no leaves at all,
    // which resolveSelector already ruled out by finding a match).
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

/**
 * Inserts a `w:commentRangeStart`/`w:commentRangeEnd` pair for `id` at
 * `[start, end)`, plus the `w:commentReference` run immediately after the
 * end marker (§3.2's own read-path shape: "the reference run goes right
 * after commentRangeEnd" — every fixture confirms this ordering).
 *
 * WHY the END is placed first (2026-09-28 PR review): placing a marker can
 * cut a `<w:t>` in two, and `cutTextNode` keeps the text BEFORE the cut in
 * the original node. Working from the later offset to the earlier one means
 * the leaf table built before any edit still describes every character the
 * second placement looks up — the same guarantee the old "one combined
 * split" special case gave, now for every shape (same text node, same run,
 * different runs, tabs and breaks between).
 */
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

/** §3.3 step 5 (Move, review 3 F2): removes the CURRENT
 *  `w:commentRangeStart`/`End` pair and its paired `w:commentReference` run,
 *  all matched by `id` (never `paraId` — ranges and references are keyed off
 *  the Word-native numeric id, same as T10's own read path). Returns `false`
 *  (removing nothing) when any of the three pieces can't be found — a
 *  malformed "comment with no range" state this refuses rather than guesses
 *  at, matching §2.3's "never guess" rule. */
function removeCommentRangeAndReference(doc: Document, id: string, tolerateMissing = false): boolean {
  const start = findByAttr(doc, 'w:commentRangeStart', 'w:id', id);
  const end = findByAttr(doc, 'w:commentRangeEnd', 'w:id', id);
  const ref = findByAttr(doc, 'w:commentReference', 'w:id', id);
  // `tolerateMissing` (delete-thread's reply cleanup): remove whichever of the
  // three exist instead of refusing when one is absent.
  if (!tolerateMissing && (!start || !end || !ref)) return false;
  if (tolerateMissing) {
    if (!start && !end && !ref) return false;
    for (const el of [start, end]) el?.parentNode?.removeChild(el as unknown as Node);
    if (ref) {
      const refRun = nearestAncestor(ref, 'w:r') ?? ref;
      refRun.parentNode?.removeChild(refRun as unknown as Node);
    }
    return true;
  }
  if (!start || !end || !ref) return false;
  (start.parentNode as unknown as Element)?.removeChild(start as unknown as Node);
  (end.parentNode as unknown as Element)?.removeChild(end as unknown as Node);
  const refRun = nearestAncestor(ref, 'w:r') ?? ref;
  (refRun.parentNode as unknown as Element)?.removeChild(refRun as unknown as Node);
  return true;
}

// -----------------------------------------------------------------------
// Edit/delete build (2026-09-28, design doc §"Edit and delete"): anyone's
// comment/reply can be edited or deleted, no "edited" marker is ever stored
// or shown, and deleting a THREAD's first comment deletes the whole thread
// — decisions.json (doc-comments.edit-delete.questions.answers.json).
// -----------------------------------------------------------------------

/** Shared across every reply-id convention this feature mints (the plain
 *  JSON sidecar's `${commentId}-r${n}`, docx's `w-{id}-r{n}`, xlsx's
 *  `xt-...-r{n}`) — the ordinal is always the trailing `-r<N>`, so one tiny
 *  regex serves all three runtimes' edit-reply/delete-reply lookups. */
function replyOrdinalFromId(replyId: string): number | null {
  const m = /-r(\d+)$/.exec(replyId);
  return m ? Number.parseInt(m[1], 10) : null;
}

/** Removes every `w:p` child from `commentEl` and rewrites it with ONE
 *  paragraph carrying `text` — mirrors `appendCommentEntry`'s own shape
 *  exactly, so an edited comment/reply round-trips through the read path
 *  identically to a freshly-added one. Only CHILDREN are touched: `w:id`/
 *  `w:author`/`w:date` (and any `w:initials` a real Word file carries) stay
 *  on the element's own attributes, untouched — "keep author/date/initials"
 *  per the task brief, satisfied by never looking at attributes at all. The
 *  original `w14:paraId` is preserved (never re-minted) since every OTHER
 *  part (commentsExtended.xml, commentsIds.xml, commentsExtensible.xml) is
 *  keyed off it. */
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

/** Ordered list of a root's reply `<w:comment>` elements, in the SAME file
 *  order `readDocxComments`/`nextReplyOrdinal` assign ordinals in — shared
 *  by `nextReplyOrdinal` (count), edit-reply/delete-reply (index by
 *  ordinal), and delete-thread (collect all, order irrelevant there). */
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

/** Mirrors `recordCommentExtensionParts`' own pairing (F4): `commentsIds.xml`
 *  keys an entry by `w14:paraId` directly, and `commentsExtensible.xml` keys
 *  its OWN entry by the durable id that `commentsIds.xml`'s entry paired
 *  with that same paraId — so the extensible entry can only be found by
 *  reading the durable id back off the ids entry first. Both parts are only
 *  ever edited when already present (this module never creates either —
 *  same F4 rule as everywhere else). */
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
  const re = new RegExp(`<${tag}\\b[^>]*\\b${attr}="${escaped}"`, 'g');
  return (xml.match(re) ?? []).length;
}

/** WHY (review M-4b): the write path used to call `.async('string')`, which
 *  buffers the WHOLE inflated part before anyone can look at its size — so a
 *  crafted .docx that declares a small size but inflates to gigabytes could
 *  freeze the whole app (main process) on add/reply/resolve/delete. The read
 *  path already avoided this with `decompressBounded`; every write-path read
 *  now goes through this helper too. Thrown (not returned) so it fits inside
 *  the existing Promise.all/try shapes; callers map it with `.error`. */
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

/**
 * Loads every part a write might touch and parses the ones this module
 * mutates, mirroring T10's own `readDocxComments` size-guard-before-decompress
 * discipline (F2) — a write is at least as dangerous as a read here, since it
 * decompresses the SAME parts before re-compressing the whole archive again.
 * `commentsIsNew`/`extendedIsNew` name which parts didn't exist at all before
 * this call (§3.3 step 2's "creating the part... if the file had no comments
 * before"), so a caller can decide whether `ensureCommentsPart`/
 * `ensureExtendedPart` need to run.
 */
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
    // F4: two more parts this module now reads/writes when present.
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
    // Already-existing parts are always written back (any mutation of them
    // just keeps them); a brand-new one stays OUT of the output archive
    // until `ensureCommentsPart`/`ensureExtendedPart` actually decides to
    // create it for real (see `LoadedArchive.commentsTouched`'s own doc
    // comment for why — an unconditional write here previously created an
    // orphan commentsExtended.xml part on every `add`, caught by this
    // module's own F17 verify step during implementation).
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
    // F4: parsed only when present; never fabricated from an empty template
    // the way comments.xml/commentsExtended.xml are, because this module
    // must never CREATE either part (see `LoadedArchive.commentsIdsDoc`'s own
    // doc comment).
    commentsIdsDoc: commentsIdsXml !== null ? parseXml(commentsIdsXml) : null,
    commentsIdsXmlOriginal: commentsIdsXml,
    commentsIdsChanged: false,
    commentsExtensibleDoc: commentsExtensibleXml !== null ? parseXml(commentsExtensibleXml) : null,
    commentsExtensibleXmlOriginal: commentsExtensibleXml,
    commentsExtensibleChanged: false,
  };
  return { ok: true, archive };
}

const XML_DECL_RE = /^<\?xml[^>]*\?>/;
// Matches a self-closing tag's OPENING `<tag ...` up to the space linkedom
// inserts before `/>` — requiring the leading `<` is what keeps this from
// ever touching plain text content, since a literal `<` in XML text is
// always escaped as `&lt;` (this module's own fixtures/writers escape it the
// same way every real Word writer does).
const SELF_CLOSING_SPACE_RE = /(<[\w:.-]+(?:\s+[^<>]*)?) \/>/g;

/**
 * F2 (T11 review — major): re-serializes `doc` through linkedom, then undoes
 * the TWO pieces of pure serializer noise linkedom's `toString()` introduces
 * that a byte-identical-when-unchanged contract can't tolerate on a part that
 * DID change: (1) its own XML declaration, which lowercases `encoding` and
 * drops `standalone="yes"` outright — replaced with the ORIGINAL declaration
 * verbatim, since the declaration itself is never something this module's
 * mutations actually change; (2) a space linkedom adds before every
 * self-closing tag's `/>` that the original never had. `originalXml === null`
 * means there IS no original (a brand-new part) — nothing to match, so only
 * the self-closing-tag normalization applies.
 */
function serializePart(doc: Document, originalXml: string | null): string {
  let out = doc.toString();
  if (originalXml !== null) {
    const originalDecl = originalXml.match(XML_DECL_RE);
    out = originalDecl ? out.replace(XML_DECL_RE, originalDecl[0]) : out.replace(XML_DECL_RE, '');
  }
  return out.replace(SELF_CLOSING_SPACE_RE, '$1/>');
}

/** F2: writes `name` into the zip using the ORIGINAL bytes verbatim when this
 *  operation never changed the part (guaranteeing byte-identical output),
 *  or the re-serialized (and declaration/self-closing-tag normalized) DOM
 *  when it did. */
function writePart(zip: JSZip, name: string, changed: boolean, doc: Document, originalXml: string | null): void {
  if (!changed && originalXml !== null) {
    zip.file(name, originalXml);
    return;
  }
  zip.file(name, serializePart(doc, originalXml));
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
  // F4: only ever written back if the part was already present — this
  // module never creates either one (see `LoadedArchive.commentsIdsDoc`'s own
  // doc comment).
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
  // WHY 'DEFLATE' (2026-09-28 PR review): JSZip's default is STORE (no
  // compression). With it, every part was decompressed and written back
  // uncompressed, so one comment grew a 6 KB test file to 3 MB and a real
  // report several-fold. With DEFLATE, JSZip copies each untouched part's
  // ORIGINAL compressed bytes straight through (it only recompresses when
  // the method differs), which is also what makes "untouched parts are
  // byte-identical" true of the archive and not just of the text.
  return archive.zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// -----------------------------------------------------------------------
// Pure, in-memory mutations — bytes in, bytes out. No disk I/O here at all;
// `writeDocxMutation` (below) owns backup/atomic-write/verify/rollback so
// EVERY operation gets that behaviour identically, in one place.
// -----------------------------------------------------------------------

async function mutateAddComment(
  currentBytes: Buffer,
  args: { selector: CommentSelector; text: string; author: CommentAuthor }
): Promise<{ ok: true; bytes: Buffer; id: string; text: string } | { ok: false; error: DocxWriteError }> {
  if (args.selector.kind !== 'text') return { ok: false, error: 'invalid-selector' };
  // WHY strip rather than refuse (changed 2026-09-27, xml-text-safety.ts's
  // own header has the full reasoning): an XML 1.0-illegal control
  // character can't be escaped into legality, but a user has no way to see
  // or remove one themselves (it arrives via paste) — a refusal they can't
  // act on is worse than silently dropping a handful of invisible bytes.
  // The stripped `text` (never `args.text`) is what actually gets written
  // AND what's returned below, so the caller's response always matches what
  // landed on disk.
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
  archive.documentChanged = true; // F2: this operation touched document.xml
  appendCommentEntry(archive.commentsDoc, {
    id: newId,
    author: commentAuthorToDisplayName(args.author),
    date: new Date().toISOString(),
    paraId,
    text,
  });
  archive.commentsChanged = true; // F2: this operation touched comments.xml
  recordCommentExtensionParts(archive, paraId); // F4

  const bytes = await serializeArchive(archive);
  return { ok: true, bytes, id: `w-${newId}`, text };
}

/**
 * Ordinal position (1-based) a NEW reply to `targetParaId` would get once
 * written — mirrors `readDocxComments`'s own `w-${root.id}-r${list.length+1}`
 * numbering (above) exactly, computed from the archive's CURRENT state
 * (before this write's own `appendCommentEntry`/`upsertExtendedEntry` calls
 * add the new entry), so the id minted here for the reply's enriched
 * response (design §1.6, T5 review F2 — "the renderer cannot pre-compute
 * it... reply's response is therefore enriched to return the full persisted
 * CommentReply") is the SAME id a subsequent `readDocxComments` would compute
 * for it. Reuses `resolveRootParaId` (the read path's own paraIdParent-chain
 * walk) rather than a second copy of it.
 */
function nextReplyOrdinal(archive: LoadedArchive, targetParaId: string): number {
  // Edit/delete build (2026-09-28): reuses `collectReplyEntries` (added for
  // edit-reply/delete-reply/delete-thread below) instead of a second copy of
  // the same paraIdParent-chain walk — this function ran BEFORE that helper
  // existed, so it duplicated the walk inline; nothing about its own
  // computation changes.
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

  // Computed BEFORE this reply's own entry is appended below (§1.6, T5 review
  // F2's own reasoning: the id depends on the file's CURRENT state at write
  // time, not something the renderer could have pre-minted).
  const ordinal = nextReplyOrdinal(archive, targetParaId);
  const createdAtIso = new Date().toISOString();

  const newId = maxExistingCommentId(archive.commentsDoc) + 1;
  const paraId = generateParaId(collectAllParaIds(archive));
  appendCommentEntry(archive.commentsDoc, {
    id: newId,
    author: commentAuthorToDisplayName(args.author),
    date: createdAtIso,
    paraId,
    text,
  });
  archive.commentsChanged = true; // F2: this operation touched comments.xml

  if (archive.extendedIsNew) ensureExtendedPart(archive);
  upsertExtendedEntry(archive.extendedDoc, paraId, { done: false, paraIdParent: targetParaId });
  archive.extendedChanged = true; // F2: this operation touched commentsExtended.xml
  recordCommentExtensionParts(archive, paraId); // F4 — a reply is its own new comment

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
  archive.extendedChanged = true; // F2: this operation touched commentsExtended.xml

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
  archive.documentChanged = true; // F2: this operation touched document.xml

  // Re-resolve against the CURRENT text (the old range is already gone from
  // this in-memory copy, but nothing has been written to disk yet — a
  // 'selector-not-found' return below discards this whole in-memory archive,
  // leaving the ON-DISK original completely untouched; see §3.3 step 5's own
  // "never silently leaving the old range removed with no new one inserted"
  // rule, which is about the WRITTEN file, not this in-memory intermediate).
  const { fullText, leaves } = walkDocument(archive.documentDoc, { collectLeaves: true });
  const resolved = resolveSelector(fullText, args.newSelector.selector);
  if (resolved === 'detached') return { ok: false, error: 'selector-not-found' };

  insertCommentRangeMarkers(archive.documentDoc, leaves!, resolved.start, resolved.end, rawId);

  const bytes = await serializeArchive(archive);
  return { ok: true, bytes };
}

/** Edit build (2026-09-28): replaces the ROOT `<w:comment>`'s own paragraph
 *  text in place — author/date/w:id/paraId untouched, no "edited" marker
 *  (decisions.json). Never touches document.xml: the anchor range doesn't
 *  move just because the words changed. */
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
  return { ok: true, bytes, reply: { id: args.replyId, author: toCommentAuthor(author), text, createdAt: parseDate(date) } };
}

/** Delete build: removes the ROOT `<w:comment>` AND every reply chained to
 *  it (`w15:paraIdParent`), their `commentsExtended.xml`/`commentsIds.xml`/
 *  `commentsExtensible.xml` entries, and the root's OWN
 *  `w:commentRangeStart`/`End` + `w:commentReference` run from
 *  document.xml — a reply never has its own range (§3.2: only the root
 *  gets one), so there is nothing to remove from document.xml for any
 *  reply. Decisions.json: "deleting a thread's first comment deletes the
 *  whole thread." */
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

  // Only the root has a document.xml anchor — removed here, mirroring
  // mutateMoveComment's own ordering. A comment whose range was already
  // dropped by a prior edit (e.g. mammoth-dropped run — §2.3 "detached")
  // simply has nothing to remove here; the delete still proceeds.
  removeCommentRangeAndReference(archive.documentDoc, rawId);
  archive.documentChanged = true;

  for (const replyEl of collectReplyEntries(archive, rootParaId)) {
    const paraId = commentParaIdOf(replyEl);
    // WHY (review M-4a): a reply written by real Word has its OWN
    // commentRangeStart/End/Reference in document.xml. Removing only the
    // comment body left those marks pointing at nothing (Word's "unreadable
    // content" repair prompt). Tolerant: an app-made reply has no anchor, and
    // a half-missing set is cleaned up piece by piece.
    const replyRawId = replyEl.getAttribute('w:id');
    if (replyRawId !== null) removeCommentRangeAndReference(archive.documentDoc, replyRawId, true);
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

/** Delete build: removes ONE reply — its `<w:comment>` and its own
 *  extended/ids/extensible entries — never touching document.xml (a reply
 *  has no range of its own) or the root/other replies. */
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
  // WHY (review, same bug as M-4a): a reply written by real Word has its OWN
  // commentRangeStart/End/Reference in document.xml. Removing only the body
  // left those marks pointing at nothing (Word's "unreadable content" repair
  // prompt). Tolerant: an app-made reply has no anchor, so nothing is removed.
  const replyRawId = target.getAttribute('w:id');
  if (replyRawId !== null && removeCommentRangeAndReference(archive.documentDoc, replyRawId, true)) {
    archive.documentChanged = true;
  }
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

// -----------------------------------------------------------------------
// The write pipeline: backup, atomic replace, verify, automatic rollback.
//
// T11 review (F1/F5): this used to be a private re-implementation of the
// exact same shape T13 later factored out into write-pipeline.ts's generic
// `writeFileMutation` — per-path lock, backup-before-write, atomic replace,
// verify-with-rollback. `writeDocxMutation` below is now a THIN WRAPPER
// around that shared pipeline (one pipeline, not two, per this task's own
// brief) rather than a second copy of it; every behaviour change from the F1/
// F5 findings (originalBytes threaded to verify, the rolling ~/.claude
// backup location) lives once, in write-pipeline.ts, and applies to docx and
// xlsx identically.
// -----------------------------------------------------------------------

// Exported so a test can locate a specific write's backup file directly
// (via write-pipeline.ts's `backupPathFor`) rather than guessing its path.
export const DOCX_BACKUP_SUFFIX = '.docx.bak';

type MutateFn<Extra extends Record<string, unknown>> = (
  currentBytes: Buffer
) => Promise<({ ok: true; bytes: Buffer } & Extra) | { ok: false; error: DocxWriteError }>;

/**
 * §3.3's full write pipeline, shared by every mutation above. EXPORTED so a
 * test can pin the automatic-rollback path directly (T11's own "failed
 * verification restores the original — inject a fault" pinning test) by
 * supplying a `verify` that deliberately returns `false`, without needing to
 * corrupt real on-disk bytes to provoke a genuine failure. `verify`'s third
 * parameter (`originalBytes`, F1) is OPTIONAL to call — a caller (like the
 * existing rollback-pinning tests) that only needs `(newBytes, extra)` still
 * type-checks and runs exactly as before.
 */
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
  // write-pipeline.ts's own `PipelineError` ('read-failed'/'backup-failed'/
  // 'write-failed'/'verify-failed') is a strict SUBSET of `DocxWriteError` —
  // every value it can produce is already a member of that union, so this
  // is a type-narrowing pass-through, not a real conversion.
  return result as ({ ok: true } & Extra) | { ok: false; error: DocxWriteError };
}

/**
 * F17 (minor): a minimal OOXML relationship/content-types sanity check —
 * every `r:id` attribute referenced anywhere in document.xml resolves in
 * word/_rels/document.xml.rels, and every comments/commentsExtended part
 * actually present in the archive has a matching `[Content_Types].xml`
 * `Override`. Catches "opens in Word, silently drops in Google Docs" ahead
 * of the manual R10 check, not instead of it.
 *
 * F1 (T11 review — blocker): the ORIGINAL r:id check failed the whole write
 * if ANY r:id anywhere in the document didn't resolve — including one that
 * was ALREADY dangling before this app ever touched the file (a stale
 * hyperlink relationship a prior edit left behind is common in real Word
 * files, and Word itself opens them without complaint). Scoped now to
 * relationships THIS OPERATION is responsible for: `originalBytes` is
 * re-checked the same way, and only an id that resolved in the ORIGINAL file
 * and stopped resolving in the NEW one — i.e. something this write itself
 * broke — fails verification. An id that was already broken is left exactly
 * as it was, untouched and unblamed.
 */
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
  const preExistingDangling = await collectDanglingRIds(originalBytes); // F1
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

// -----------------------------------------------------------------------
// Public orchestration — one per operation, each wiring its own mutate +
// verify into `writeDocxMutation`. `absolutePath` is the already-
// containment-verified real file path (doc-comments-dispatch.ts resolves
// it, the same way it already does for `listNativeComments`); `path` is the
// caller's project-relative (or fallback-absolute) path, stamped onto
// `PersistedComment.path` exactly like the read path already does — needed
// here only to re-run T10's own reader during verification.
// -----------------------------------------------------------------------

export async function addDocxComment(args: {
  absolutePath: string;
  path: string;
  selector: CommentSelector;
  text: string;
  author: CommentAuthor;
}): Promise<{ ok: true; id: string; text: string } | { ok: false; error: DocxWriteError }> {
  return writeDocxMutation(
    args.absolutePath,
    (bytes) => mutateAddComment(bytes, args),
    async (newBytes, extra, originalBytes) => {
      if (!(await verifyOoxmlWiring(newBytes, originalBytes))) return false;
      const result = await readDocxComments(newBytes, args.path);
      if (!result.ok) return false;
      const added = result.comments.find((c) => c.id === extra.id);
      // WHY `extra.text` (the STRIPPED value `mutateAddComment` actually
      // wrote), never `args.text` (the caller's raw, pre-strip draft) — after
      // the strip fix these can legitimately differ, and comparing against
      // the raw value would make this verify step fail every write that
      // stripped anything, rolling back a perfectly good save.
      return !!added && added.text === extra.text;
    }
  );
}

/** T5 review (design §1.6, F2 — the enrichment round 2 already fixed for
 *  `docComments:add`'s response, never built for `reply`'s): returns the real
 *  persisted `CommentReply` (id, author, text, createdAt) alongside `ok:true`
 *  so the renderer's own optimistic placeholder can be swapped in place
 *  immediately, the same way `addDocxComment`'s own response already lets
 *  `persistNewComment` do for a brand-new comment. */
export async function replyToDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
  text: string;
  author: CommentAuthor;
}): Promise<{ ok: true; reply: CommentReply } | { ok: false; error: DocxWriteError }> {
  return writeDocxMutation<{ reply: CommentReply }>(
    args.absolutePath,
    (bytes) => mutateReplyToComment(bytes, args),
    async (newBytes, extra, originalBytes) => {
      if (!(await verifyOoxmlWiring(newBytes, originalBytes))) return false;
      const result = await readDocxComments(newBytes, args.path);
      if (!result.ok) return false;
      const target = result.comments.find((c) => c.id === args.id);
      // WHY `extra.reply.text` (the STRIPPED, persisted value), not
      // `args.text` — see `addDocxComment`'s own comment on the same swap.
      return !!target && target.replies.some((r) => r.id === extra.reply.id && r.text === extra.reply.text);
    }
  );
}

/** `by` (§1.6's generic `{path, id, by}` payload) is accepted for call-site
 *  symmetry with the sidecar store's own `resolveComment`/`reopenComment` but
 *  deliberately UNUSED here: native Word comments have no separate
 *  resolve/reopen audit trail to record it into (§3.2's read comment: history
 *  starts empty for a freshly-read native comment) — only the CURRENT
 *  `w15:done` bit exists in the file itself. */
export async function resolveDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
}): Promise<{ ok: true } | { ok: false; error: DocxWriteError }> {
  return writeDocxMutation(
    args.absolutePath,
    (bytes) => mutateSetResolved(bytes, args, true),
    async (newBytes, _extra, originalBytes) => {
      if (!(await verifyOoxmlWiring(newBytes, originalBytes))) return false;
      const result = await readDocxComments(newBytes, args.path);
      if (!result.ok) return false;
      const target = result.comments.find((c) => c.id === args.id);
      return !!target && target.resolved === true;
    }
  );
}

export async function reopenDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
}): Promise<{ ok: true } | { ok: false; error: DocxWriteError }> {
  return writeDocxMutation(
    args.absolutePath,
    (bytes) => mutateSetResolved(bytes, args, false),
    async (newBytes, _extra, originalBytes) => {
      if (!(await verifyOoxmlWiring(newBytes, originalBytes))) return false;
      const result = await readDocxComments(newBytes, args.path);
      if (!result.ok) return false;
      const target = result.comments.find((c) => c.id === args.id);
      return !!target && target.resolved === false;
    }
  );
}

export async function moveDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
  newSelector: CommentSelector;
}): Promise<{ ok: true } | { ok: false; error: DocxWriteError }> {
  return writeDocxMutation(
    args.absolutePath,
    (bytes) => mutateMoveComment(bytes, args),
    async (newBytes, _extra, originalBytes) => {
      if (!(await verifyOoxmlWiring(newBytes, originalBytes))) return false;
      const rawId = stripWPrefix(args.id);
      if (rawId === null || args.newSelector.kind !== 'text') return false;

      // "The OLD range is gone" (review 3, F2) — a low-level marker COUNT,
      // since readDocxComments' PersistedComment shape (one record per
      // comments.xml id) can't itself distinguish "exactly one range" from
      // "two ranges, `ranges.set()` silently kept only the last one".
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

      const result = await readDocxComments(newBytes, args.path);
      if (!result.ok) return false;
      const target = result.comments.find((c) => c.id === args.id);
      if (!target || target.selector.kind !== 'text') return false;
      return target.selector.selector.exact === args.newSelector.selector.exact;
    }
  );
}

// -----------------------------------------------------------------------
// Edit/delete build (2026-09-28, design doc §"Edit and delete"). Same
// write-pipeline/verify/rollback shape as every mutation above.
// -----------------------------------------------------------------------

export async function editDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
  text: string;
}): Promise<{ ok: true; text: string } | { ok: false; error: DocxWriteError }> {
  return writeDocxMutation(
    args.absolutePath,
    (bytes) => mutateEditComment(bytes, args),
    async (newBytes, extra, originalBytes) => {
      if (!(await verifyOoxmlWiring(newBytes, originalBytes))) return false;
      const result = await readDocxComments(newBytes, args.path);
      if (!result.ok) return false;
      const target = result.comments.find((c) => c.id === args.id);
      return !!target && target.text === extra.text;
    }
  );
}

export async function editDocxReply(args: {
  absolutePath: string;
  path: string;
  id: string;
  replyId: string;
  text: string;
}): Promise<{ ok: true; reply: CommentReply } | { ok: false; error: DocxWriteError }> {
  return writeDocxMutation<{ reply: CommentReply }>(
    args.absolutePath,
    (bytes) => mutateEditReply(bytes, args),
    async (newBytes, extra, originalBytes) => {
      if (!(await verifyOoxmlWiring(newBytes, originalBytes))) return false;
      const result = await readDocxComments(newBytes, args.path);
      if (!result.ok) return false;
      const target = result.comments.find((c) => c.id === args.id);
      return !!target && target.replies.some((r) => r.id === extra.reply.id && r.text === extra.reply.text);
    }
  );
}

export async function deleteDocxComment(args: {
  absolutePath: string;
  path: string;
  id: string;
}): Promise<{ ok: true } | { ok: false; error: DocxWriteError }> {
  return writeDocxMutation(
    args.absolutePath,
    (bytes) => mutateDeleteThread(bytes, args),
    async (newBytes, _extra, originalBytes) => {
      if (!(await verifyOoxmlWiring(newBytes, originalBytes))) return false;
      const rawId = stripWPrefix(args.id);
      if (rawId === null) return false;
      let zip: JSZip;
      try {
        zip = await JSZip.loadAsync(newBytes);
      } catch {
        return false;
      }
      // WHY (review M-4a): check every comment the delete removed (the root
      // AND its replies), not just the root — Word anchors each reply in
      // document.xml with its own markers. Removed ids = ids in the original
      // comments.xml that are no longer in the new one.
      let documentXml: string | null;
      let originalCommentsXml: string | null;
      let newCommentsXml: string | null;
      try {
        documentXml = await readPartBounded(zip, 'word/document.xml');
        newCommentsXml = await readPartBounded(zip, 'word/comments.xml');
        originalCommentsXml = await readPartBounded(await JSZip.loadAsync(originalBytes), 'word/comments.xml');
      } catch {
        return false;
      }
      const idsOf = (xml: string | null): Set<string> =>
        new Set(
          xml === null
            ? []
            : elementsByTag(parseXml(xml), 'w:comment')
                .map((el) => el.getAttribute('w:id'))
                .filter((v): v is string => v !== null)
        );
      const stillThere = idsOf(newCommentsXml);
      const removedIds = [...idsOf(originalCommentsXml)].filter((id) => !stillThere.has(id));
      if (!removedIds.includes(rawId)) removedIds.push(rawId);
      if (documentXml !== null) {
        for (const id of removedIds) {
          if (countAttrOccurrences(documentXml, 'w:commentRangeStart', 'w:id', id) !== 0) return false;
          if (countAttrOccurrences(documentXml, 'w:commentRangeEnd', 'w:id', id) !== 0) return false;
          if (countAttrOccurrences(documentXml, 'w:commentReference', 'w:id', id) !== 0) return false;
        }
      }
      const result = await readDocxComments(newBytes, args.path);
      if (!result.ok) return false;
      return !result.comments.some((c) => c.id === args.id);
    }
  );
}

export async function deleteDocxReply(args: {
  absolutePath: string;
  path: string;
  id: string;
  replyId: string;
}): Promise<{ ok: true } | { ok: false; error: DocxWriteError }> {
  return writeDocxMutation(
    args.absolutePath,
    (bytes) => mutateDeleteReply(bytes, args),
    async (newBytes, _extra, originalBytes) => {
      if (!(await verifyOoxmlWiring(newBytes, originalBytes))) return false;
      const result = await readDocxComments(newBytes, args.path);
      if (!result.ok) return false;
      const target = result.comments.find((c) => c.id === args.id);
      return !!target && !target.replies.some((r) => r.id === args.replyId);
    }
  );
}
