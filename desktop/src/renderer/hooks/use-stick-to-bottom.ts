import { useCallback, useEffect, useRef, useState } from 'react';

/**
* "Stick to bottom" for the chat scroll container.
*
* Unsticking is intent-driven and synchronous: wheel / touch / scrollbar / key handlers clear
* the flag inline, before layout and observers in that frame. An IntersectionObserver
* sentinel cannot do this: the growth pin re-sticks before it ever reports, and the user
* cannot scroll up during streaming. Re-sticking measures the container's REAL bottom
* (padding included).
*/

interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** Distance from the bottom that re-arms; small, since unsticking is by intent. */
export const RESTICK_THRESHOLD_PX = 32;

/** Quiet time before measuring whether the user landed at the bottom (see PERF below). */
export const REARM_IDLE_MS = 90;

/** Wheel events this soon after a jump are a trackpad's coast, not a new hand scroll. */
export const HOLD_COAST_MS = 300;

/** Length of the Jump-to-bottom glide. */
export const JUMP_GLIDE_MS = 260;

export function distanceFromBottom(m: ScrollMetrics): number {
  // Clamped to what can really scroll: iOS reports positions past either end while bouncing.
  const room = Math.max(0, m.scrollHeight - m.clientHeight);
  return room - Math.min(room, Math.max(0, m.scrollTop));
}

export function isAtBottom(m: ScrollMetrics, threshold = RESTICK_THRESHOLD_PX): boolean {
  return distanceFromBottom(m) <= threshold;
}

interface StickToBottom {
  /** True while pinned. Drives the Jump-to-bottom button (inverted). */
  atBottom: boolean;
  /** Live stick decision for observer/effect callbacks; `atBottom` lags a render. */
  stickRef: React.MutableRefObject<boolean>;
  /** Pin to the bottom now (does not change the stick flag). */
  scrollToBottom: () => void;
  /** Re-arm and pin: mount, tab switch, a fresh user message. */
  stickToBottom: () => void;
  /** Smooth-scroll to the bottom and re-arm — the Jump-to-bottom button. */
  jumpToBottom: () => void;
  /** The user scrolled up: stop following new content. Safe to call repeatedly. */
  releaseStick: () => void;
  /**
  * The app is scrolling somewhere (quote chip, Find): stop following, show the button, and do
  * not re-arm near the bottom until the user scrolls by hand.
  */
  holdPosition: () => void;
  /** A hand scroll the hook cannot see (ArrowDown): lets a held position re-arm. */
  noteUserScroll: () => void;
}

