// The geometry behind a finger's selection: the word under a point, where a selection starts and ends on screen.
export type Edge = 'start' | 'end';
export interface EdgeSpot { x: number; top: number; bottom: number }

export const SURFACES = '.chat-scroll, [data-conversation-id], [data-artifact-viewer]';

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

/** Where one end of the selection is drawn. Measured on its first or last visible letter: a range ending
 *  on an element (Select all) has only that element's box, which is not where the words stop. */
export function edgeSpot(range: Range, edge: Edge): EdgeSpot | null {
  const root = range.commonAncestorContainer;
  const texts: Text[] = [];
  if (root.nodeType === Node.TEXT_NODE) texts.push(root as Text);
  else {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) if (range.intersectsNode(walk.currentNode)) texts.push(walk.currentNode as Text);
  }
  if (edge === 'end') texts.reverse();
  for (const t of texts) {
    const from = t === range.startContainer ? range.startOffset : 0;
    const to = t === range.endContainer ? range.endOffset : t.length;
    if (to <= from || !t.data.slice(from, to).trim()) continue;
    const letter = document.createRange();
    letter.setStart(t, from);
    letter.setEnd(t, to);
    const rects = [...letter.getClientRects()].filter((r) => r.height > 0);
    const r = edge === 'start' ? rects[0] : rects[rects.length - 1];
    if (r) return { x: edge === 'start' ? r.left : r.right, top: r.top, bottom: r.bottom };
  }
  return null;
}
