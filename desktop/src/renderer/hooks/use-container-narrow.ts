// A CONTAINER-width breakpoint: the file viewer pane is ~480px however wide the window is,
// so useNarrowViewport() would never collapse its comments margin.
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Creates and returns the ref to attach. */
export function useContainerNarrow<T extends HTMLElement>(thresholdPx: number): [RefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null);
  const narrow = useNarrowByRef(ref, thresholdPx);
  return [ref, narrow];
}

/** For a host with its own ref. Retries by rAF until it resolves: a host showing a loading
*  state first has no element on the first effect, and the deps never change again. */
export function useNarrowByRef<T extends HTMLElement>(ref: RefObject<T | null>, thresholdPx: number): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    let ro: ResizeObserver | null = null;
    let raf = 0;
    const tryAttach = () => {
      const el = ref.current;
      if (!el) {
        raf = requestAnimationFrame(tryAttach);
        return;
      }
      // Never leave an earlier observer holding the element.
      if (ro) ro.disconnect();
      ro = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width ?? 0;
        if (width > 0) setNarrow(width < thresholdPx);
      });
      ro.observe(el);
    };
    tryAttach();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      // Plain call, not `ro?.`: the observer-ref ast-grep rule reads only this form.
      if (ro) ro.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ref identity is stable
  }, [thresholdPx]);
  return narrow;
}
