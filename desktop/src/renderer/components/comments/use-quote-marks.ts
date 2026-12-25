// Wraps comment highlights into the rendered document, for CommentsMargin and ReadingHighlights
// (never mounted together, so no double wrap).
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { setCommentStatus, anchorSignature, type DocComment } from '../../state/doc-comments-store';
import { resolveSelector, resolveCellSelector, cellSelectorKey } from '../../../shared/doc-comments-anchor';
import type { TextQuoteSelector, CellSelector } from '../../../shared/doc-comments-types';
import { isAnchorSkipped } from './anchor-skip';

const MARK_ATTR = 'data-comment-mark';
// Open comments: accent tint plus underline, since a flat tint reads as a text selection.
// `text-inherit`: the browser's own <mark> style paints text black, unreadable on dark themes.
const MARK_OPEN = 'text-inherit bg-accent/15 hover:bg-accent/25 rounded-sm cursor-pointer transition-colors underline decoration-2 decoration-accent/70 underline-offset-2';
const MARK_RESOLVED = 'bg-fg-muted/10 text-fg-muted rounded-sm cursor-pointer underline decoration-2 decoration-fg-muted/50 underline-offset-2';
// The active look, shared by both modes: more of the same tint (a ring reads as a focus bug).
// `!` because Tailwind resolves two background classes by stylesheet order, not class order.
export const ACTIVE_CLASSES = ['!bg-accent/30'];

// A spreadsheet comment's "mark" is the cell itself. React owns the <td>, so it is never wrapped:
// classes and attributes are added, and removed next pass (.comment-cell-mark in globals.css).
const CELL_ATTR = 'data-comment-cell';

/** The rendered cell a comment names. With a sheet, only on that sheet's grid (XlsxView
 *  stamps data-sheet): a C4 on another tab is a different cell. */
export function cellSelector(c: { cell?: string; sheet?: string }): string {
  const cell = `[data-cell="${CSS.escape(c.cell ?? '')}"]`;
  return c.sheet ? `[data-sheet="${CSS.escape(c.sheet)}"] ${cell}` : cell;
}
const CELL_OPEN = 'comment-cell-mark';
const CELL_RESOLVED = 'comment-cell-mark comment-cell-mark--resolved';

/** One point in the document text: a text node and a character offset in it. */
interface TextPoint { node: Text; offset: number }

/**
 * Finds `quote` in `root` across text nodes, ignoring all whitespace: a selection crosses bold,
 * links and paragraphs, and its newlines don't match the DOM's.
 * Best-effort, for the "Ask about this" chip flash only; comment highlights use `resolveSelector`.
 */
export function findQuote(root: HTMLElement, quote: string): { start: TextPoint; end: TextPoint } | null {
  const needle = quote.replace(/\s+/g, '');
  if (!needle) return null;
  const points: TextPoint[] = [];
  let compact = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let drawn: Element | null = null;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    // A typeset formula counts as the text it was written as (what a quote of it holds), once.
    const formula: HTMLElement | null = n.parentElement?.closest<HTMLElement>('[data-math]') ?? null;
    if (formula) {
      if (formula === drawn) continue;
      drawn = formula;
      const source = (formula.dataset.copyPath ?? '').replace(/\s+/g, '');
      const inner = document.createTreeWalker(formula, NodeFilter.SHOW_TEXT);
      let last = n;
      for (let t = inner.nextNode() as Text | null; t; t = inner.nextNode() as Text | null) last = t;
      for (let i = 0; i < source.length; i++) {
        points.push(i < source.length - 1 ? { node: n, offset: 0 } : { node: last, offset: last.data.length - 1 });
      }
      compact += source;
      continue;
    }
    const text = n.data;
    for (let i = 0; i < text.length; i++) {
      if (/\s/.test(text[i])) continue;
      compact += text[i];
      points.push({ node: n, offset: i });
    }
  }
  const idx = compact.indexOf(needle);
  if (idx === -1) return null;
  const last = points[idx + needle.length - 1];
  return { start: points[idx], end: { node: last.node, offset: last.offset + 1 } };
}

/**
 * What one highlight pass changed, so the next pass can put the page back EXACTLY as React left
 * it. Never `normalize()` or rebuild text nodes: React holds references to them, and its later
 * updates would go to detached nodes. Only remove what this hook created.
 */
