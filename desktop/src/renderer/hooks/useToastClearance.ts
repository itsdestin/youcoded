import { useEffect, type RefObject } from 'react';
import { KEYBOARD_OFFSET_EVENT } from './keyboard-live-lift';

// The Toast sits just above the message box, measured (the box grows, the chip row can hide) instead of a fixed offset that
// covered it. Without a usable box it keeps the default.
export const TOAST_CLEARANCE_VAR = '--toast-clearance';

/** Really on screen: laid out, not inert (terminal view keeps the bar mounted), top inside the window. */
function barIsUsable(el: HTMLElement, windowHeight: number): boolean {
  if (!el.isConnected || el.closest('[inert]')) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  return r.top > 0 && r.top < windowHeight;
}

export function useToastClearance(ref: RefObject<HTMLElement | null>, enabled: boolean): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled || typeof window === 'undefined') return undefined;
    const root = document.documentElement;
    const publish = () => {
      if (!barIsUsable(el, window.innerHeight)) { root.style.removeProperty(TOAST_CLEARANCE_VAR); return; }
      const top = el.getBoundingClientRect().top;
      // 0.5rem gap.
      root.style.setProperty(TOAST_CLEARANCE_VAR, `${Math.max(0, Math.round(window.innerHeight - top + 8))}px`);
    };
    publish();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(publish) : null;
    ro?.observe(el);
    // The box's top can move without it resizing.
    ro?.observe(document.body);
    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(publish) : null;
    mo?.observe(el, { attributes: true, attributeFilter: ['inert', 'class', 'style', 'hidden'] });
    window.addEventListener('resize', publish);
    // A phone keyboard lifts the bar without resizing the page.
    const vv = window.visualViewport;
    vv?.addEventListener('resize', publish);
    vv?.addEventListener('scroll', publish);
    window.addEventListener(KEYBOARD_OFFSET_EVENT, publish);
    return () => {
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener('resize', publish);
      vv?.removeEventListener('resize', publish);
      vv?.removeEventListener('scroll', publish);
      window.removeEventListener(KEYBOARD_OFFSET_EVENT, publish);
      root.style.removeProperty(TOAST_CLEARANCE_VAR);
    };
  }, [ref, enabled]);
}
