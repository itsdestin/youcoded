import React, { useCallback, useRef, useState } from 'react';
import { ErrorState } from './ui';

/**
 * The top of the chat list while older messages exist: the invisible marker whose appearance loads the previous
 * page, or, after a load failed, a thin notice with Try again. The marker is removed while the notice shows so a
 * visible marker cannot re-fire the failing read in a loop.
 */
export function HistoryTopMarker({ failed, sentinelRef, onRetry }: {
  failed: boolean; sentinelRef: React.Ref<HTMLDivElement>; onRetry: () => void;
}) {
    // No scroll code here: ChatView holds the reader's place with its element anchor (captureScrollAnchor).
  if (!failed) return <div ref={sentinelRef} data-history-sentinel className="h-px" aria-hidden="true" />;
  return (
    <div className="px-4 pt-2" data-history-failed-box>
      <ErrorState variant="inline" message="Couldn't load earlier messages." onRetry={onRetry} />
    </div>
  );
}

/**
 * The "couldn't load earlier messages" flag, whose box appears and disappears ABOVE the messages. A change
 * captures ChatView's element anchor and ChatView's layout effect puts the topmost visible entry back. Do not
 * nudge scrollTop by the box's height instead: the browser may already have clamped it. A reader at scrollTop 0
 * is left alone so the notice is seen.
 */
export function useHeldFlag<A>(
  scrollerRef: React.RefObject<HTMLElement | null>, anchorRef: React.MutableRefObject<A | null>, capture: () => A | null,
): [boolean, (next: boolean) => void] {
  const [value, setRaw] = useState(false);
  const live = useRef(false);
  const set = useCallback((next: boolean) => {
    if (live.current === next) return;
    live.current = next;
    if ((scrollerRef.current?.scrollTop ?? 0) > 0) anchorRef.current = capture();
    setRaw(next);
  }, [scrollerRef, anchorRef, capture]);
  return [value, set];
}
