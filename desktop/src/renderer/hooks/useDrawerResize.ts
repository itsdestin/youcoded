// The skills drawer's handle: drag to any height, click for full/back, drag down to close.
// Every open starts at the default height; nothing is persisted.
// The drawer is ALWAYS laid out at full height and only slides (transform): resizing it
// re-rendered every card per finger move, and growing on drag start froze a frame on phones.
// CommandDrawer pads the list by `hiddenPx`.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';

const DEFAULT_SHARE = 0.7;
/** Room so the window's top bar stays visible. */
const TOP_GAP_PX = 48;
/** Release below this closes. */
const MIN_PX = 160;
/** Less movement than this is a click. */
const CLICK_SLOP_PX = 4;

export function useDrawerResize(open: boolean, onClose: () => void) {
  // null = default height; else dragged or clicked pixels.
  const [heightPx, setHeightPx] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  // Followed only while open (performance.md rule 2).
  const [winH, setWinH] = useState(() => window.innerHeight);
  const drag = useRef<{ startY: number; startH: number; moved: boolean; h: number } | null>(null);
  const drawerRef = useRef<HTMLDivElement>(null);

  // Reset on open AND close, or the next open draws a frame at the old height.
  useEffect(() => { setHeightPx(null); }, [open]);
  useEffect(() => {
    if (!open) return;
    const onResize = () => setWinH(window.innerHeight);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open]);

  const maxPx = Math.max(MIN_PX, winH - TOP_GAP_PX);
  // Capped by the window as it is now.
  const visiblePx = Math.min(maxPx, heightPx ?? Math.round(winH * DEFAULT_SHARE));
  const isMax = visiblePx >= maxPx - 1;

  const toggleMax = useCallback(() => {
    setHeightPx(h => (h !== null && h >= window.innerHeight - TOP_GAP_PX - 1 ? null : window.innerHeight - TOP_GAP_PX));
  }, []);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    drag.current = { startY: e.clientY, startH: visiblePx, moved: false, h: visiblePx };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dy = d.startY - e.clientY;
    if (!d.moved && Math.abs(dy) < CLICK_SLOP_PX) return;
    if (!d.moved) { d.moved = true; setDragging(true); }
    // Follows the finger below MIN_PX, never past the top gap. Written to the element: no renders.
    d.h = Math.max(40, Math.min(maxPx, d.startH + dy));
    const el = drawerRef.current;
    if (el) el.style.transform = `translateY(${maxPx - d.h}px)`;
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setDragging(false);
    if (!d) return;
    if (!d.moved) { toggleMax(); return; }
    const h = d.startH + (d.startY - e.clientY);
    if (h < MIN_PX) { onClose(); return; }
    setHeightPx(d.h);
  };
  // Cancel must not run the drop: Android can take a touch mid-drag and would close the drawer.
  const onPointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setDragging(false);
    if (d?.moved) setHeightPx(Math.max(MIN_PX, d.h));
  };
  // Enter/Space = click; arrows nudge a tenth of the window.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleMax(); return; }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const step = Math.round(window.innerHeight / 10) * (e.key === 'ArrowUp' ? 1 : -1);
    setHeightPx(Math.max(MIN_PX, Math.min(maxPx, visiblePx + step)));
  };

  // Follows a drag at once, otherwise eases.
  const style: CSSProperties = {
    height: `${maxPx}px`,
    transform: open ? `translateY(${maxPx - visiblePx}px)` : 'translateY(100%)',
    transitionDuration: dragging ? '0s' : undefined,
  };

  return {
    drawerRef,
    dragging,
    isMax,
    /** Full height, slid down so `visiblePx` shows. */
    style,
    visiblePx,
    /** Drawer height below the screen edge. */
    hiddenPx: maxPx - visiblePx,
    handleProps: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onKeyDown },
  };
}