interface WrapRecord {
  /** Nodes this hook created (marks and split-off text pieces). */
  created: Set<Node>;
  /** React-owned text nodes this hook split: their text before the split,
   *  and what the split left in them (to tell whether React changed them). */
  splits: Map<Text, { original: string; left: string }>;
  /** Every piece cut from a text node, keyed by the node the pass started
   *  from, with where each piece began in it (see `locate`). */
  pieces: Map<Text, Array<{ node: Text; base: number }>>;
  /** Piece → the node it was cut from and where it began in it. */
  origin: Map<Text, { root: Text; base: number }>;
}
const wrapRecords = new WeakMap<HTMLElement, WrapRecord>();

/** Undoes the previous pass in `root` (see `WrapRecord`). */
function unwrapAll(root: HTMLElement): void {
  const record = wrapRecords.get(root);
  if (!record) return;
  wrapRecords.delete(root);
  // Marks first: their children (React's own nodes or our pieces) go back
  // exactly where the mark stood.
  for (const node of record.created) {
    if (node instanceof HTMLElement && node.parentNode) node.replaceWith(...Array.from(node.childNodes));
  }
  for (const node of record.created) {
    if (!(node instanceof HTMLElement)) node.parentNode?.removeChild(node);
  }
  for (const [text, { original, left }] of record.splits) {
    // Only restore a node React hasn't rewritten since the split — if it
    // has, React's newer text wins and our pieces (already removed) are gone.
    if (text.data === left) text.data = original;
  }
}

/**
 * Where a point read before this pass lives now: wrapping CUTS text nodes, so a later comment in
 * the same run of text must be followed into the right piece.
 * `isEnd`: an end point exactly on a cut belongs to the piece BEFORE it.
 */
function locate(p: TextPoint, record: WrapRecord, isEnd = false): TextPoint {
  const pieces = record.pieces.get(p.node as Text);
  if (!pieces) return p;
  for (const { node, base } of pieces) {
    const rel = p.offset - base;
    if (isEnd ? rel > 0 && rel <= node.data.length : rel >= 0 && rel < node.data.length) return { node, offset: rel };
  }
  return p;
}

/** `node.splitText(at)`, recorded so `locate` can follow points into the new piece. */
function split(node: Text, at: number, record: WrapRecord): Text {
  const from = record.origin.get(node) ?? { root: node, base: 0 };
  const piece = node.splitText(at);
  const info = { root: from.root, base: from.base + at };
  record.origin.set(piece, info);
  if (!record.pieces.has(from.root)) record.pieces.set(from.root, [{ node: from.root, base: 0 }]);
  record.pieces.get(from.root)!.push({ node: piece, base: info.base });
  record.created.add(piece);
  return piece;
}

/** Wraps [start, end) in one `<mark>` per text node it touches, recording
 *  every change in `record`. */
function wrapSegments(root: HTMLElement, start: TextPoint, end: TextPoint, make: () => HTMLElement, record: WrapRecord): HTMLElement[] {
  // Collect first: splitting mid-walk makes a TreeWalker skip or revisit. The walk starts at
  // start.node, not the top, or the pass grows with comments × document length.
  const nodes: Text[] = [];
  if (!root.contains(start.node)) return [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  walker.currentNode = start.node;
  for (let n: Text | null = start.node; n; n = walker.nextNode() as Text | null) {
    nodes.push(n);
    if (n === end.node) break;
  }
  const out: HTMLElement[] = [];
  for (const node of nodes) {
    const from = node === start.node ? start.offset : 0;
    const to = node === end.node ? end.offset : node.data.length;
    // Skip whitespace-only pieces: the "\n" nodes between blocks would become tinted blobs.
    if (!node.data.slice(from, to).trim()) continue;
    if ((from > 0 || to < node.data.length) && !record.created.has(node) && !record.splits.has(node)) {
      record.splits.set(node, { original: node.data, left: '' });
    }
    let target = node;
    if (to < target.data.length) split(target, to, record);
    if (from > 0) target = split(target, from, record);
    const mark = make();
    record.created.add(mark);
    target.parentNode?.insertBefore(mark, target);
    mark.appendChild(target);
    out.push(mark);
  }
  return out;
}

// Set by CommentableDocument while a big file is still being drawn in slices.
const LOADING_ATTR = 'data-doc-loading';

/**
 * Wraps each comment's quote in <mark>s (one per text node, sharing `data-comment-id`), or tags
 * its cell. Returns every segment per comment: `[0]` for position, all for hover state.
 * A comment that can't be anchored gets no mark and status 'detached'.
 */
export function useQuoteMarks(
  containerRef: RefObject<HTMLElement | null>,
  comments: DocComment[],
): Map<string, HTMLElement[]> {
  const [marks, setMarks] = useState<Map<string, HTMLElement[]>>(new Map());
  // Keyed on `anchorSignature`, not `comments`: typing a note republishes the array per
  // keystroke, and this pass is whole-document (performance.md rule 5).
  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  const signature = anchorSignature(comments);
  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root) {
      setMarks(new Map());
      return;
    }
    // Word and Excel render asynchronously and tab switches swap every cell, so re-run on DOM
    // changes. Paused during our own pass, or <mark> wrapping would re-trigger it.
    const observer = new MutationObserver(() => pass());
    const pass = () => {
      // Still drawing in slices: the loading attribute's removal fires this again.
      if (root.hasAttribute(LOADING_ATTR)) return;
      observer.disconnect();
      setMarks(markAll(root, commentsRef.current));
      observer.takeRecords();
      observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: [LOADING_ATTR] });
    };
    // Watch the loading flag from the start, so finishing the draw triggers the first real pass.
    observer.observe(root, { attributes: true, attributeFilter: [LOADING_ATTR] });
    pass();
    return () => {
      observer.disconnect();
      // Leave nothing behind for React to trip over.
      unwrapAll(root);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- commentsRef always holds the latest comments; signature (not the array reference) is the real re-anchor trigger, see the WHY above
  }, [containerRef, signature]);
  return marks;
}