export function useStickToBottom(
  containerRef: React.RefObject<HTMLElement | null>,
): StickToBottom {
  const stickRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  // An upward gesture un-pins at once but shows the button only once the container has really
  // moved; otherwise it flashes in a chat too short to scroll.
  const revealPendingRef = useRef(false);
  const revealRafRef = useRef(0);
  // An app-made scroll often ends within 32px of the bottom; without the hold the idle
  // re-check re-pins and streaming drags the view off the quote.
  const holdRef = useRef(false);

  const cancelReveal = useCallback(() => {
    if (revealRafRef.current) cancelAnimationFrame(revealRafRef.current);
    revealRafRef.current = 0;
  }, []);

  const setStick = useCallback((next: boolean) => {
    stickRef.current = next;
    if (next) {
      holdRef.current = false;
      revealPendingRef.current = false;
      cancelReveal();
    }
    // Bail when unchanged: a wheel burst must not re-render ChatView.
    setAtBottom((prev) => (prev === next ? prev : next));
  }, [cancelReveal]);

  // Over-scroll scrollTop, not sentinel.scrollIntoView: the sentinel sits above the
  // container's padding-bottom, leaving the last message behind the input bar.
  const scrollToBottom = useCallback(() => {
    const c = containerRef.current;
    if (c) c.scrollTop = c.scrollHeight;
  }, [containerRef]);

  const stickToBottom = useCallback(() => {
    setStick(true);
    scrollToBottom();
  }, [setStick, scrollToBottom]);

  // rAF id of an in-flight glide (0 = none).
  const jumpRafRef = useRef(0);
  const cancelJump = useCallback(() => {
    if (jumpRafRef.current) cancelAnimationFrame(jumpRafRef.current);
    jumpRafRef.current = 0;
  }, []);

  // Set by the listener effect: (re)starts the idle re-check.
  const scheduleCheckRef = useRef<() => void>(() => {});
  // When the last hold began (wheel coast guard).
  const holdAtRef = useRef(0);

  const releaseStick = useCallback(() => {
    // The user took the wheel back.
    cancelJump();
    if (!stickRef.current) return;
    // Un-pin now; the button waits for the reveal check.
    stickRef.current = false;
    revealPendingRef.current = true;
    // Always re-check: an un-pin that moves nothing fires no scroll event, so nothing else would
    // re-arm or show the button.
    scheduleCheckRef.current();
  }, [cancelJump]);

  const holdPosition = useCallback(() => {
    cancelJump();
    holdRef.current = true;
    holdAtRef.current = performance.now();
    revealPendingRef.current = false;
    cancelReveal();
    setStick(false);
  }, [cancelJump, cancelReveal, setStick]);

  // Hand-rolled, not scrollTo smooth: the target goes stale while streaming, and the growth
  // pin cancels the native animation. Here it is re-read every frame.
  const jumpToBottom = useCallback(() => {
    setStick(true);
    cancelJump();
    const c = containerRef.current;
    if (!c) return;
    const reduce =
      document.documentElement.hasAttribute('data-reduced-effects') ||
      (typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (reduce || typeof requestAnimationFrame !== 'function') {
      c.scrollTop = c.scrollHeight;
      return;
    }
    const startTop = c.scrollTop;
    const startAt = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - startAt) / JUMP_GLIDE_MS);
      const eased = 1 - Math.pow(1 - t, 3); // ease-out cubic
      const target = c.scrollHeight - c.clientHeight;
      c.scrollTop = startTop + (target - startTop) * eased;
      if (t < 1) {
        jumpRafRef.current = requestAnimationFrame(step);
      } else {
        jumpRafRef.current = 0;
        c.scrollTop = c.scrollHeight; // exact landing on the real bottom
      }
    };
    jumpRafRef.current = requestAnimationFrame(step);
  }, [containerRef, setStick, cancelJump]);

  useEffect(() => cancelJump, [cancelJump]);
  useEffect(() => cancelReveal, [cancelReveal]);

  // Set by the listener effect.
  const userScrollRef = useRef<() => void>(() => {});
  const noteUserScroll = useCallback(() => userScrollRef.current(), []);

  useEffect(() => {
    const c = containerRef.current;
    if (!c) return;

    // Re-arm on arrival at the bottom; our own pins already land there.
    // PERF, do not inline into onScroll: isAtBottom() forces a full reflow of a large, dirty
    // transcript during streaming. So: nothing is read while pinned; unstuck, measure only once
    // scrolling is quiet; the button reveal measures at most once a frame until it is up.
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const checkRearm = () => {
      idleTimer = undefined;
      if (stickRef.current) return;
      if (!holdRef.current && isAtBottom(c)) { setStick(true); return; }
      // Still away (or held): show the button. Also covers content that grew below a reader.
      revealPendingRef.current = false;
      cancelReveal();
      setAtBottom(false);
    };
    const scheduleCheck = () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(checkRearm, REARM_IDLE_MS);
    };
    const reveal = () => {
      revealRafRef.current = 0;
      if (stickRef.current || !revealPendingRef.current) return;
      if (distanceFromBottom(c) > RESTICK_THRESHOLD_PX) {
        revealPendingRef.current = false;
        setAtBottom(false);
      }
    };
    const onScroll = () => {
      if (stickRef.current) return;
      if (revealPendingRef.current && !revealRafRef.current) revealRafRef.current = requestAnimationFrame(reveal);
      scheduleCheck();
    };
    // A hand scroll in any direction lifts a hold and re-checks once quiet.
    const userScroll = () => {
      holdRef.current = false;
      if (!stickRef.current) scheduleCheck();
    };
    userScrollRef.current = userScroll;
    scheduleCheckRef.current = scheduleCheck;

    // Upward wheel only, passive. A downward wheel must not unstick: while pinned it fires no
    // scroll event to re-arm. The re-check covers an upward wheel that moves nothing here (short
    // chat, self-scrolling card). Coast guard: trackpad events just after a jump are old.
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) releaseStick();
      if (e.deltaY === 0) return;
      if (holdRef.current && performance.now() - holdAtRef.current < HOLD_COAST_MS) return;
      userScroll();
    };

    // Touch: a finger moving DOWN scrolls content UP; 2px slack ignores jitter.
    let lastTouchY = 0;
    const onTouchStart = (e: TouchEvent) => {
      lastTouchY = e.touches[0]?.clientY ?? 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? 0;
      if (y > lastTouchY + 2) releaseStick();
      if (Math.abs(y - lastTouchY) > 2) userScroll();
      lastTouchY = y;
    };

    // Scrollbar drag fires no wheel/touch: a press on the container past its content box.
    const onPointerDown = (e: PointerEvent) => {
      if (e.target === c && e.offsetX >= c.clientWidth) { releaseStick(); userScroll(); }
    };

    c.addEventListener('scroll', onScroll, { passive: true });
    c.addEventListener('wheel', onWheel, { passive: true });
    c.addEventListener('touchstart', onTouchStart, { passive: true });
    c.addEventListener('touchmove', onTouchMove, { passive: true });
    c.addEventListener('pointerdown', onPointerDown);
    return () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      cancelReveal();
      userScrollRef.current = () => {};
      scheduleCheckRef.current = () => {};
      c.removeEventListener('scroll', onScroll);
      c.removeEventListener('wheel', onWheel);
      c.removeEventListener('touchstart', onTouchStart);
      c.removeEventListener('touchmove', onTouchMove);
      c.removeEventListener('pointerdown', onPointerDown);
    };
  }, [containerRef, setStick, releaseStick, cancelReveal]);

  return {
    atBottom, stickRef, scrollToBottom, stickToBottom, jumpToBottom, releaseStick, holdPosition, noteUserScroll,
  };
}
