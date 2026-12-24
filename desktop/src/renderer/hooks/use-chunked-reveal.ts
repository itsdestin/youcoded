// The ONE way a long list of cards/rows is drawn: a window that grows as the user scrolls.
// Not virtualization: rows are variable-height and grow when opened, and the scroll fade
// reads real content height. Timelines use use-entry-folding.ts instead.
import { useCallback, useEffect, useRef, useState } from 'react';

export const REVEAL_CHUNK = 50;

export interface ChunkedReveal<T> {
  visible: readonly T[];
  hasMore: boolean;
  sentinelRef: (el: HTMLElement | null) => void;
}

export function useChunkedReveal<T>(
  items: readonly T[],
  { resetKey, rootRef, active = true, resetScrollOnActivate = true, chunk = REVEAL_CHUNK, firstChunk = chunk }: {
    resetKey: string;
    rootRef: React.RefObject<HTMLElement | null>;
    active?: boolean;
    resetScrollOnActivate?: boolean;
    chunk?: number;
    // Smaller first draw for a list that starts below the fold; later steps stay `chunk`.
    firstChunk?: number;
  },
): ChunkedReveal<T> {
  const [count, setCount] = useState(firstChunk);

  // Reset on the query VALUE, not `items` identity (a tag or rename must not collapse the
  // list). During render, so the old large count never commits.
  const [lastKey, setLastKey] = useState(resetKey);
  if (resetKey !== lastKey) {
    setLastKey(resetKey);
    setCount(firstChunk);
  }

  // A new query scrolls to the top (else the sentinel stays in view and cascades back).
  // Becoming active again does so only if the host wants; a query changed while inactive is
  // caught because scrolledKey advances only while active.
  const wasActive = useRef(false);
  const scrolledKey = useRef<string | null>(null);
  useEffect(() => {
    if (!active) { wasActive.current = false; return; }
    const activated = !wasActive.current;
    wasActive.current = true;
    const keyChanged = scrolledKey.current !== resetKey;
    scrolledKey.current = resetKey;
    if (!keyChanged && !(activated && resetScrollOnActivate)) return;
    const el = rootRef.current;
    if (el) el.scrollTop = 0;
  }, [resetKey, active, rootRef, resetScrollOnActivate]);

  const hasMore = items.length > count;
  const visible = hasMore ? items.slice(0, count) : items;

  // State via callback ref: a host can swap the sentinel without changing the count, and a ref
  // object would keep observing the detached node.
  const [sentinel, setSentinel] = useState<HTMLElement | null>(null);
  const sentinelRef = useCallback((el: HTMLElement | null) => setSentinel(el), []);

  // Re-arm on every count, cascading until the sentinel is past the margin.
  useEffect(() => {
    if (!active || !hasMore) return;
    // No observer: draw everything.
    if (typeof IntersectionObserver === 'undefined') { setCount(items.length); return; }
    if (!sentinel) return;
    const io = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) setCount((n) => n + chunk); },
      { root: rootRef.current, rootMargin: '400px 0px' },
    );
    io.observe(sentinel);
    return () => io.disconnect();
  }, [active, hasMore, count, items.length, sentinel, rootRef, chunk]);

  return { visible, hasMore, sentinelRef };
}
