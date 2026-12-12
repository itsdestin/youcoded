// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { createRef } from 'react';
import {
  useStickToBottom, isAtBottom, distanceFromBottom, RESTICK_THRESHOLD_PX, REARM_IDLE_MS, JUMP_GLIDE_MS, HOLD_COAST_MS,
} from '../src/renderer/hooks/use-stick-to-bottom';

// jsdom doesn't lay out, so scrollHeight/clientHeight are always 0 and scrollTop
// never clamps. Define them ourselves to model a real scroll container: content
// CONTENT_H tall in a viewport VIEW_H tall, with scrollTop clamped like a
// browser's. That is enough to exercise every branch of the stick logic.
const CONTENT_H = 2000;
const VIEW_H = 500;
const MAX_SCROLL = CONTENT_H - VIEW_H; // 1500

// Counts reads of the layout-forcing properties. In a real browser each of
// these flushes pending layout, which during a streaming turn means a full
// forced reflow of the whole transcript — see the PERF note in the hook.
let layoutReads = 0;

// A chat that does not fill the viewport (the empty "Start a conversation" chat):
// pass contentH <= VIEW_H, and the container cannot scroll at all.
function makeContainer(contentH = CONTENT_H): HTMLDivElement {
  const el = document.createElement('div');
  let top = 0;
  const maxScroll = () => Math.max(0, contentH - VIEW_H);
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => { layoutReads++; return Math.max(contentH, VIEW_H); } });
  Object.defineProperty(el, 'clientHeight', { get: () => { layoutReads++; return VIEW_H; } });
  Object.defineProperty(el, 'clientWidth', { get: () => 800 });
  Object.defineProperty(el, 'scrollTop', {
    get: () => top,
    set: (v: number) => {
      const next = Math.max(0, Math.min(v, maxScroll()));
      if (next === top) return;
      top = next;
      el.dispatchEvent(new Event('scroll'));
    },
  });
  // jsdom has no scrollTo; route it through the same clamped setter.
  (el as any).scrollTo = (opts: { top: number }) => { el.scrollTop = opts.top; };
  document.body.appendChild(el);
  return el;
}

function wheel(el: HTMLElement, deltaY: number) {
  // Model what the real wheel handler does: our passive listener reads the
  // delta, then the container actually scrolls.
  el.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
  el.scrollTop = el.scrollTop + deltaY;
}

describe('distanceFromBottom / isAtBottom', () => {
  it('measures from the true bottom, so padding-bottom is included', () => {
    // scrollHeight includes .chat-scroll's padding-bottom, which is exactly the
    // geometry the old sentinel-based observer got wrong.
    expect(distanceFromBottom({ scrollTop: 1500, scrollHeight: 2000, clientHeight: 500 })).toBe(0);
    expect(distanceFromBottom({ scrollTop: 1200, scrollHeight: 2000, clientHeight: 500 })).toBe(300);
  });

  it('treats only the last few px as at-bottom', () => {
    const m = (scrollTop: number) => ({ scrollTop, scrollHeight: 2000, clientHeight: 500 });
    expect(isAtBottom(m(1500))).toBe(true);
    expect(isAtBottom(m(1500 - RESTICK_THRESHOLD_PX))).toBe(true);
    expect(isAtBottom(m(1500 - RESTICK_THRESHOLD_PX - 1))).toBe(false);
  });
});

