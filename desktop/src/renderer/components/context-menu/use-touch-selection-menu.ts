import { useEffect, useState } from 'react';
import { buildContextMenu, type MenuEntry } from './build-menu';
import { lastPressWasTouch, TEXT_FIELD } from '../../touch-press';

// A finger's selection gets no mouseup, so this waits for it (and its handles) to hold still.
const SETTLE_MS = 400;
// The phone's own bar already offers these, and works where the page's clipboard can't (plain http).
const PHONE_DOES = new Set(['cut', 'copy', 'paste']);
const SURFACES = '.chat-scroll, [data-conversation-id], [data-artifact-viewer]';

export type SelectionMenu = { x: number; y: number; selectionTop: number; entries: MenuEntry[]; anchor: Element };

function menuForSelection(): SelectionMenu | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !sel.toString().trim()) return null;
  const range = sel.getRangeAt(0);
  const node = range.startContainer;
  const el = node instanceof Element ? node : node.parentElement;
  if (!el || !el.closest(SURFACES) || el.closest(TEXT_FIELD)) return null;
  const all = buildContextMenu(el as HTMLElement) ?? [];
  // The phone's "Select all" takes the whole screen; ours names what it takes.
  const whole = el.closest('[data-artifact-viewer]') ? 'Select whole file' : 'Select message';
  const entries = all.flatMap((e) => (e.type === 'item' && !e.disabled && !PHONE_DOES.has(e.id)
    ? [e.id === 'select-all' ? { ...e, label: whole } : e] : []));
  if (!entries.length) return null;
  // jsdom has no range geometry.
  const rects = range.getClientRects?.();
  const first = rects?.length ? rects[0] : el.getBoundingClientRect();
  const last = rects?.length ? rects[rects.length - 1] : first;
  return { x: first.left, y: last.bottom, selectionTop: first.top, entries, anchor: el };
}

/** The app's own actions (Ask about this, Read aloud, Add comment) beside a finger's selection. */
export function useTouchSelectionMenu(): [SelectionMenu | null, () => void] {
  const [menu, setMenu] = useState<SelectionMenu | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Gone while the selection moves, so nothing sits under a dragged handle.
    const later = () => {
      if (timer) clearTimeout(timer);
      setMenu(null);
      timer = setTimeout(() => { timer = null; setMenu(menuForSelection()); }, SETTLE_MS);
    };
    const onSelection = () => { if (lastPressWasTouch()) later(); };
    const onScroll = () => {
      const sel = window.getSelection();
      if (lastPressWasTouch() && sel && !sel.isCollapsed) later();
    };
    document.addEventListener('selectionchange', onSelection);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('selectionchange', onSelection);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, []);

  return [menu, () => setMenu(null)];
}
