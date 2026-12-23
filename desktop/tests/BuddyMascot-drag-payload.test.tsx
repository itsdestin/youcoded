// @vitest-environment jsdom
// What the buddy's window sends while dragged: only window-local coordinates. On Wayland the screen
// position is computed from a window position the page never learns (frozen at 0,0), and sending it made
// the buddy bounce between two points.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';

vi.mock('../src/renderer/state/theme-context', () => ({
  useTheme: () => ({ activeTheme: null, reducedEffects: true }),
}));
vi.mock('../src/renderer/hooks/useThemeMascot', () => ({ useThemeMascot: () => null }));
vi.mock('../src/renderer/hooks/useAttentionSummary', () => ({ useAttentionSummary: () => ({ anyNeedsAttention: false, perSession: {} }) }));
vi.mock('../src/renderer/components/mascot/MascotRig', () => ({
  MascotRig: () => (
    <svg data-testid="rig">
      <path data-testid="default-rig-paint" fill="var(--rig-accent, #f0a828)" />
      <path data-testid="authored-rig-paint" fill="#2d6a4f" />
    </svg>
  ),
}));

import { BuddyMascot } from '../src/renderer/components/buddy/BuddyMascot';

type Move = { localDx: number; localDy: number };
let sent: Move[] = [];
let rafQueue: FrameRequestCallback[] = [];

/** Run whatever the component scheduled for the next frame. */
const nextFrame = () => { const q = rafQueue; rafQueue = []; for (const fn of q) fn(0); };

beforeEach(() => {
  sent = [];
  rafQueue = [];
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { rafQueue.push(fn); return rafQueue.length; });
  vi.stubGlobal('cancelAnimationFrame', () => { rafQueue = []; });
  (window as unknown as { claude: unknown }).claude = {
    buddy: {
      moveMascot: (m: Move) => { sent.push(m); },
      dragEnded: vi.fn(),
      toggleChat: vi.fn(),
      onMascotState: () => () => {},
    },
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function mascotEl() {
  const { container } = render(<BuddyMascot />);
  const el = container.querySelector('.mascot-wrap') as HTMLElement;
  // jsdom has no pointer capture; the component guards it, but be explicit.
  el.setPointerCapture = () => {};
  el.releasePointerCapture = () => {};
  return el;
}

// One drag frame. `client` is the finger inside the buddy's window; each test sets `screen` to anything,
// to prove it is unused.
function move(el: HTMLElement, client: { x: number; y: number }, screenAt: { x: number; y: number }) {
  fireEvent.pointerMove(el, { pointerId: 1, clientX: client.x, clientY: client.y, screenX: screenAt.x, screenY: screenAt.y });
  nextFrame();
}

describe('the buddy rig tint', () => {
  it('maps theme tokens on the shared mascot wrapper so rig and peek hands inherit them', () => {
    const el = mascotEl();

    expect(el.style.getPropertyValue('--rig-accent')).toBe('var(--accent)');
    expect(el.style.getPropertyValue('--rig-on-accent')).toBe('var(--on-accent)');
    expect(el.style.getPropertyValue('--rig-line')).toBe('var(--fg)');
    // Default rig fallbacks inherit the wrapper variable; authored fills stay literal.
    expect(el.querySelector('[data-testid="default-rig-paint"]')?.getAttribute('fill')).toBe('var(--rig-accent, #f0a828)');
    expect(el.querySelector('[data-testid="authored-rig-paint"]')?.getAttribute('fill')).toBe('#2d6a4f');
  });
});

// A rest and a press keep the plain arrow (a grab hand or pointer reads as a drag handle or link); the
// grip closes only once a real drag starts, and reopens on release.
describe("the mascot's cursor", () => {
  const cursorOf = (el: HTMLElement) => el.style.cursor;

  it('keeps the plain arrow while merely resting on or pressing him', () => {
    const el = mascotEl();
    expect(cursorOf(el)).toBe('default');
    expect(el.classList.contains('mascot-grabbed')).toBe(false);
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 40, clientY: 40 });
    expect(cursorOf(el)).toBe('default');
    expect(el.classList.contains('mascot-grabbed')).toBe(false);
  });

  it('closes into the grip only once the press travels past the click threshold', () => {
    const el = mascotEl();
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 40, clientY: 40 });
    // Below DRAG_THRESHOLD_PX (4): still a click in the making.
    move(el, { x: 42, y: 40 }, { x: 0, y: 0 });
    expect(cursorOf(el)).toBe('default');
    move(el, { x: 60, y: 40 }, { x: 0, y: 0 });
    expect(cursorOf(el)).toBe('grabbing');
    expect(el.classList.contains('mascot-grabbed')).toBe(true);
  });

  it('lets go of the grip on release, whether the press was a click or a drag', () => {
    const el = mascotEl();
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 40, clientY: 40 });
    fireEvent.pointerUp(el, { pointerId: 1, clientX: 40, clientY: 40 });
    expect(cursorOf(el)).toBe('default');

    fireEvent.pointerDown(el, { pointerId: 1, clientX: 40, clientY: 40 });
    move(el, { x: 70, y: 40 }, { x: 0, y: 0 });
    expect(cursorOf(el)).toBe('grabbing');
    fireEvent.pointerUp(el, { pointerId: 1, clientX: 70, clientY: 40 });
    expect(cursorOf(el)).toBe('default');
  });
});

