// @vitest-environment jsdom
// WHY: Destin, 2026-12-10: "the swipe out back to chat also needs to work from settings/projects/pages etc."
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';
import { usePhonePlaceSwipe } from './phone-place-nav';
import { registerPhoneNav, type PhoneDest } from './phone-tabs';

// A finger: pointer events with a touch pointer, as a phone sends them.
function finger(target: Element, type: string, x: number, y: number) {
  const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }) as MouseEvent & { pointerId: number; pointerType: string; isPrimary: boolean };
  Object.assign(e, { pointerId: 1, pointerType: 'touch', isPrimary: true });
  target.dispatchEvent(e);
}

function screen(cls = 'screen-view') {
  const el = document.createElement('div');
  el.className = cls;
  Object.defineProperty(el, 'offsetWidth', { value: 390 });
  const row = document.createElement('p');
  el.appendChild(row);
  document.body.appendChild(el);
  return { el, row };
}

describe('swipe a phone screen away to the left, back to the chat (usePhonePlaceSwipe)', () => {
  const nav = vi.fn<(d: PhoneDest) => void>(); let off: () => void;
  beforeEach(() => { vi.useFakeTimers(); nav.mockClear(); off = registerPhoneNav(nav); });
  afterEach(() => { off(); cleanup(); document.body.innerHTML = ''; vi.useRealTimers(); });

  const swipe = (on: Element, toX: number) => {
    finger(on, 'pointerdown', 300, 400);
    finger(on, 'pointermove', 270, 402);
    finger(on, 'pointermove', toX, 404);
    finger(on, 'pointerup', toX, 404);
    vi.advanceTimersByTime(600);
  };

  it('a drag past a third of the screen shows the chat', () => {
    renderHook(() => usePhonePlaceSwipe(true));
    const { row } = screen();
    swipe(row, 100);
    expect(nav).toHaveBeenCalledWith('chat');
  });

  it('a short drag springs back and closes nothing', () => {
    renderHook(() => usePhonePlaceSwipe(true));
    const { el, row } = screen();
    finger(row, 'pointerdown', 300, 400);
    finger(row, 'pointermove', 270, 402);
    vi.advanceTimersByTime(400); // the finger rests, so it is not a flick either
    finger(row, 'pointermove', 250, 402);
    vi.advanceTimersByTime(400);
    finger(row, 'pointerup', 250, 402);
    vi.advanceTimersByTime(600);
    expect(nav).not.toHaveBeenCalled();
    expect(el.style.transform).toBe('');
  });

  it('works on an open Settings, not on one parked off-screen', () => {
    renderHook(() => usePhonePlaceSwipe(true));
    swipe(screen('phone-page-shell translate-x-full').row, 100);
    expect(nav).not.toHaveBeenCalled();
    swipe(screen('phone-page-shell translate-x-0').row, 100);
    expect(nav).toHaveBeenCalledWith('chat');
  });

  it('fades the dimming layer behind Settings with the swipe, so the chat is not seen dark and then brightening', () => {
    renderHook(() => usePhonePlaceSwipe(true));
    const dim = document.createElement('div'); dim.className = 'layer-scrim'; dim.style.opacity = '1';
    const { el, row } = screen('phone-page-shell translate-x-0');
    document.body.insertBefore(dim, el);
    swipe(row, 100);
    expect(nav).toHaveBeenCalledWith('chat');
    // The swipe's own offset stays until the app has parked Settings off-screen (build 30 took it away after two
    // frames, and an open Settings flashed back): still held here, let go once the screen is marked closed.
    expect(el.style.transform).toBe('translateX(-100%)');
    el.className = 'phone-page-shell translate-x-full';
    vi.advanceTimersByTime(50);
    expect(el.style.transform).toBe('');
    expect(dim.style.opacity).toBe('0');
    expect(dim.style.transition).toBe('opacity 300ms ease-out');
    dim.remove();
  });

  it('leaves alone: an up-and-down scroll, a sideways scroller, a text box, a running game, the chat itself', () => {
    renderHook(() => usePhonePlaceSwipe(true));
    const { el, row } = screen();
    finger(row, 'pointerdown', 300, 400); finger(row, 'pointermove', 280, 470); finger(row, 'pointerup', 280, 470);
    for (const [tag, cls] of [['div', 'scroll-mask-x'], ['input', '']] as const) {
      const inner = document.createElement(tag); inner.className = cls; el.appendChild(inner);
      swipe(inner, 100);
    }
    // A game that is OPEN uses sideways swipes itself.
    const game = document.createElement('div'); game.setAttribute('data-game-open', ''); el.appendChild(game);
    swipe(game, 100);
    const chat = document.createElement('div'); document.body.appendChild(chat);
    swipe(chat, 100);
    expect(nav).not.toHaveBeenCalled();
  });

  // Destin, 2026-12-14, build 28: "swipe to close still isnt working from games or marketplace. everything in the drawer
  // should support the same swipe to close back to chat".
  it('works on Marketplace and Library, which are plain fixed pages marked data-swipe-away', () => {
    renderHook(() => usePhonePlaceSwipe(true));
    const { row } = screen('fixed inset-0 phone-page'); // not a .screen-view
    row.parentElement!.setAttribute('data-swipe-away', '');
    swipe(row, 100);
    expect(nav).toHaveBeenCalledWith('chat');
  });

  it('works on the Games list, and still leaves a game that is open alone', () => {
    renderHook(() => usePhonePlaceSwipe(true));
    const { el, row } = screen();
    const panel = document.createElement('div'); panel.className = 'game-panel'; el.appendChild(panel);
    swipe(panel, 100); // the list: no data-game-open
    expect(nav).toHaveBeenCalledWith('chat');
  });

  it('does nothing outside the phone layout', () => {
    renderHook(() => usePhonePlaceSwipe(false));
    swipe(screen().row, 100);
    expect(nav).not.toHaveBeenCalled();
  });
});
