// The resume browser's preview: reveal once the read settles, keep recent conversations built, tuck the header card.
import React, { useState, useEffect, useRef, useCallback } from 'react';

const PANES_KEPT = 4;
// How far the previewed conversation must scroll one way before the header card
// tucks away or comes back. Small enough that a short flick counts, big enough
// that touchpad jitter at rest moves nothing.
const TUCK_MIN_PX = 6;

/** Which conversation the preview shows, the few kept built behind it, and the header card that tucks away while you read back. */
export function usePreviewPanes(open: boolean, cloneOrganizeId: string | null) {
  // The row whose transcript the right panel is showing. Distinct
  // from expandedId because in variants b/c nothing expands in the list at all.
  const [previewId, setPreviewId] = useState<string | null>(null);
  // ── One arrival, not three ──────────────────────────────────────────────
  // Header card, conversation and action card change at ONE moment, after the new transcript is read and
  // painted. So the sheet renders `shownId`, which LAGS `previewId` until the read settles (the row lighting up
  // is the click's acknowledgement), and the new one is built in its own hidden layer (paneIds).
  // `staged` is the frame between: committed and laid out while transparent, so the expensive markdown paint
  // happens invisibly before `.switch-arrival` runs.
  const [shownId, setShownId] = useState<string | null>(null);
  const [arrival, setArrival] = useState<'staged' | 'run' | null>(null);
  // ── The header card tucks away while you read back ──
  // A preview opens on the newest message, so reading means scrolling up, where the floating card covers the top:
  // scrolling up slides it out, down brings it back. `tuckMark` is where the last decision was made from, so
  // slow moves add up.
  const [headerTucked, setHeaderTucked] = useState(false);
  const tuckMark = useRef<{ el: EventTarget | null; top: number; height: number }>({ el: null, top: 0, height: 0 });
  // ── Conversations kept built ────────────────────────────────────────────
  // Reading and formatting a large conversation takes most of a second, so the last few previewed stay built
  // and hidden, plus the one the pointer rests on or presses (warmPane).
  // `paneIds` is in INSERTION order, never reordered: moving a layer's DOM node resets its scroll position.
  // Recency is paneUsedAt.
  const [paneIds, setPaneIds] = useState<string[]>([]);
  const paneUsedAt = useRef(new Map<string, number>());
  // Mounted layers whose first read has finished. A layer that unmounts drops
  // out (onPreviewGone), so a remounted one is waited on again, not revealed
  // over its loading line.
  const settledRef = useRef(new Set<string>());
  const previewIdRef = useRef<string | null>(null);
  previewIdRef.current = previewId;
  const shownIdRef = useRef<string | null>(null);
  shownIdRef.current = shownId;
  const reveal = useCallback((id: string) => {
    setShownId(id);
    setArrival('staged');
    // A newly picked conversation always arrives with its card showing — it
    // is the only thing that says which conversation this is.
    setHeaderTucked(false);
    tuckMark.current.el = null;
  }, []);
  const warmPane = useCallback((id: string) => {
    paneUsedAt.current.set(id, performance.now());
    setPaneIds((prev) => {
      if (prev.includes(id)) return prev;
      const next = [...prev, id];
      // Least recently used goes first — never the conversation on screen,
      // the one just picked, or the one being warmed.
      const pinned = new Set([id, previewIdRef.current, shownIdRef.current]);
      while (next.length > PANES_KEPT) {
        const victims = next.filter((p) => !pinned.has(p));
        if (!victims.length) break;
        const oldest = victims.reduce((a, b) => ((paneUsedAt.current.get(a) ?? 0) <= (paneUsedAt.current.get(b) ?? 0) ? a : b));
        next.splice(next.indexOf(oldest), 1);
      }
      return next;
    });
  }, []);
  const onPreviewSettled = useCallback((id: string) => {
    settledRef.current.add(id);
    // A layer warmed by a resting pointer settles silently; only the
    // conversation the user actually picked is brought on screen.
    if (id === previewIdRef.current && id !== shownIdRef.current) reveal(id);
  }, [reveal]);
  const onPreviewGone = useCallback((id: string) => {
    settledRef.current.delete(id);
  }, []);
  // Moves the header card (headerTucked, above). Caught on the layers' wrapper
  // in the CAPTURE phase: scroll does not bubble, and the element that scrolls
  // is inside SessionPreviewPane.
  const onPreviewScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.target;
    if (!(el instanceof HTMLElement)) return;
    // Card #190: a conversation too short to scroll has room reserved under the
    // card instead (SessionPreviewPane fitTopInset), so the card stays put —
    // sliding it away would only leave that room empty.
    if (el.hasAttribute('data-top-reserved')) return;
    // Only the conversation on screen counts. A hidden layer jumps itself to
    // its newest message when its read lands, and that is not the reader moving.
    if (el.closest('[data-preview-id]')?.getAttribute('data-preview-id') !== shownIdRef.current) return;
    const mark = tuckMark.current;
    // The content changed height under the reader: Load older adds messages
    // ABOVE, and the browser pushes the position down to keep the same message
    // in view. Nobody scrolled, so take a new bearing and decide nothing —
    // otherwise pressing Load older would drop the card back over the top.
    if (mark.el !== el || mark.height !== el.scrollHeight) {
      tuckMark.current = { el, top: el.scrollTop, height: el.scrollHeight };
      return;
    }
    const moved = el.scrollTop - mark.top;
    if (Math.abs(moved) < TUCK_MIN_PX) return;
    mark.top = el.scrollTop;
    // Its tags/note sheet is open: leave it where it is rather than slide the
    // thing being edited away.
    if (cloneOrganizeId) return;
    setHeaderTucked(moved < 0);
  };
  // ── The card's real height, for the room a short conversation reserves ──
  // Measured, never hard-coded (tags, a note, a long title grow it). A callback ref: read at mount (before
  // paint) and on resize; 0 while there is no card.
  const [headerHeight, setHeaderHeight] = useState(0);
  const headerRo = useRef<ResizeObserver | null>(null);
  const headerStripRef = useCallback((el: HTMLDivElement | null) => {
    headerRo.current?.disconnect();
    headerRo.current = null;
    setHeaderHeight(el ? el.offsetHeight : 0);
    if (!el || typeof ResizeObserver === 'undefined') return;
    headerRo.current = new ResizeObserver(() => setHeaderHeight(el.offsetHeight));
    headerRo.current.observe(el);
  }, []);
  // A layer that has just reserved room is the one on screen: bring its card
  // back if it was tucked (a resize can turn a scrolled-up conversation into
  // one that fits, and a tucked card over reserved room would leave a gap).
  const onTopReserved = useCallback((id: string, reserved: boolean) => {
    if (!reserved || id !== shownIdRef.current) return;
    setHeaderTucked(false);
    tuckMark.current.el = null;
  }, []);
  // Closing the browser unmounts every layer. Keep only the one that was on
  // screen, so reopening re-reads one conversation rather than four. The card
  // comes back with it rather than reopening tucked away.
  useEffect(() => {
    if (!open) {
      setPaneIds((prev) => prev.filter((id) => id === shownIdRef.current));
      setHeaderTucked(false);
      tuckMark.current.el = null;
    }
  }, [open]);
  useEffect(() => {
    if (arrival !== 'staged') return;
    // Two frames: the first lets React's commit lay the new bubbles out, the
    // second is the one the animation can start on with them already painted.
    let inner = 0;
    const outer = requestAnimationFrame(() => { inner = requestAnimationFrame(() => setArrival('run')); });
    return () => { cancelAnimationFrame(outer); cancelAnimationFrame(inner); };
  }, [arrival]);
  useEffect(() => {
    if (arrival !== 'run') return;
    // Just past --dur-switch (380ms). Dropping the class afterwards keeps a
    // stale animation off the element the next time it re-renders.
    const t = setTimeout(() => setArrival(null), 420);
    return () => clearTimeout(t);
  }, [arrival]);

  return { settledRef, shownIdRef, reveal, warmPane, onPreviewSettled, onPreviewGone, onPreviewScroll, headerStripRef, onTopReserved, previewId, setPreviewId, shownId, arrival, headerTucked, setHeaderTucked, paneIds, headerHeight };
}
