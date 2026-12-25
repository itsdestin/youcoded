// True below Tailwind's sm (640px), for places where the DOM structure itself differs.

import { useEffect, useState } from 'react';

// Exported so one-shot matchMedia checks do not copy it.
export const NARROW_VIEWPORT_QUERY = '(max-width: 639.98px)';
const QUERY = NARROW_VIEWPORT_QUERY;

/** A window too short (large text) for a list with buttons pinned under it. */
const SHORT_VIEWPORT_QUERY = '(max-height: 560px)';

export function useNarrowViewport(): boolean {
  return useMediaQuery(QUERY);
}

export function useShortViewport(): boolean {
  return useMediaQuery(SHORT_VIEWPORT_QUERY);
}

function useMediaQuery(query: string): boolean {
  // Read on the FIRST render (no SSR), or phones flash the wide layout.
  const [narrow, setNarrow] = useState(
    () => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches,
  );
  useEffect(() => {
    // Optional call: jsdom has no matchMedia.
    const mql = window.matchMedia?.(query);
    if (!mql) return;
    setNarrow(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setNarrow(e.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [query]);
  return narrow;
}
