import { useCallback, useEffect, useRef, useState } from 'react';
import { buildContextMenu, type MenuEntry } from './build-menu';
import { caretAt, edgeSpot, surfaceOf, wordRange } from './touch-selection';
import { visibleArea, type KeepClear } from './place-menu';
import { clearSelected, onSelectedChange, paintOwnSelection, selectBetween, selectedRange, withBrowserSelection } from './own-selection';

type OpenMenu = { x: number; y: number; entries: MenuEntry[]; clear?: KeepClear };

// A drag marker hangs under its line and leans outward; this leaves room for the thumb on it.
const MARKER_ROOM = 34;
const MARKER_IN = 14;
const GAP = 8;
const SCROLL_SETTLE_MS = 200;
// A resting finger wobbles this much.
const SLOP = 10;

const elementOf = (n: Node) => (n instanceof HTMLElement ? n : n.parentElement);

/** A finger's selection, run by the app: the phone draws drag markers only together with its own menu,
 *  and setting the selection from code is what makes it put both away. */
export function useTouchSelection(setMenu: (menu: OpenMenu | null) => void) {
  const [range, setRange] = useState<Range | null>(null);
  const active = useRef(false);
  const dragging = useRef(false);
  const lastX = useRef(0);
  const slide = useRef<((e: TouchEvent) => void) | null>(null);
  const down = useRef(false);

  // Always attached: a browser decides when the finger lands whether a page may stop its scroll,
  // so a listener added once the hold is known comes too late.
  useEffect(() => {
    const onMove = (e: TouchEvent) => slide.current?.(e);
    const onTouch = (e: TouchEvent) => { down.current = e.touches.length > 0; };
    window.addEventListener('touchmove', onMove, { capture: true, passive: false });
    for (const k of ['touchstart', 'touchend', 'touchcancel'] as const) window.addEventListener(k, onTouch, { capture: true, passive: true });
    return () => {
      window.removeEventListener('touchmove', onMove, true);
      for (const k of ['touchstart', 'touchend', 'touchcancel'] as const) window.removeEventListener(k, onTouch, true);
    };
  }, []);

  const clear = useCallback(() => {
    active.current = false;
    dragging.current = false;
    setRange(null);
    setMenu(null);
  }, [setMenu]);

  const open = useCallback(() => {
    const now = selectedRange();
    if (!active.current || dragging.current || !now) return;
    const target = elementOf(now.startContainer);
    const start = edgeSpot(now, 'start');
    const end = edgeSpot(now, 'end');
    const area = visibleArea();
    if (!target || !start || !end || end.bottom < area.top || start.top > area.top + area.height) return;
    const entries = withBrowserSelection(() => buildContextMenu(target))?.map((entry): MenuEntry => {
      if (entry.type !== 'item') return entry;
      return { ...entry, run: () => {
        const all = entry.id === 'select-all';
        void withBrowserSelection(entry.run, all);
        if (all) { setTimeout(open, 0); return; }
        clearSelected();
        clear();
      } };
    });
    if (!entries) return;
    const box = now.getBoundingClientRect();
    const words = { left: box.left, right: box.right, top: start.top, bottom: end.bottom };
    setMenu({ x: lastX.current, y: end.bottom, entries, clear: {
      words,
      room: { ...words, top: start.top - GAP, bottom: end.bottom + MARKER_ROOM },
      markers: [
        { left: start.x - MARKER_ROOM, right: start.x + MARKER_IN, top: start.top, bottom: start.bottom + MARKER_ROOM },
        { left: end.x - MARKER_IN, right: end.x + MARKER_ROOM, top: end.top, bottom: end.bottom + MARKER_ROOM },
      ],
    } });
  }, [clear, setMenu]);

  const hold = useCallback((target: HTMLElement, x: number, y: number): boolean => {
    if (!surfaceOf(target)) return false;
    const caret = caretAt(x, y);
    const word = caret && wordRange(caret.node, caret.offset);
    if (!word || !buildContextMenu(target)) return false;
    const first = { node: word.startContainer, offset: word.startOffset };
    const last = { node: word.endContainer, offset: word.endOffset };
    selectBetween(first, last);
    active.current = true;
    lastX.current = x;
    setRange(word);
    open();
    // Windows reports a hold only once the finger has lifted: nothing is left to slide, and the next swipe must scroll.
    if (!down.current) return true;
    // The same finger may slide on without lifting: that stretches the selection from the held word.
    slide.current = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!t || (!dragging.current && Math.hypot(t.clientX - x, t.clientY - y) < SLOP)) return;
      if (e.cancelable) e.preventDefault();
      if (!dragging.current) { dragging.current = true; setMenu(null); }
      const to = caretAt(t.clientX, t.clientY);
      if (!to || surfaceOf(to.node) !== surfaceOf(word.startContainer)) return;
      const back = word.comparePoint(to.node, to.offset) < 0;
      const inside = word.comparePoint(to.node, to.offset) === 0;
      if (inside) selectBetween(first, last);
      else selectBetween(back ? last : first, to);
    };
    const onLift = () => {
      slide.current = null;
      window.removeEventListener('touchend', onLift, true);
      window.removeEventListener('touchcancel', onLift, true);
      if (dragging.current) { dragging.current = false; open(); }
    };
    window.addEventListener('touchend', onLift, true);
    window.addEventListener('touchcancel', onLift, true);
    return true;
  }, [open, setMenu]);

  useEffect(() => {
    if (!range) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; open(); }, SCROLL_SETTLE_MS);
    };
    const onScroll = (e: Event) => {
      const at = selectedRange()?.startContainer;
      if (!at || !(e.target instanceof Node) || !e.target.contains(at)) return;
      setMenu(null);
      settle();
    };
    const onResize = () => { setMenu(null); settle(); };
    const onDown = (e: MouseEvent) => {
      if ((e.target as Element | null)?.closest?.('[role="menu"]')) return;
      clearSelected();
      clear();
    };
    const offSelected = onSelectedChange(() => { if (active.current && !selectedRange()) clear(); });
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    // Capture: an open menu stops the tap that closes it.
    window.addEventListener('mousedown', onDown, true);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('mousedown', onDown, true);
      offSelected();
    };
  }, [range, open, clear, setMenu]);

  useEffect(() => (range ? paintOwnSelection() : undefined), [range]);

  const dragStart = useCallback(() => { dragging.current = true; setMenu(null); }, [setMenu]);
  const dragEnd = useCallback(() => { dragging.current = false; open(); }, [open]);
  const end = useCallback(() => { if (active.current) { clearSelected(); clear(); } }, [clear]);
  return { range, hold, end, dragStart, dragEnd };
}
