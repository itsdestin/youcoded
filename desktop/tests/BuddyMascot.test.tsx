// @vitest-environment jsdom
import React from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';

const state = vi.hoisted(() => ({ attention: false, reducedEffects: false, poses: [] as string[], platform: 'win32' as string | null }));
// The OS name hook lives in renderer/platform.ts since the one-core merge of platform helpers (was state/platform.ts).
vi.mock('../src/renderer/platform', async (importActual) => ({ ...(await importActual<typeof import('../src/renderer/platform')>()), useCurrentPlatform: () => state.platform }));
vi.mock('../src/renderer/state/theme-context', () => ({
  useTheme: () => ({ theme: 'light', activeTheme: null, reducedEffects: state.reducedEffects }),
}));
vi.mock('../src/renderer/hooks/useThemeMascot', () => ({ useThemeMascot: () => null }));
// The mascot reads the shared summary (mascot-mood.ts); "attention" here is one red session, the alert mood.
vi.mock('../src/renderer/hooks/useAttentionSummary', () => ({
  useAttentionSummary: () => (state.attention
    ? { anyNeedsAttention: true, perSession: { s1: { status: 'red' } } }
    : { anyNeedsAttention: false, perSession: {} }),
}));
// The real rig still renders (the grip mittens need it); this only records the
// pose it was asked to draw, which nothing in the DOM exposes.
vi.mock('../src/renderer/components/mascot/MascotRig', async (importActual) => {
  const actual = await importActual<typeof import('../src/renderer/components/mascot/MascotRig')>();
  const Real = actual.MascotRig;
  return {
    ...actual,
    MascotRig: (props: React.ComponentProps<typeof Real>) => {
      state.poses.push(props.pose);
      return <Real {...props} />;
    },
  };
});
import { BuddyMascot, type MascotDockState } from '../src/renderer/components/buddy/BuddyMascot';

// The mascot learns its dock state the way it does in the app: main pushes
// buddy:mascot-state and the component subscribes through window.claude.buddy.
// This fake keeps the subscription so a test can play main's part.
const bridge: { push: ((s: MascotDockState) => void) | null } = { push: null };
const win = window as unknown as { claude?: unknown };
const realClaude = win.claude;
beforeAll(() => {
  win.claude = {
    buddy: {
      onMascotState: (cb: (s: MascotDockState) => void) => {
        bridge.push = cb;
        return () => { if (bridge.push === cb) bridge.push = null; };
      },
    },
  };
});
afterAll(() => { win.claude = realClaude; });
afterEach(() => { cleanup(); state.attention = false; state.reducedEffects = false; state.poses = []; state.platform = 'win32'; });

// ─── Animation continuity ────────────────────────────────────────────────────

describe('a docked rig across attention changes', () => {
  it.each([false, true])('preserves a docked rig through repeated attention changes (reduced effects: %s)', (reducedEffects) => {
    state.reducedEffects = reducedEffects;
    const view = render(<BuddyMascot />);
    // 'docked' (out of the edge), not 'peeking': a tucked-in buddy never bounces
    // for attention (the section below), so only here does it toggle.
    expect(bridge.push).not.toBeNull();
    act(() => { bridge.push!({ mode: 'docked', edge: 'left' }); });
    const svg = view.container.querySelector('.mascot-lean svg');
    expect(svg).not.toBeNull();
    const host = svg!.parentElement!.parentElement;
    for (const attention of [true, false, true]) {
      state.attention = attention;
      view.rerender(<BuddyMascot />);
      // The grip observer watches this host; replacing it also strands async hand extraction.
      expect(view.container.querySelector('.mascot-lean svg')!.parentElement!.parentElement).toBe(host);
      expect(view.container.querySelector('.mascot-lean svg')).toBe(svg);
      expect(!!view.container.querySelector('.mascot-bounce')).toBe(attention && !reducedEffects);
    }
  });
});

// ─── Attention while docked ──────────────────────────────────────────────────

// Docked vs attention: they are separate inputs, and main can leave the dock at 'peeking' while attention
// is on. Docked wins; the notification pose shows only while he is out, so the two poses never overlap.