/**
 * `root`'s text with the DOM position of every character. Whitespace is kept (unlike `findQuote`):
 * `resolveSelector`'s offsets index the original text, the same model build-menu.ts saves from.
 */
function collectText(root: Node): { text: string; points: TextPoint[] } {
  let text = '';
  const points: TextPoint[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    // Must skip the same nodes as build-menu.ts's rangeTextOffsets.
    if (isAnchorSkipped(n)) continue;
    const s = n.data;
    for (let i = 0; i < s.length; i++) {
      text += s[i];
      points.push({ node: n, offset: i });
    }
  }
  return { text, points };
}

// Past this size nothing is anchored, so per-pass cost stays bounded (performance.md rule 4).
// Shared with use-code-comment-anchors.ts.
export const MAX_ANCHOR_TEXT_CHARS = 2_000_000;

/** The element whose text the quote was saved from (build-menu.ts's `selectionOffsets`):
 *  'raw' is the <pre>, 'rendered' the whole content column. */
function textRootFor(root: HTMLElement): HTMLElement | null {
  return root.getAttribute('data-artifact-source') === 'raw' ? root.querySelector('pre') : root;
}

/** The rendered grid, read once per pass: querying per comment grows with comments × cells. */
interface GridIndex {
  /** The FIRST `[data-sheet]`'s name and cells, what `cellStatus` checks against. */
  activeSheet: string | undefined;
  activeCells: Set<string> | null;
  /** First `[data-cell]` per address anywhere in root (`cellSelector` with
   *  no sheet), and per sheet name under that sheet's containers. */
  anyCell: Map<string, HTMLElement>;
  bySheet: Map<string, Map<string, HTMLElement>>;
}

function indexGrid(root: HTMLElement): GridIndex {
  const anyCell = new Map<string, HTMLElement>();
  root.querySelectorAll<HTMLElement>('[data-cell]').forEach((el) => {
    const addr = el.getAttribute('data-cell');
    if (addr !== null && !anyCell.has(addr)) anyCell.set(addr, el);
  });
  const bySheet = new Map<string, Map<string, HTMLElement>>();
  let activeSheet: string | undefined;
  let activeCells: Set<string> | null = null;
  root.querySelectorAll<HTMLElement>('[data-sheet]').forEach((sheetEl, i) => {
    const name = sheetEl.getAttribute('data-sheet') ?? '';
    const cells = bySheet.get(name) ?? new Map<string, HTMLElement>();
    bySheet.set(name, cells);
    const addrs = i === 0 ? new Set<string>() : null;
    sheetEl.querySelectorAll<HTMLElement>('[data-cell]').forEach((el) => {
      const addr = el.getAttribute('data-cell');
      if (addr === null) return;
      if (!cells.has(addr)) cells.set(addr, el);
      addrs?.add(addr);
    });
    if (i === 0) { activeSheet = name || undefined; activeCells = addrs; }
  });
  return { activeSheet, activeCells, anyCell, bySheet };
}

/** The element `root.querySelector(cellSelector(c))` would return. */
function cellElement(grid: GridIndex, c: { cell?: string; sheet?: string }): HTMLElement | undefined {
  const addr = c.cell ?? '';
  return c.sheet ? grid.bySheet.get(c.sheet)?.get(addr) : grid.anyCell.get(addr);
}

