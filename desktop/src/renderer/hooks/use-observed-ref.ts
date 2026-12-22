import { useCallback } from 'react';

/**
* A callback ref that observes an element and RELEASES it on detach (an observer holds its
* targets strongly, so removed entries would never be freed).
*
* ALWAYS RETURN A CLEANUP: React 19 picks the detach convention per call, and `undefined`
* means "call me with null later". The observer does not exist yet on first attach.
* The observer is read through a ref so the callback identity stays stable.
*
* Guard: use-observed-ref.test.ts.
*/
export function useObservedRef<T extends Element>(
  observerRef: React.RefObject<IntersectionObserver | null>,
): (el: T | null) => () => void {
  return useCallback((el: T | null) => {
    const io = el ? observerRef.current : null;
    if (!io || !el) return NOOP;
    io.observe(el);
    return () => io.unobserve(el);
  }, [observerRef]);
}

// Shared, so no closure is allocated per entry per render.
const NOOP = () => {};
