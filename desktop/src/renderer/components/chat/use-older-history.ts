// Older turns of a long conversation, loaded a page at a time as the reader scrolls up.
import React, { useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { useChatDispatch } from '../../state/chat-context';
import { useHeldFlag } from '../HistoryTopMarker';
import type { SessionChatState } from '../../state/chat-types';

/** How long the prepend anchor keeps correcting for late-laying-out content
 *  (code blocks, images) before it lets go. Long enough for markdown to settle,
 *  short enough that it can never feel like the view is fighting you. It only ever
 *  corrects the entry's movement within the document, never the reader's own scrolling. */
const ANCHOR_SETTLE_MS = 700;

/** The entry held in place while an older page is prepended: where it sits in the scrolled document. */
interface PrependAnchor { el: Element; key: string | null; docTop: number }

/** Retry budget for a page main could not LOCATE (`unresolved`) — as opposed to
 *  a page that genuinely does not exist. The usual cause is a just-resumed
 *  Claude Code session whose SessionStart hook has not reported its transcript
 *  path yet, so the window that matters is a second or two; the cap exists so a
 *  transcript that never resolves cannot become a permanent background poll for
 *  as long as the conversation stays open. Doubling from 400ms, capped: 8
 *  attempts span ~13s. */
const UNRESOLVED_RETRY_MS = 400;
const UNRESOLVED_RETRY_MAX_MS = 3000;
const UNRESOLVED_RETRY_LIMIT = 8;
/** Paged history: fetch the page above when its sentinel comes into view, and keep the reader where they were. */
export function useOlderHistory({ sessionId, olderPage, timeline, history: stored, dispatch, scrollContainerRef, contentRef }: {
  sessionId: string;
  olderPage?: (cursor: unknown) => Promise<{ events: any[]; cursor: any; hasMore: boolean } | null>;
  timeline: SessionChatState['timeline'];
  history: SessionChatState['history'];
  dispatch: ReturnType<typeof useChatDispatch>;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
}) {
  // --- Paged history (perf cycle 2) ------------------------------------------
  // Opening a huge conversation renders only its most recent ~30 turns. Older
  // turns arrive when a 1px sentinel above the first entry scrolls into view —
  // the same "don't do the work until it's needed" shape ResumeBrowser uses for
  // its row list.
  const history = stored ?? { cursor: null, hasMore: false, loading: false };
  const historySentinelRef = useRef<HTMLDivElement | null>(null);
    // Scroll anchoring is to an ELEMENT (the topmost visible entry), never a scrollHeight delta: a height number
    // goes stale during the fetch, is applied once while markdown lays out later, and fights Chromium's own
    // anchoring. "Put this element back" stays true however else things move.
  const prependAnchorRef = useRef<PrependAnchor | null>(null);
  /** Ends the correction window of the last prepend (see the layout effect below). */
  const endAnchorWindowRef = useRef<(() => void) | null>(null);

  /** The topmost entry still on screen, and where it sits in the SCROLLED DOCUMENT (its distance from the
   *  top of the scrollable content, which scrolling by the reader does not change). Null when nothing is
   *  rendered yet. */
  const captureScrollAnchor = useCallback((): PrependAnchor | null => {
    const scroller = scrollContainerRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return null;
    const scrollerTop = scroller.getBoundingClientRect().top;
    for (const el of Array.from(content.querySelectorAll('.timeline-entry'))) {
      const r = el.getBoundingClientRect();
      if (r.bottom > scrollerTop) return { el, key: el.getAttribute('data-entry-key'), docTop: r.top - scrollerTop + scroller.scrollTop };
    }
    return null;
  }, []);

  /** Backoff state for `unresolved` answers. Load-bearing: an unresolved answer
   *  ends in HISTORY_PAGE_FAILED, which clears `loading`, which re-runs the
   *  observer effect, which re-observes a sentinel that is still on screen and
   *  fires immediately — a request-per-frame busy loop without this gate. */
  const unresolvedRetryRef = useRef({ attempts: 0, notBefore: 0 });
  const unresolvedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The timer fires long after the closure that scheduled it went stale. */
  const loadOlderPageRef = useRef<() => void>(() => {});

  // Card #134 r4: set only by a real failure of the CURRENT conversation's request; cleared by success, Try again, switching conversation.
  const [olderFailed, setOlderFailed] = useHeldFlag(scrollContainerRef, prependAnchorRef, captureScrollAnchor);
  const liveSessionRef = useRef(sessionId); liveSessionRef.current = sessionId;
  const loadOlderPage = useCallback(async () => {
    const cursor = history.cursor;
    if (!cursor || history.loading) return;
    if (Date.now() < unresolvedRetryRef.current.notBefore) return;
    // Announce FIRST: `loading` is the one-in-flight guard, so a second sentinel
    // hit in the same frame must already see it set.
    dispatch({ type: 'HISTORY_PAGE_REQUESTED', sessionId });
    const stillHere = () => liveSessionRef.current === sessionId;    try {
      const page = olderPage ? await olderPage(cursor) : await (window as any).claude?.detach?.requestTranscriptPage?.({ sessionId, beforeCursor: cursor });
            // Main could not LOCATE the transcript, NOT "this is the beginning". Recording a page would write
            // hasMore:false and a null cursor, making the rest unreachable. Treat as a failed fetch (keeps the cursor)
            // and retry on a timer: at the top nothing is left to scroll, so nothing would re-trigger the sentinel.
      if (page?.unresolved) {
        const retry = unresolvedRetryRef.current;
        if (retry.attempts < UNRESOLVED_RETRY_LIMIT) {
          const delay = Math.min(UNRESOLVED_RETRY_MS * 2 ** retry.attempts, UNRESOLVED_RETRY_MAX_MS);
          retry.attempts += 1;
          retry.notBefore = Date.now() + delay;
          if (unresolvedTimerRef.current) clearTimeout(unresolvedTimerRef.current);
          unresolvedTimerRef.current = setTimeout(() => {
            unresolvedTimerRef.current = null;
            unresolvedRetryRef.current.notBefore = 0;
            void loadOlderPageRef.current();
          }, delay);
        } else if (stillHere()) { console.warn('[chat] older history could not be located after retries'); setOlderFailed(true); }
        dispatch({ type: 'HISTORY_PAGE_FAILED', sessionId });
        return;
      }
      if (page) {
        unresolvedRetryRef.current = { attempts: 0, notBefore: 0 }; if (stillHere()) setOlderFailed(false);
        // Capture just before prepend: streaming during the await may move the anchor.
        prependAnchorRef.current = captureScrollAnchor();
        // WHY: older pages can hold an orphaned tool; preserve main's recovery verdict.
        dispatch({ type: 'HISTORY_PAGE_LOADED', sessionId, events: page.events, cursor: page.cursor, hasMore: page.hasMore, reconcileInterrupted: page.reconcileInterrupted === true, reconcileInterruptedToolIds: page.reconcileInterruptedToolIds, reconcileBackground: page.reconcileBackground === true });
      } else {
        if (stillHere()) { console.warn('[chat] older history request returned nothing'); setOlderFailed(true); }
        dispatch({ type: 'HISTORY_PAGE_FAILED', sessionId });
      }
    } catch (e) {
      // FAILED clears `loading` (a stuck flag would make the rest of the conversation unreachable).
      if (stillHere()) { console.warn('[chat] older history request failed:', e); setOlderFailed(true); }
      dispatch({ type: 'HISTORY_PAGE_FAILED', sessionId });
    }
  }, [dispatch, sessionId, olderPage, history.cursor, history.loading, captureScrollAnchor, setOlderFailed]);

  useEffect(() => { loadOlderPageRef.current = loadOlderPage; });
  useEffect(() => { setOlderFailed(false); }, [history.cursor, history.hasMore]); // refilled by something else: the old failure is moot

  // A pending retry belongs to the conversation that scheduled it. Switching
  // sessions (this component is reused per session id) must not fire it against
  // the new one, and must give the new one a full budget of its own.
  useEffect(() => {
    unresolvedRetryRef.current = { attempts: 0, notBefore: 0 }; setOlderFailed(false);
    return () => {
      if (unresolvedTimerRef.current) clearTimeout(unresolvedTimerRef.current);
      unresolvedTimerRef.current = null;
    };
  }, [sessionId]);

  useEffect(() => {
    if (!history.hasMore || history.loading || !history.cursor || olderFailed) return;
        // No IntersectionObserver (exotic WebView): do not eagerly load the whole conversation. This observer is the
        // only trigger for an older page, so such a WebView simply does not page.
    if (typeof IntersectionObserver === 'undefined') return;
    const el = historySentinelRef.current;
    const root = scrollContainerRef.current;
    if (!el || !root) return;
    const io = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) void loadOlderPage(); },
      { root, rootMargin: '400px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [history.hasMore, history.loading, history.cursor, loadOlderPage, olderFailed]);

    // Hold the reader's place across a prepended page: before paint (useLayoutEffect), then for a short window
    // because code blocks and images finish a frame or two later.
    // Follow the entry's place in the DOCUMENT, never on screen: restoring a screen position would undo whatever
    // the reader scrolled meanwhile. The document position only changes when content ABOVE changes height.
    // Native scroll anchoring is off for the window, or the shift is applied twice; restored afterwards.
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    if (!anchor) return;
    prependAnchorRef.current = null;
    const scroller = scrollContainerRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;
    // A newer page replaces the previous page's window.
    endAnchorWindowRef.current?.();
    let el: Element | null = anchor.el;
    let lastDocTop = anchor.docTop;
    const priorAnchoring = scroller.style.overflowAnchor;
    scroller.style.overflowAnchor = 'none';

    let live = true;
    const restore = () => {
      if (!live) return;
      // The entry's wrapper can be re-created by a re-render; find it again by key.
      if (!el || !el.isConnected) {
        el = anchor.key ? content.querySelector(`[data-entry-key="${CSS.escape(anchor.key)}"]`) : null;
        if (!el) return;
      }
      const docTop = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      const shift = docTop - lastDocTop;
      lastDocTop = docTop;
      // Sub-pixel shift is not worth a write - and writing would restart the ResizeObserver for nothing.
      if (Math.abs(shift) > 0.5) scroller.scrollTop += shift;
    };
    restore();

    const ro = new ResizeObserver(restore);
    ro.observe(content);
    const stop = setTimeout(end, ANCHOR_SETTLE_MS);
    function end() {
      if (!live) return;
      live = false;
      clearTimeout(stop);
      ro.disconnect();
      scroller!.style.overflowAnchor = priorAnchoring;
      if (endAnchorWindowRef.current === end) endAnchorWindowRef.current = null;
    }
    endAnchorWindowRef.current = end;
  }, [timeline, olderFailed]);   // olderFailed: the notice box above the messages also holds the reader's place
  // WHY separate: the window must outlive later timeline changes (a streamed delta must not cut the
  // correction short), so the layout effect above has no cleanup of its own; only leaving the chat ends it.
  useEffect(() => () => { endAnchorWindowRef.current?.(); }, []);

  const retryOlder = () => { unresolvedRetryRef.current = { attempts: 0, notBefore: 0 }; setOlderFailed(false); void loadOlderPage(); };
  return { history, historySentinelRef, olderFailed, retryOlder };
}
