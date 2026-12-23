import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { caretAt, edgeSpot, surfaceOf, type Edge, type EdgeSpot } from './touch-selection';

const HIT = 44;
const DOT = 20;
// Dragging this close to the top or bottom of the page scrolls it.
const SCROLL_ZONE = 48;

type Spots = Record<Edge, EdgeSpot | null>;

function scrollerOf(el: Element | null): Element | null {
  for (let e = el; e; e = e.parentElement) {
    if (e.scrollHeight > e.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(e).overflowY)) return e;
  }
  return null;
}

function measure(range: Range): Spots {
  const box = scrollerOf(surfaceOf(range.startContainer))?.getBoundingClientRect();
  const shown = (s: EdgeSpot | null) => (s && box && (s.bottom < box.top || s.bottom > box.bottom + 2) ? null : s);
  return { start: shown(edgeSpot(range, 'start')), end: shown(edgeSpot(range, 'end')) };
}

/** Drag markers for a selection the app made. The phone draws its own only together with its own menu. */
export function TouchSelectionHandles({ range, onDragStart, onDragEnd }: {
  range: Range;
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  const [spots, setSpots] = useState<Spots>(() => measure(range));
  const [scrolling, setScrolling] = useState(false);
  const draggingRef = useRef(false);
  const startRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ onDragStart, onDragEnd });
  callbacks.current = { onDragStart, onDragEnd };

  useEffect(() => {
    const update = () => {
      const sel = window.getSelection();
      if (sel?.rangeCount && !sel.isCollapsed) setSpots(measure(sel.getRangeAt(0)));
    };
    update();
    // A page scrolls ahead of its script, so markers would trail the words: they wait for it to stop.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onScroll = () => {
      if (draggingRef.current) { update(); return; }
      setScrolling(true);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; update(); setScrolling(false); }, 150);
    };
    document.addEventListener('selectionchange', update);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', update);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('selectionchange', update);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', update);
    };
  }, [range]);

  useEffect(() => {
    const cleanups = ([['start', startRef.current], ['end', endRef.current]] as const).map(([edge, el]) => {
      if (!el) return () => {};
      let fixed: { node: Node; offset: number } | null = null;
      let lift = 0;
      let at = { x: 0, y: 0 };
      let frame = 0;
      const extend = () => {
        const caret = caretAt(at.x, at.y - lift);
        const surface = fixed && surfaceOf(fixed.node);
        if (!caret || !fixed || !surface || surfaceOf(caret.node) !== surface) return;
        if (caret.node === fixed.node && caret.offset === fixed.offset) return;
        window.getSelection()?.setBaseAndExtent(fixed.node, fixed.offset, caret.node, caret.offset);
      };
      const autoScroll = () => {
        const scroller = fixed && scrollerOf(surfaceOf(fixed.node));
        if (scroller) {
          const box = scroller.getBoundingClientRect();
          const by = at.y - lift < box.top + SCROLL_ZONE ? -6 : at.y > box.bottom - SCROLL_ZONE / 2 ? 6 : 0;
          if (by) { scroller.scrollTop += by; extend(); }
        }
        frame = requestAnimationFrame(autoScroll);
      };
      const down = (e: TouchEvent) => {
        const sel = window.getSelection();
        if (e.touches.length !== 1 || !sel?.rangeCount) return;
        e.preventDefault();
        e.stopPropagation();
        const now = sel.getRangeAt(0);
        const spot = edgeSpot(now, edge);
        fixed = edge === 'start' ? { node: now.endContainer, offset: now.endOffset } : { node: now.startContainer, offset: now.startOffset };
        at = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        // The finger is below the line it moves; keep that distance through the drag.
        lift = spot ? at.y - (spot.top + spot.bottom) / 2 : HIT / 2;
        draggingRef.current = true;
        callbacks.current.onDragStart();
        frame = requestAnimationFrame(autoScroll);
      };
      const move = (e: TouchEvent) => {
        if (!fixed) return;
        e.preventDefault();
        at = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        extend();
      };
      const up = (e: TouchEvent) => {
        if (!fixed) return;
        if (e.cancelable) e.preventDefault();
        fixed = null;
        draggingRef.current = false;
        cancelAnimationFrame(frame);
        callbacks.current.onDragEnd();
      };
      // Not React's: its touch listeners are passive, so the page would scroll under the drag.
      el.addEventListener('touchstart', down, { passive: false });
      el.addEventListener('touchmove', move, { passive: false });
      el.addEventListener('touchend', up);
      el.addEventListener('touchcancel', up);
      return () => {
        cancelAnimationFrame(frame);
        el.removeEventListener('touchstart', down);
        el.removeEventListener('touchmove', move);
        el.removeEventListener('touchend', up);
        el.removeEventListener('touchcancel', up);
      };
    });
    return () => cleanups.forEach((c) => c());
  }, []);

  // On an accent-coloured bubble an accent marker reads as an empty outline, so the two colours swap.
  const swap = !!range.startContainer.parentElement?.closest('.user-bubble');
  const marker = (edge: Edge, ref: React.RefObject<HTMLDivElement | null>) => {
    const s = spots[edge];
    return (
      <div ref={ref} data-selection-handle={edge} aria-hidden="true" className="fixed select-none"
        style={{ left: (s?.x ?? 0) - (edge === 'start' ? HIT - 10 : 10), top: s?.bottom ?? 0, width: HIT, height: HIT, zIndex: 99, touchAction: 'none', visibility: s && !scrolling ? 'visible' : 'hidden' }}>
        <div className="absolute top-0" style={{
          // Not `bg-accent`: wallpaper themes make that class see-through.
          backgroundColor: swap ? 'var(--on-accent)' : 'var(--accent)',
          boxShadow: `0 0 0 1.5px ${swap ? 'var(--accent)' : 'var(--on-accent)'}`, width: DOT, height: DOT, [edge === 'start' ? 'right' : 'left']: 10,
          borderRadius: edge === 'start' ? '50% 0 50% 50%' : '0 50% 50% 50%',
        }} />
      </div>
    );
  };
  return createPortal(<>{marker('start', startRef)}{marker('end', endRef)}</>, document.body);
}
