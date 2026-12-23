// Re-measure an auto-sizing box when a font finishes loading or its width changes: the first measure can happen in a
// stand-in font that wraps the placeholder. Height alone never triggers it, so it cannot loop.
import { useEffect, type RefObject } from 'react';

export function useRemeasureOnFontOrWidth(ref: RefObject<HTMLElement | null>, measure: () => void): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    fonts?.addEventListener?.('loadingdone', measure);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      let width = el.clientWidth;
      observer = new ResizeObserver(() => {
        if (el.clientWidth === width) return;
        width = el.clientWidth;
        measure();
      });
      observer.observe(el);
    }
    return () => { fonts?.removeEventListener?.('loadingdone', measure); if (observer) observer.disconnect(); };
  }, [ref, measure]);
}
