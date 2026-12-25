// A CONTAINER-width breakpoint: the file viewer pane is ~480px however wide the window is,
// so useNarrowViewport() would never collapse its comments margin.
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Creates and returns the ref to attach. */
export function useContainerNarrow<T extends HTMLElement>(thresholdPx: number): [RefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null);
  const narrow = useNarrowByRef(ref, thresholdPx);
  return [ref, narrow];
}

/** For a host with its own ref. Checked after every render: a host swaps the element (a loading state,
*  then the viewer again), and a watcher left on the old one keeps the old answer. */
export function useNarrowByRef<T extends HTMLElement>(ref: RefObject<T | null>, thresholdPx: number): boolean {
  const [narrow, setNarrow] = useState(false);
  const watched = useRef<{ el: T; px: number; ro: ResizeObserver } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const now = watched.current;
    if ((now?.el ?? null) === el && (!now || now.px === thresholdPx)) return;
    now?.ro.disconnect();
    watched.current = null;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[entries.length - 1]?.contentRect.width ?? 0;
      if (width > 0) setNarrow(width < thresholdPx);
    });
    ro.observe(el);
    watched.current = { el, px: thresholdPx, ro };
  });
  useLayoutEffect(() => () => {
    watched.current?.ro.disconnect();
    watched.current = null;
  }, []);
  return narrow;
}