/** XlsxView renders only the active tab, so a cell on another tab returns `undefined`
 *  (leave its status alone), never 'detached'. */
function cellStatus(grid: GridIndex, sel: CellSelector): 'anchored' | 'detached' | undefined {
  if (!grid.activeCells) return undefined;
  if (sel.sheet && sel.sheet !== grid.activeSheet) return undefined;
  const present = new Set<string>();
  if (grid.activeCells.has(sel.cell)) present.add(cellSelectorKey(sel));
  return resolveCellSelector(sel, present);
}

function markAll(root: HTMLElement, comments: DocComment[]): Map<string, HTMLElement[]> {
  // Undo the previous pass first so re-highlighting never nests <mark>s
  // inside <mark>s as comments/content change — and never merges React's own
  // text nodes (see `WrapRecord`).
  unwrapAll(root);
  root.querySelectorAll<HTMLElement>(`[${CELL_ATTR}]`).forEach((el) => {
    el.removeAttribute(CELL_ATTR);
    el.removeAttribute('data-comment-id');
    el.classList.remove(...CELL_RESOLVED.split(' '), ...ACTIVE_CLASSES);
  });
  const record: WrapRecord = { created: new Set(), splits: new Map(), pieces: new Map(), origin: new Map() };
  const found = new Map<string, HTMLElement[]>();

  // Cell comments (spreadsheets): §2.2's trivial presence check.
  const grid = comments.some((c) => c.cell) ? indexGrid(root) : null;
  for (const c of comments) {
    if (!c.cell || !grid) continue;
    const status = cellStatus(grid, { type: 'CellSelector', cell: c.cell, sheet: c.sheet });
    if (status) setCommentStatus(c.id, status);
    const td = cellElement(grid, c);
    if (!td) continue;
    td.setAttribute(CELL_ATTR, '');
    td.setAttribute('data-comment-id', c.id);
    td.classList.add(...(c.resolved ? CELL_RESOLVED : CELL_OPEN).split(' '));
    found.set(c.id, [td]);
  }

  // Text comments resolve against the same rendered text their selector was captured from.
  const textComments = comments.filter((c) => !c.cell && c.quote);
  const textRoot = textComments.length ? textRootFor(root) : null;
  if (textRoot) {
    const { text, points } = collectText(textRoot);
    if (text.length > MAX_ANCHOR_TEXT_CHARS) {
      // 'unchecked', never 'detached': the text may well still be there.
      for (const c of textComments) setCommentStatus(c.id, 'unchecked');
    } else {
      for (const c of textComments) {
        const sel: TextQuoteSelector = {
          type: 'TextQuoteSelector',
          exact: c.quote,
          prefix: c.selectorPrefix ?? '',
          suffix: c.selectorSuffix ?? '',
          occurrence: c.selectorOccurrence ?? 0,
        };
        const resolved = resolveSelector(text, sel);
        if (resolved === 'detached') {
          // Stays in the list, just unmarked.
          setCommentStatus(c.id, 'detached');
          continue;
        }
        setCommentStatus(c.id, 'anchored');
        const startPoint = points[resolved.start];
        const lastPoint = points[resolved.end - 1];
        if (!startPoint || !lastPoint) continue;
        // `locate`: earlier comments in this pass may have cut these nodes.
        const endPoint = locate({ node: lastPoint.node, offset: lastPoint.offset + 1 }, record, true);
        const segs = wrapSegments(textRoot, locate(startPoint, record), endPoint, () => {
          const mark = document.createElement('mark');
          mark.setAttribute(MARK_ATTR, '');
          mark.setAttribute('data-comment-id', c.id);
          mark.className = c.resolved ? MARK_RESOLVED : MARK_OPEN;
          return mark;
        }, record);
        if (segs.length) found.set(c.id, segs);
      }
    }
  }
  if (record.created.size) {
    for (const [text, entry] of record.splits) entry.left = text.data;
    wrapRecords.set(root, record);
  }
  return found;
}

/** One rect spanning every segment — anchors hover cards below the WHOLE
 *  quote, not just its first line. */
export function segmentsRect(segs: HTMLElement[]): DOMRect {
  const rects = segs.map((s) => s.getBoundingClientRect());
  const left = Math.min(...rects.map((r) => r.left));
  const top = Math.min(...rects.map((r) => r.top));
  const right = Math.max(...rects.map((r) => r.right));
  const bottom = Math.max(...rects.map((r) => r.bottom));
  return new DOMRect(left, top, right - left, bottom - top);
}
