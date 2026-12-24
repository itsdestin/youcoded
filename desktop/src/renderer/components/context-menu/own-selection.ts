import { ownsSelection } from '../../touch-press';
import { scrollerOf, surfaceOf, textRects } from './touch-selection';

// A finger's selection, wherever it is kept: the browser's own, or on an iPhone a range of ours. WebKit drops, and never
// paints, a selection on words it may not select, so there it is only lent to the browser while something reads it.
let own: Range | null = null;
const CHANGED = 'youcoded:touch-selection';

export function selectedRange(): Range | null {
  if (ownsSelection()) return own && !own.collapsed && own.startContainer.isConnected ? own : null;
  const sel = window.getSelection();
  return sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
}

function keep(range: Range | null): void {
  own = range;
  document.dispatchEvent(new Event(CHANGED));
}

/** Selects from a fixed point to a moving one, in either order. */
export function selectBetween(from: { node: Node; offset: number }, to: { node: Node; offset: number }): void {
  if (!ownsSelection()) { window.getSelection()?.setBaseAndExtent(from.node, from.offset, to.node, to.offset); return; }
  const range = document.createRange();
  range.setStart(from.node, from.offset);
  // An end before the start collapses the range to that end.
  range.setEnd(to.node, to.offset);
  if (range.collapsed) range.setEnd(from.node, from.offset);
  keep(range);
}

export function clearSelected(): void {
  window.getSelection()?.removeAllRanges();
  if (own) keep(null);
}

export function onSelectedChange(run: () => void): () => void {
  const name = ownsSelection() ? CHANGED : 'selectionchange';
  document.addEventListener(name, run);
  return () => document.removeEventListener(name, run);
}

/** Runs `read` with our range as the browser's selection. Nothing is drawn before this returns, so the phone never
 *  sees it. `adopt` keeps what `read` selected instead (Select all). */
export function withBrowserSelection<T>(read: () => T, adopt = false): T {
  if (!ownsSelection()) return read();
  const root = document.documentElement;
  const sel = window.getSelection();
  delete root.dataset.ownSelection;
  try {
    if (own && sel) { sel.removeAllRanges(); sel.addRange(own.cloneRange()); }
    const result = read();
    if (adopt && sel?.rangeCount) keep(sel.getRangeAt(0).cloneRange());
    return result;
  } finally {
    sel?.removeAllRanges();
    root.dataset.ownSelection = '';
  }
}

/** Draws our range inside the page that scrolls it, so the colour moves with the words. Returns its removal. */
export function paintOwnSelection(): () => void {
  if (!ownsSelection() || !own) return () => {};
  const surface = surfaceOf(own.startContainer);
  const layer = document.createElement('div');
  layer.setAttribute('aria-hidden', 'true');
  layer.dataset.touchSelection = '';
  layer.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;z-index:1';
  (scrollerOf(surface) ?? surface ?? document.body).appendChild(layer);
  const draw = () => {
    const range = selectedRange();
    const from = layer.getBoundingClientRect();
    layer.replaceChildren(...(range ? textRects(range) : []).map((r) => {
      const mark = document.createElement('div');
      mark.style.cssText = `position:absolute;left:${r.left - from.left}px;top:${r.top - from.top}px;width:${r.width}px;height:${r.height}px;background:rgb(70 150 240 / 0.38)`;
      return mark;
    }));
  };
  draw();
  const off = onSelectedChange(draw);
  window.addEventListener('resize', draw);
  return () => { off(); window.removeEventListener('resize', draw); layer.remove(); };
}