describe('a docked buddy that needs attention', () => {
  // jsdom has no layout, so getBBox is missing and PeekHands would never draw its
  // mittens — which would make "no mittens" pass for the wrong reason. A fake box
  // lets the grip render exactly as it does in the app.
  const realGetBBox = (SVGElement.prototype as unknown as { getBBox?: unknown }).getBBox;
  beforeAll(() => {
    (SVGElement.prototype as unknown as { getBBox: () => DOMRect }).getBBox =
      () => ({ x: 0, y: 0, width: 4, height: 4 }) as DOMRect;
  });
  afterAll(() => {
    (SVGElement.prototype as unknown as { getBBox?: unknown }).getBBox = realGetBBox;
  });

  /** Main pushes a dock state to the mounted mascot. */
  const dock = (mode: MascotDockState['mode'], edge: string | null) => {
    expect(bridge.push, 'the mascot did not subscribe to buddy:mascot-state').not.toBeNull();
    act(() => { bridge.push!({ mode, edge }); });
  };
  const sink = (c: HTMLElement) => c.querySelector<HTMLElement>('.mascot-sink')!;
  const lastPose = () => state.poses[state.poses.length - 1];
  const bouncing = (c: HTMLElement) => c.querySelector('.mascot-bounce') !== null;
  // The edge-pinned grip mittens are the only aria-hidden children of the wrapper.
  const mittens = (c: HTMLElement) => c.querySelectorAll('.mascot-wrap > [aria-hidden="true"]');

  it('stays tucked into a side edge and drops the notification pose', async () => {
    state.attention = true;
    const view = render(<BuddyMascot />);
    dock('peeking', 'right');
    expect(sink(view.container).dataset.dockMode).toBe('peeking');
    expect(lastPose()).toBe('peek-right');
    expect(bouncing(view.container)).toBe(false);
    await vi.waitFor(() => expect(mittens(view.container)).toHaveLength(2));
  });

  it('stays tucked into a top or bottom edge too', () => {
    state.attention = true;
    const view = render(<BuddyMascot />);
    dock('peeking', 'bottom');
    expect(sink(view.container).dataset.dockMode).toBe('peeking');
    expect(lastPose()).toBe('peek');
    expect(bouncing(view.container)).toBe(false);
  });

  it('shows the notification pose once main pops him out of the edge', () => {
    state.attention = true;
    const view = render(<BuddyMascot />);
    dock('peeking', 'left');
    expect(lastPose()).toBe('peek-left');
    dock('docked', 'left');
    expect(lastPose()).toBe('shocked');
    expect(bouncing(view.container)).toBe(true);
    expect(mittens(view.container)).toHaveLength(0);
  });

  it('shows the notification pose while hovered out, and drops it on tucking back', () => {
    state.attention = true;
    const view = render(<BuddyMascot />);
    dock('peeking', 'left');
    const wrap = view.container.querySelector('.mascot-wrap')!;
    // Hover is driven by pointer MOVES over his body now (not window enter) —
    // see "only his drawn body catches the pointer" below.
    fireEvent.pointerMove(wrap);
    expect(sink(view.container).dataset.dockMode).toBe('free');
    expect(lastPose()).toBe('shocked');
    fireEvent.pointerLeave(wrap);
    expect(sink(view.container).dataset.dockMode).toBe('peeking');
    expect(lastPose()).toBe('peek-left');
  });

  it('shows the notification pose when free', () => {
    state.attention = true;
    const view = render(<BuddyMascot />);
    dock('free', null);
    expect(lastPose()).toBe('shocked');
    expect(bouncing(view.container)).toBe(true);
  });
});

// ─── Hitbox ─────────────────────────────────────────────────────────────────