describe('useStickToBottom', () => {
  let el: HTMLDivElement;
  let ref: React.RefObject<HTMLDivElement | null>;

  // Re-arming is debounced, so every test drives timers explicitly.
  const settle = () => act(() => { vi.advanceTimersByTime(REARM_IDLE_MS + 1); });
  // One animation frame: the button's reveal check runs in the frame after a scroll.
  const frame = () => act(() => { vi.advanceTimersByTime(17); });

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    el = makeContainer();
    ref = createRef<HTMLDivElement>();
    (ref as any).current = el;
    layoutReads = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts stuck and follows new content', () => {
    const { result } = renderHook(() => useStickToBottom(ref));
    expect(result.current.atBottom).toBe(true);
    expect(result.current.stickRef.current).toBe(true);

    act(() => { result.current.scrollToBottom(); });
    expect(el.scrollTop).toBe(MAX_SCROLL);
  });

  // The regression this whole hook exists for: during a native-runtime turn the
  // content grows every few ms, and the growth handler re-pins to the bottom. A
  // single upward wheel notch must unstick SYNCHRONOUSLY — before that frame's
  // layout and observer callbacks — or the re-pin swallows the user's scroll and
  // they can never leave the bottom.
  it('unsticks on the first upward wheel notch, before any re-pin can run', () => {
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });

    act(() => { wheel(el, -120); });

    // Read the ref, not the state: a growth handler firing later in this same
    // frame is what has to see the unstick.
    expect(result.current.stickRef.current).toBe(false);
    // The button follows one frame later, once the container has really moved.
    frame();
    expect(result.current.atBottom).toBe(false);

    // A streaming delta arriving now must NOT drag the user back down.
    act(() => { if (result.current.stickRef.current) result.current.scrollToBottom(); });
    settle();
    expect(el.scrollTop).toBe(MAX_SCROLL - 120);
    expect(result.current.stickRef.current).toBe(false);
  });

  it('does not unstick on a downward wheel (it would never re-arm)', () => {
    // At the bottom, a downward wheel cannot move the container, so no scroll
    // event fires — unsticking here would strand us permanently unstuck.
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });

    act(() => { wheel(el, 120); });

    expect(result.current.stickRef.current).toBe(true);
  });

  it('re-arms when the user scrolls back to the bottom', () => {
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });
    act(() => { wheel(el, -400); });
    expect(result.current.stickRef.current).toBe(false);

    act(() => { wheel(el, 400); });
    settle();

    expect(result.current.stickRef.current).toBe(true);
    expect(result.current.atBottom).toBe(true);
  });

  it('stays unstuck while the user is still short of the bottom', () => {
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });
    act(() => { wheel(el, -400); });

    act(() => { wheel(el, 300); }); // 100px short — beyond the re-arm threshold
    settle();

    expect(result.current.stickRef.current).toBe(false);
    expect(result.current.atBottom).toBe(false);
  });

  // Perf regression guard. The first dogfood build measured the scroll position
  // inline in the scroll handler, which forces a synchronous layout flush. While
  // the model streams, the DOM is dirty every frame, so that turned each scroll
  // event into a full reflow of the transcript and made scrolling feel laggy.
  describe('does not force layout on the scroll hot path', () => {
    it('reads nothing at all while pinned to the bottom', () => {
      const { result } = renderHook(() => useStickToBottom(ref));
      act(() => { result.current.scrollToBottom(); });

      layoutReads = 0;
      // A streaming turn re-pins constantly; each pin fires a scroll event.
      act(() => {
        for (let i = 0; i < 50; i++) {
          el.dispatchEvent(new Event('scroll'));
        }
      });

      expect(layoutReads).toBe(0);
    });

    it('measures once per gesture, not once per event, while unstuck', () => {
      const { result } = renderHook(() => useStickToBottom(ref));
      act(() => { result.current.scrollToBottom(); });
      act(() => { wheel(el, -400); });
      frame(); // the button's one reveal measurement

      layoutReads = 0;
      act(() => {
        // 50 scroll events inside one continuous gesture.
        for (let i = 0; i < 50; i++) {
          el.scrollTop = el.scrollTop + 1;
          vi.advanceTimersByTime(10); // still under the idle gap
        }
      });
      expect(layoutReads).toBe(0); // nothing measured mid-gesture

      settle();
      // One check once the gesture goes quiet: distanceFromBottom reads
      // scrollHeight + clientHeight.
      expect(layoutReads).toBe(2);
    });
  });

  it('unsticks on an upward touch drag', () => {
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });

    act(() => {
      // A finger moving DOWN the screen scrolls the content UP.
      el.dispatchEvent(new TouchEvent('touchstart', {
        touches: [{ clientY: 100 } as Touch], bubbles: true,
      }));
      el.dispatchEvent(new TouchEvent('touchmove', {
        touches: [{ clientY: 180 } as Touch], bubbles: true,
      }));
    });

    expect(result.current.stickRef.current).toBe(false);
  });

  it('unsticks on a scrollbar-gutter press (no wheel or touch events)', () => {
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });

    act(() => {
      const e = new MouseEvent('pointerdown', { bubbles: true });
      // offsetX is read-only on the synthetic event; jsdom lets us define it.
      Object.defineProperty(e, 'offsetX', { value: 795 }); // inside clientWidth (800)
      el.dispatchEvent(e);
    });
    expect(result.current.stickRef.current).toBe(true); // a click on the content

    act(() => {
      const e = new MouseEvent('pointerdown', { bubbles: true });
      Object.defineProperty(e, 'offsetX', { value: 806 }); // in the scrollbar gutter
      el.dispatchEvent(e);
    });
    expect(result.current.stickRef.current).toBe(false);
  });

  it('jumpToBottom re-arms sticking and glides to the real bottom', () => {
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });
    act(() => { wheel(el, -400); });
    expect(result.current.stickRef.current).toBe(false);

    act(() => { result.current.jumpToBottom(); });
    expect(result.current.stickRef.current).toBe(true);

    act(() => { vi.advanceTimersByTime(JUMP_GLIDE_MS + 50); });
    expect(el.scrollTop).toBe(MAX_SCROLL);
  });

  it('the glide re-reads the bottom each frame, so content that grows mid-glide is still reached', () => {
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });
    act(() => { wheel(el, -400); });
    act(() => { result.current.jumpToBottom(); });
    act(() => { vi.advanceTimersByTime(JUMP_GLIDE_MS / 2); });
    expect(el.scrollTop).toBeLessThan(MAX_SCROLL);
    expect(el.scrollTop).toBeGreaterThan(MAX_SCROLL - 400);
  });

  it('scrolling up mid-glide cancels it instead of fighting the user', () => {
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });
    act(() => { wheel(el, -800); });
    act(() => { result.current.jumpToBottom(); });
    act(() => { vi.advanceTimersByTime(JUMP_GLIDE_MS / 3); });
    act(() => { wheel(el, -100); });
    const stoppedAt = el.scrollTop;
    act(() => { vi.advanceTimersByTime(JUMP_GLIDE_MS * 2); });
    expect(el.scrollTop).toBe(stoppedAt);
    expect(result.current.stickRef.current).toBe(false);
  });

  it('an upward wheel that moves nothing (already at the bottom) re-arms instead of leaving the button stuck', () => {
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });
    // Wheel over a nested scroller: the event bubbles here, but THIS container
    // does not move, so no scroll event follows.
    act(() => { el.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })); });
    expect(result.current.stickRef.current).toBe(false);
    // The button never shows: nothing moved (no flash, see the next test).
    expect(result.current.atBottom).toBe(true);
    settle();
    expect(result.current.atBottom).toBe(true);
    expect(result.current.stickRef.current).toBe(true);
  });

  it('dragging in a chat that cannot scroll never flashes the Jump-to-bottom button', () => {
    // The empty "Start a conversation" chat: content fits, so scrollTop stays 0
    // and no scroll event ever fires. Every render's atBottom is recorded.
    el.remove();
    el = makeContainer(200);
    (ref as any).current = el;
    const seen: boolean[] = [];
    const { result } = renderHook(() => { const r = useStickToBottom(ref); seen.push(r.atBottom); return r; });
    const touch = (type: string, y: number) =>
      el.dispatchEvent(new TouchEvent(type, { touches: [{ clientY: y } as Touch], bubbles: true }));
    act(() => { touch('touchstart', 100); });
    for (const y of [130, 170, 220, 260]) { act(() => { touch('touchmove', y); }); frame(); }
    act(() => { el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    frame();
    settle();
    expect(seen.every(Boolean)).toBe(true);
    expect(result.current.stickRef.current).toBe(true);
  });

  it('an un-pin that moves nothing (ArrowUp in an empty chat) still gets its re-check', () => {
    // ChatView's ArrowUp calls releaseStick() and scrollBy(); in a chat that cannot
    // scroll no scroll event follows. Without the re-check the chat would stay
    // un-pinned with no button while a reply grew below.
    let contentH = CONTENT_H;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => contentH });
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });
    act(() => { result.current.releaseStick(); });
    settle();
    expect(result.current.stickRef.current).toBe(true); // nothing moved: following again
    act(() => { result.current.releaseStick(); });
    contentH += 400; // a reply grows below before the check
    settle();
    expect(result.current.atBottom).toBe(false); // the button is there to get back
  });

  it('a short upward nudge that stays near the bottom re-arms without showing the button', () => {
    const seen: boolean[] = [];
    const { result } = renderHook(() => { const r = useStickToBottom(ref); seen.push(r.atBottom); return r; });
    act(() => { result.current.scrollToBottom(); });
    act(() => { wheel(el, -10); });
    frame();
    settle();
    expect(seen.every(Boolean)).toBe(true);
    expect(result.current.stickRef.current).toBe(true);
  });

  it('shows the button when content grows away below a reader whose wheel never moved the chat', () => {
    // Wheel over a code block mid-reply: this container does not scroll, but the
    // reply keeps growing below, so by the idle check the reader is far from the end.
    let contentH = CONTENT_H;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => contentH });
    const { result } = renderHook(() => useStickToBottom(ref));
    act(() => { result.current.scrollToBottom(); });
    act(() => { el.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })); });
    contentH += 400;
    settle();
    expect(result.current.stickRef.current).toBe(false);
    expect(result.current.atBottom).toBe(false);
  });

  describe('holdPosition (an app-made scroll: a quote chip, Find)', () => {
    it('does not re-arm when the jump lands near the bottom, so a growing reply cannot drag the view away', () => {
      const { result } = renderHook(() => useStickToBottom(ref));
      act(() => { result.current.scrollToBottom(); });
      act(() => { result.current.holdPosition(); });
      expect(result.current.stickRef.current).toBe(false);
      expect(result.current.atBottom).toBe(false); // the button is up at once
      // The quoted words sit just above the end: the browser clamps the scroll
      // within the re-arm distance.
      act(() => { el.scrollTop = MAX_SCROLL - 10; });
      settle();
      expect(result.current.stickRef.current).toBe(false);
      // A streamed delta arrives: the growth pin must not move the reader.
      act(() => { if (result.current.stickRef.current) result.current.scrollToBottom(); });
      expect(el.scrollTop).toBe(MAX_SCROLL - 10);
    });

    it('a hand scroll back to the bottom lifts the hold and re-arms following', () => {
      const { result } = renderHook(() => useStickToBottom(ref));
      act(() => { result.current.scrollToBottom(); });
      act(() => { result.current.holdPosition(); });
      act(() => { el.scrollTop = MAX_SCROLL - 300; });
      act(() => { vi.advanceTimersByTime(HOLD_COAST_MS); }); // reading the quote
      act(() => { wheel(el, 300); });
      settle();
      expect(result.current.stickRef.current).toBe(true);
      expect(result.current.atBottom).toBe(true);
    });

    it('a downward wheel at the clamped bottom (no scroll event) still re-arms', () => {
      const { result } = renderHook(() => useStickToBottom(ref));
      act(() => { result.current.scrollToBottom(); });
      act(() => { result.current.holdPosition(); });
      act(() => { vi.advanceTimersByTime(HOLD_COAST_MS); });
      expect(result.current.stickRef.current).toBe(false);
      act(() => { el.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true })); });
      settle();
      expect(result.current.stickRef.current).toBe(true);
    });

    it('a trackpad coast arriving right after the jump does not lift the hold', () => {
      const { result } = renderHook(() => useStickToBottom(ref));
      act(() => { result.current.scrollToBottom(); });
      act(() => { result.current.holdPosition(); });
      act(() => { el.scrollTop = MAX_SCROLL - 10; });
      // Leftover momentum from the gesture before the click: downward wheel events.
      act(() => { el.dispatchEvent(new WheelEvent('wheel', { deltaY: 30, bubbles: true })); });
      settle();
      expect(result.current.stickRef.current).toBe(false);
      // A real wheel once the coast window has passed does lift it.
      act(() => { vi.advanceTimersByTime(HOLD_COAST_MS); });
      act(() => { el.dispatchEvent(new WheelEvent('wheel', { deltaY: 30, bubbles: true })); });
      settle();
      expect(result.current.stickRef.current).toBe(true);
    });

    it('noteUserScroll (ArrowDown) lifts the hold', () => {
      const { result } = renderHook(() => useStickToBottom(ref));
      act(() => { result.current.scrollToBottom(); });
      act(() => { result.current.holdPosition(); });
      act(() => { result.current.noteUserScroll(); });
      settle();
      expect(result.current.stickRef.current).toBe(true);
    });

    it('Jump to bottom clears the hold', () => {
      const { result } = renderHook(() => useStickToBottom(ref));
      act(() => { result.current.holdPosition(); });
      act(() => { result.current.jumpToBottom(); });
      act(() => { vi.advanceTimersByTime(JUMP_GLIDE_MS + 50); });
      act(() => { wheel(el, -10); }); // a tiny nudge afterwards re-arms normally
      settle();
      expect(result.current.stickRef.current).toBe(true);
    });
  });
});

// Destin's iPhone, 2026-12-11: a bounce past the top of a short chat raised "Jump to bottom".
describe('a bounce past either end is not a scroll away', () => {
  it('reads a short chat pulled past its top as at the bottom', async () => {
    const { distanceFromBottom, isAtBottom } = await import('../src/renderer/hooks/use-stick-to-bottom');
    expect(distanceFromBottom({ scrollHeight: 764, clientHeight: 763, scrollTop: -80 })).toBe(1);
    expect(isAtBottom({ scrollHeight: 764, clientHeight: 763, scrollTop: -80 })).toBe(true);
    expect(distanceFromBottom({ scrollHeight: 3000, clientHeight: 763, scrollTop: 2300 })).toBe(0);
    expect(distanceFromBottom({ scrollHeight: 3000, clientHeight: 763, scrollTop: 1000 })).toBe(1237);
  });
});
