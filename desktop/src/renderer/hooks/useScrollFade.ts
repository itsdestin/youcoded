import { useEffect, useRef, type RefObject } from 'react';

// FALLBACK for the CSS scroll fade (styles/scroll-mask.css): only in browsers without
// scroll-driven animations (Firefox remote, old WebView) it sets data-fade-* attributes.
// Elsewhere it attaches nothing (performance.md). A new scroll area needs only the class.
// Asked per element so a test can stub CSS.supports.
function cssDrivesFade(): boolean {
  return typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
    && CSS.supports('animation-timeline: scroll()');
}

// No deps: the element may mount after the component (`if (!open) return null`), and a ref
// cannot be a dep. The fast path makes this a no-op once attached.
export function useScrollFade<T extends HTMLElement>(externalRef?: RefObject<T | null>) {
  const internalRef = useRef<T>(null);
  const ref = externalRef ?? internalRef;
  const attachedEl = useRef<T | null>(null);
  const cleanupRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    const el = ref.current;
    if (el === attachedEl.current) return;

    // Element changed: detach from the old.
    if (cleanupRef.current) {
      cleanupRef.current();
      cleanupRef.current = undefined;
    }
    attachedEl.current = el;
    if (!el || cssDrivesFade()) return;

    const update = () => {
      // 1px tolerance.
      const top = el.scrollTop > 1;
      const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      if (el.dataset.fadeTop !== String(top)) el.dataset.fadeTop = String(top);
      if (el.dataset.fadeBottom !== String(bottom)) el.dataset.fadeBottom = String(bottom);
      // Sideways too, for chip rows.
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      if (el.dataset.fadeLeft !== String(left)) el.dataset.fadeLeft = String(left);
      if (el.dataset.fadeRight !== String(right)) el.dataset.fadeRight = String(right);
    };

    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    // Content can change size without the box resizing.
    const mo = new MutationObserver(update);
    mo.observe(el, { childList: true, subtree: true, characterData: true });

    cleanupRef.current = () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
      mo.disconnect();
    };
  });  // no deps on purpose

  useEffect(() => () => {
    if (cleanupRef.current) {
      cleanupRef.current();
      cleanupRef.current = undefined;
    }
  }, []);

  return ref;
}
