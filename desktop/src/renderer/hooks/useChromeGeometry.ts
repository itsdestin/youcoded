import { useEffect, useRef, useState } from 'react';
import type { ChromeRect } from '../components/theme-effects-mask';

// The always-on glass chrome panels, whose backdrop-filter cost is made static. Popups are deliberately excluded.
const CHROME_SELECTORS = ['.header-bar', '.status-bar', '.input-bar-container'];

function sameRects(a: ChromeRect[], b: ChromeRect[]): boolean {
  return a.length === b.length && a.every((r, i) =>
    r.left === b[i].left && r.top === b[i].top && r.width === b[i].width && r.height === b[i].height);
}

export function useChromeGeometry(): ChromeRect[] {
  const [rects, setRects] = useState<ChromeRect[]>([]);
  // ThemeEffects reads window size at render, so a resize must hand back a fresh array even if no rect moved.
  const viewport = useRef('');

  useEffect(() => {
    const elements = CHROME_SELECTORS
      .map((sel) => document.querySelector(sel))
      .filter((el): el is Element => el !== null);

    if (elements.length === 0) {
      setRects([]);
      return;
    }

    const measure = () => {
      const next = elements.map((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      });
      // Keep the old array when nothing moved: a new one rebuilds the clip path and repaints the full-window particle canvas.
      const size = `${window.innerWidth}x${window.innerHeight}`;
      const resized = size !== viewport.current;
      viewport.current = size;
      setRects((prev) => (!resized && sameRects(prev, next) ? prev : next));
    };

    // Measure at once: no unmasked frame.
    measure();

    // `window.resize` is not frame-batched (Wayland sends one per frame while dragging): one measure per frame, or content lags the edge.
    let rafId: number | null = null;
    const measureOnFrame = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };

    // ResizeObserver is already frame-paced.
    const observer = new ResizeObserver(measure);
    elements.forEach((el) => observer.observe(el));
    window.addEventListener('resize', measureOnFrame);

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer.disconnect();
      window.removeEventListener('resize', measureOnFrame);
    };
  }, []);

  return rects;
}