describe('the drag payload', () => {
  it('is how far the finger has moved from the pixel it grabbed, inside the window', () => {
    const el = mascotEl();
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 40, clientY: 40, screenX: 440, screenY: 340 });
    move(el, { x: 60, y: 55 }, { x: 460, y: 355 });
    expect(sent).toEqual([{ localDx: 20, localDy: 15 }]);
  });

  it('ignores the screen position completely, however wrong it is', () => {
    // The Wayland case: the page believes its window never moves, so the screen
    // numbers it reports walk backwards while the finger walks forwards.
    const el = mascotEl();
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 40, clientY: 40, screenX: 0, screenY: 0 });
    move(el, { x: 70, y: 70 }, { x: -900, y: -900 });
    move(el, { x: 90, y: 90 }, { x: 12345, y: 12345 });
    expect(sent).toEqual([{ localDx: 30, localDy: 30 }, { localDx: 50, localDy: 50 }]);
  });

  it('sends one move per frame, the latest, however fast the pointer fires', () => {
    const el = mascotEl();
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 40, clientY: 40, screenX: 0, screenY: 0 });
    for (const x of [50, 60, 70, 80]) {
      fireEvent.pointerMove(el, { pointerId: 1, clientX: x, clientY: 40, screenX: 0, screenY: 0 });
    }
    nextFrame();
    expect(sent).toEqual([{ localDx: 40, localDy: 0 }]);
  });

  it('still knows a drag from a click when the window is following the finger', () => {
    // Once the window follows the cursor, the finger stops moving within it: the component adds back what it
    // asked main to move, or a long drag reads as a click and opens the chat.
    const el = mascotEl();
    const toggleChat = vi.fn();
    (window as unknown as { claude: { buddy: { toggleChat: unknown } } }).claude.buddy.toggleChat = toggleChat;
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 40, clientY: 40, screenX: 0, screenY: 0 });
    // Frame 1 breaks the click threshold; from here the window keeps up, so the
    // finger sits a constant 12px past the grab point for the rest of the drag.
    for (let i = 0; i < 10; i++) move(el, { x: 52, y: 40 }, { x: 0, y: 0 });
    fireEvent.pointerUp(el, { pointerId: 1, clientX: 52, clientY: 40, screenX: 0, screenY: 0 });
    expect(toggleChat).not.toHaveBeenCalled();
    expect(sent.length).toBeGreaterThan(5);
  });
});
