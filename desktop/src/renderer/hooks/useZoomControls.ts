import { useState, useRef, useEffect, useCallback } from 'react';

/** Window event carrying the new percentage, for a zoom readout elsewhere (Appearance's "Text size"). */
export const ZOOM_CHANGED = 'youcoded:zoom';

// Zoom: Ctrl+/-/0, trackpad pinch and the overlay state. Handler refs are reassigned every
// render so the once-registered listeners see the latest callbacks.
export function useZoomControls() {
  const [zoomPercent, setZoomPercent] = useState(100);
  const [zoomVisible, setZoomVisible] = useState(false);
  const zoomHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Electron may have persisted a zoom level.
  useEffect(() => {
    window.claude?.zoom?.get?.().then((p: number) => {
      if (p && p !== 100) setZoomPercent(p);
    }).catch(() => {});
  }, []);

  const showZoom = useCallback((percent: number) => {
    setZoomPercent(percent);
    window.dispatchEvent(new CustomEvent(ZOOM_CHANGED, { detail: percent }));
    setZoomVisible(true);
    if (zoomHideTimer.current) clearTimeout(zoomHideTimer.current);
    zoomHideTimer.current = setTimeout(() => setZoomVisible(false), 1500);
  }, []);

  const handleZoomIn = useCallback(async () => {
    const percent = await window.claude.zoom.zoomIn();
    showZoom(percent);
  }, [showZoom]);

  const handleZoomOut = useCallback(async () => {
    const percent = await window.claude.zoom.zoomOut();
    showZoom(percent);
  }, [showZoom]);

  const handleZoomReset = useCallback(async () => {
    const percent = await window.claude.zoom.reset();
    showZoom(percent);
  }, [showZoom]);

  const zoomInRef = useRef(handleZoomIn);
  const zoomOutRef = useRef(handleZoomOut);
  const zoomResetRef = useRef(handleZoomReset);
  zoomInRef.current = handleZoomIn;
  zoomOutRef.current = handleZoomOut;
  zoomResetRef.current = handleZoomReset;

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      // '+' arrives as '=' on US keyboards without Shift.
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        zoomInRef.current();
      } else if (e.key === '-') {
        e.preventDefault();
        zoomOutRef.current();
      } else if (e.key === '0') {
        e.preventDefault();
        zoomResetRef.current();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, []);

  // Pinch arrives as ctrlKey wheel events; debounced to spare IPC.
  const pinchAccumulator = useRef(0);
  const pinchFlushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // True only when POSITIVELY the desktop app. Not getPlatform(), which defaults to 'electron':
    // a remote browser would get a passive listener and zoom twice.
    const SCROLL_NEVER_WAITS = (window as any).__PLATFORM__ === 'electron';
    const handler = (e: WheelEvent) => {
      if (!e.ctrlKey) return; // Only intercept pinch (ctrlKey) wheel events
      // The artifact viewer owns pinch over a picture, or both zoom at once.
      if ((e.target as Element | null)?.closest?.('[data-zoomable]')) return;
      // Passive on desktop, where preventDefault would only warn.
      if (!SCROLL_NEVER_WAITS) e.preventDefault();

      // Flush after a pause.
      pinchAccumulator.current += e.deltaY;

      if (pinchFlushTimer.current) clearTimeout(pinchFlushTimer.current);
      pinchFlushTimer.current = setTimeout(async () => {
        const delta = pinchAccumulator.current;
        pinchAccumulator.current = 0;
        if (Math.abs(delta) < 5) return; // Ignore tiny jitter
        if (delta < 0) {
          zoomInRef.current();
        } else {
          zoomOutRef.current();
        }
      }, 50);
    };
    // A NON-passive window wheel listener makes every scroll wait for the main thread (hundreds
    // of ms while streaming). Desktop can be passive: main.ts disables pinch zoom, so there is
    // nothing to cancel. Browsers and Android keep it cancelable, or the page zooms twice.
    window.addEventListener('wheel', handler, { passive: SCROLL_NEVER_WAITS, capture: true });
    return () => window.removeEventListener('wheel', handler, true);
  }, []);

  return { zoomPercent, zoomVisible, handleZoomIn, handleZoomOut, handleZoomReset };
}
