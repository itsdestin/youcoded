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

  it('leaves alone: an up-and-down scroll, a sideways scroller, a text box, a running game, the chat itself', () => {
    renderHook(() => usePhonePlaceSwipe(true));
    const { el, row } = screen();
    finger(row, 'pointerdown', 300, 400); finger(row, 'pointermove', 280, 470); finger(row, 'pointerup', 280, 470);
    for (const [tag, cls] of [['div', 'scroll-mask-x'], ['input', ''], ['div', 'game-panel']] as const) {
      const inner = document.createElement(tag); inner.className = cls; el.appendChild(inner);
      swipe(inner, 100);
    }
    const chat = document.createElement('div'); document.body.appendChild(chat);
    swipe(chat, 100);
    expect(nav).not.toHaveBeenCalled();
  });

  it('does nothing outside the phone layout', () => {
    renderHook(() => usePhonePlaceSwipe(false));
    swipe(screen().row, 100);
    expect(nav).not.toHaveBeenCalled();
  });
});