// On Windows/macOS only his drawn body takes clicks: the empty part of his window does nothing, and main
// is told when the pointer is on him so the rest can be click-through.
describe('only his drawn body catches the pointer', () => {
  const realFromPoint = (document as { elementFromPoint?: unknown }).elementFromPoint;
  const hits: boolean[] = [];
  let toggleChat: ReturnType<typeof vi.fn>;
  // What the browser's hit-test answers — the svg box (empty space) or a shape.
  let target: 'empty' | 'body' = 'empty';
  beforeAll(() => {
    (document as { elementFromPoint: unknown }).elementFromPoint = () => {
      const svg = document.querySelector('.mascot-lean svg');
      if (!svg) return null;
      return target === 'body' ? (svg.querySelector('path, rect, circle, ellipse') ?? svg) : svg;
    };
  });
  afterAll(() => { (document as { elementFromPoint?: unknown }).elementFromPoint = realFromPoint; });
  afterEach(() => { hits.length = 0; target = 'empty'; });
  const withBridge = () => {
    toggleChat = vi.fn();
    const buddy = (win.claude as { buddy: Record<string, unknown> }).buddy;
    buddy.mascotHit = (over: boolean) => hits.push(over);
    buddy.toggleChat = toggleChat;
  };

  it('ignores a press on the empty part of his window', () => {
    withBridge();
    const view = render(<BuddyMascot />);
    const wrap = view.container.querySelector('.mascot-wrap')!;
    fireEvent.pointerDown(wrap, { pointerId: 1, clientX: 56, clientY: 4 });
    fireEvent.pointerUp(wrap, { pointerId: 1, clientX: 56, clientY: 4 });
    expect(toggleChat).not.toHaveBeenCalled();
  });

  // Linux cannot pass clicks through, so the whole square stays him there.
  it.each(['linux', null])('keeps the whole window as his hit area on %s', (platform) => {
    state.platform = platform;
    withBridge();
    const view = render(<BuddyMascot />);
    const wrap = view.container.querySelector('.mascot-wrap')!;
    fireEvent.pointerDown(wrap, { pointerId: 1, clientX: 56, clientY: 4 });
    fireEvent.pointerUp(wrap, { pointerId: 1, clientX: 56, clientY: 4 });
    expect(toggleChat).toHaveBeenCalledTimes(1);
  });

  it('a press on his body still opens the chat', () => {
    withBridge();
    target = 'body';
    const view = render(<BuddyMascot />);
    const wrap = view.container.querySelector('.mascot-wrap')!;
    fireEvent.pointerDown(wrap, { pointerId: 1, clientX: 56, clientY: 60 });
    fireEvent.pointerUp(wrap, { pointerId: 1, clientX: 56, clientY: 60 });
    expect(toggleChat).toHaveBeenCalledTimes(1);
  });

  it('keeps the real rig shapes eligible for browser hit testing', () => {
    const view = render(<BuddyMascot />);
    const shape = view.container.querySelector('svg path, svg rect, svg circle')!;
    expect(shape).not.toBeNull();
    // WHY: mocking elementFromPoint below hid an inherited pointer-events:none
    // on MascotRig, which makes every real Windows/macOS body hit miss.
    expect(getComputedStyle(shape).pointerEvents).not.toBe('none');
  });

  it('tells main when the pointer reaches and leaves his body', () => {
    withBridge();
    const view = render(<BuddyMascot />);
    const wrap = view.container.querySelector('.mascot-wrap')!;
    expect(hits).toEqual([false]); // mount re-asserts "not on him"
    fireEvent.pointerMove(wrap, { clientX: 56, clientY: 4 });
    expect(hits).toEqual([false]); // empty space: nothing new to say
    target = 'body';
    fireEvent.pointerMove(wrap, { clientX: 56, clientY: 60 });
    target = 'empty';
    fireEvent.pointerMove(wrap, { clientX: 56, clientY: 4 });
    expect(hits).toEqual([false, true, false]);
  });
});

describe('only the main button presses him', () => {
  it('opens the chat on a left click, and not on a right or middle click', () => {
    state.platform = 'linux'; // the whole window counts as him, so no layout is needed
    const toggleChat = vi.fn();
    (win.claude as { buddy: Record<string, unknown> }).buddy.toggleChat = toggleChat;
    const view = render(<BuddyMascot />);
    const him = view.container.querySelector('.mascot-wrap')!;
    for (const button of [2, 1]) {
      fireEvent.pointerDown(him, { button, pointerId: 1 });
      fireEvent.pointerUp(him, { button, pointerId: 1 });
    }
    expect(toggleChat).not.toHaveBeenCalled();
    fireEvent.pointerDown(him, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(him, { button: 0, pointerId: 1 });
    expect(toggleChat).toHaveBeenCalledTimes(1);
    delete (win.claude as { buddy: Record<string, unknown> }).buddy.toggleChat;
  });
});
