// The geometry behind a finger's selection: the word under a point, where a selection starts and ends on screen.
import { isChrome } from './build-menu';

export type Edge = 'start' | 'end';
export interface EdgeSpot { x: number; top: number; bottom: number }

const SURFACES = '.chat-scroll, [data-conversation-id], [data-artifact-viewer]';

export function surfaceOf(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : node?.parentElement;
  return el?.closest<HTMLElement>(SURFACES) ?? null;
}

/** The letter under a point, looking through the drag markers, whose touch areas cover the words near them. */
export function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  const markers = [...document.querySelectorAll<HTMLElement>('[data-selection-handle]')];
  for (const m of markers) m.style.pointerEvents = 'none';
  try { return caretFromPoint(x, y); } finally { for (const m of markers) m.style.pointerEvents = ''; }
}

function caretFromPoint(x: number, y: number): { node: Node; offset: number } | null {
  if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(x, y);
    return p ? { node: p.offsetNode, offset: p.offset } : null;
  }
  const r = document.caretRangeFromPoint?.(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : null;
}

export function wordRange(node: Node, offset: number): Range | null {
  if (node.nodeType !== Node.TEXT_NODE) return null;
  const text = node.nodeValue ?? '';
  for (const part of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)) {
    const end = part.index + part.segment.length;
    // The caret after a word's last letter still means that word.
    if (!part.isWordLike || offset < part.index || offset > end) continue;
    const range = document.createRange();
    range.setStart(node, part.index);
    range.setEnd(node, end);
    return range;
  }
  return null;
}

export function scrollerOf(el: Element | null): Element | null {
  for (let e = el; e; e = e.parentElement) {
    if (e.scrollHeight > e.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(e).overflowY)) return e;
  }
  return null;
}

function selectedTexts(range: Range): Text[] {
  const root = range.commonAncestorContainer;
  if (root.nodeType === Node.TEXT_NODE) return [root as Text];
  const texts: Text[] = [];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) if (range.intersectsNode(walk.currentNode)) texts.push(walk.currentNode as Text);
  // Buttons among the words are never selected.
  const words = texts.filter((t) => t.parentElement && !isChrome(t.parentElement));
  return words.length ? words : texts;
}

/** Where the selected part of one piece of text is drawn, one box per line. */
function lettersOf(t: Text, range: Range): DOMRect[] {
  const from = t === range.startContainer ? range.startOffset : 0;
  const to = t === range.endContainer ? range.endOffset : t.length;
  if (to <= from || !t.data.slice(from, to).trim()) return [];
  const letters = document.createRange();
  letters.setStart(t, from);
  letters.setEnd(t, to);
  const rects = [...letters.getClientRects()].filter((r) => r.height > 0);
  // Shortened text ("Report + mock…") measures at its full length.
  const holder = t.parentElement;
  if (!holder || getComputedStyle(holder).overflowX === 'visible') return rects;
  const box = holder.getBoundingClientRect();
  return rects.filter((r) => r.left < box.right).map((r) => new DOMRect(r.left, r.top, Math.min(r.right, box.right) - r.left, r.height));
}

/** Every selected line. Text by text: a range's own boxes include whole paragraphs. */
export function textRects(range: Range): DOMRect[] {
  return selectedTexts(range).flatMap((t) => lettersOf(t, range));
}

/** Where one end of the selection is drawn. Measured on its first or last visible letter: a range ending
 *  on an element (Select all) has only that element's box, which is not where the words stop. */
export function edgeSpot(range: Range, edge: Edge): EdgeSpot | null {
  const texts = selectedTexts(range);
  if (edge === 'end') texts.reverse();
  for (const t of texts) {
    const rects = lettersOf(t, range);
    const r = edge === 'start' ? rects[0] : rects[rects.length - 1];
    if (r) return { x: edge === 'start' ? r.left : r.right, top: r.top, bottom: r.bottom };
  }
  return null;
}
