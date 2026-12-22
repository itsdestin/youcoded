import { useCallback, useMemo, useRef, useState } from 'react';
import type React from 'react';
import {
  clampOffset, fitScale, ladderFor, stepScale, zoomAtPoint, type Offset, type Sizes,
} from './zoom-math';

/** A press only becomes a pan after this much travel, so a slightly shaky click
 *  is still a click and never nudges the picture. */
export const DRAG_THRESHOLD_PX = 4;

/**
 * Zoom + pan state for a picture-like artifact, from container and content sizes. Scale is
 * `null` while fitted, so a pane resize re-fits.
 */
export function useZoomPan(sizes: Sizes) {
  const fit = fitScale(sizes);
  const [scale, setScale] = useState<number | null>(null);
  const [offset, setOffset] = useState<Offset>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  // Clamped at read time: widening the pane raises the fit above a stored scale.
  const current = Math.max(fit, scale ?? fit);
  const rungs = useMemo(() => ladderFor(fit), [fit]);
  const ceiling = rungs.length ? rungs[rungs.length - 1] : fit;

  const drag = useRef<{ id: number; startX: number; startY: number; base: Offset; live: boolean } | null>(null);
  // Two-pointer pinch: WebView zoom is disabled, so this is a phone's only pinch.
  const pinch = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStart = useRef<{ dist: number; scale: number } | null>(null);

  const applyScale = useCallback((next: number, anchor?: { x: number; y: number }) => {
    const clamped = Math.max(fit, Math.min(ceiling, next));
    // Store null at fit, so a later resize re-fits.
    const store = clamped <= fit + 1e-6 ? null : clamped;
    if (!anchor) {
      setScale(store);
      setOffset((o) => clampOffset(o, clamped, sizes));
      return;
    }
    const res = zoomAtPoint({ scale: current, offset }, clamped, anchor, sizes);
    setScale(res.scale <= fit + 1e-6 ? null : res.scale);
    setOffset(res.offset);
  }, [current, offset, fit, ceiling, sizes]);

  const zoomIn = useCallback(() => applyScale(stepScale(current, fit, 1)), [applyScale, current, fit]);
  const zoomOut = useCallback(() => applyScale(stepScale(current, fit, -1)), [applyScale, current, fit]);
  const reset = useCallback(() => { setScale(null); setOffset({ x: 0, y: 0 }); }, []);

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    pinch.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch.current.size === 2) {
      const [a, b] = [...pinch.current.values()];
      pinchStart.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), scale: current };
      drag.current = null;      // a second finger ends any drag in progress
      return;
    }
    if (current <= fit + 1e-6) return;   // nothing to pan while fitted
    // A press starting on a control is not a drag: capturing the pointer would swallow the
    // button's click.
    if ((e.target as Element | null)?.closest?.('[data-loupe-block], button, input, a')) return;
    drag.current = { id: e.pointerId, startX: e.clientX, startY: e.clientY, base: offset, live: false };
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
  }, [current, fit, offset]);

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    if (pinch.current.has(e.pointerId)) pinch.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinchStart.current && pinch.current.size === 2) {
      const [a, b] = [...pinch.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist > 0 && pinchStart.current.dist > 0) {
        const rect = (e.currentTarget as Element).getBoundingClientRect();
        applyScale(pinchStart.current.scale * (dist / pinchStart.current.dist), {
          x: (a.x + b.x) / 2 - rect.left,
          y: (a.y + b.y) / 2 - rect.top,
        });
      }
      return;
    }
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.live && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    d.live = true;
    setDragging(true);
    setOffset(clampOffset({ x: d.base.x + dx, y: d.base.y + dy }, current, sizes));
  }, [applyScale, current, sizes]);

  const onPointerUp = useCallback((e: React.PointerEvent) => {
    // Release explicitly so nothing waits on a captured pointer.
    (e.currentTarget as Element).releasePointerCapture?.(e.pointerId);
    pinch.current.delete(e.pointerId);
    if (pinch.current.size < 2) pinchStart.current = null;
    if (drag.current?.id === e.pointerId) drag.current = null;
    setDragging(false);
  }, []);

  const onWheel = useCallback((e: React.WheelEvent) => {
    if (!e.ctrlKey) return;   // plain wheel belongs to the viewer (pan or scroll)
    // hooks/useZoomControls.ts skips [data-zoomable], so only this zoom runs over a picture.
    const rect = (e.currentTarget as Element).getBoundingClientRect();
    applyScale(current * Math.exp(-e.deltaY / 300), {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    });
  }, [applyScale, current]);

  return {
    scale: current,
    fit,
    isFit: current <= fit + 1e-6,
    percent: Math.round(current * 100),
    canZoomIn: current < ceiling - 1e-6,
    canZoomOut: current > fit + 1e-6,
    offset,
    dragging,
    zoomIn,
    zoomOut,
    reset,
    bind: { onPointerDown, onPointerMove, onPointerUp, onWheel },
  };
}
