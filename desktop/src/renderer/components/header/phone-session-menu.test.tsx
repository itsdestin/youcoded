// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';
import { usePhoneMenuOpenSwipe } from './phone-session-menu';

// A finger on the chat's message list: pointer events with a touch pointer, as a phone sends them.
function finger(target: Element, type: string, x: number, y: number) {
  const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }) as MouseEvent & { pointerId: number; pointerType: string; isPrimary: boolean };
  Object.assign(e, { pointerId: 1, pointerType: 'touch', isPrimary: true });
  target.dispatchEvent(e);
}

function setup(menuOpen = false) {
  const list = document.createElement('div');
  list.className = 'chat-scroll';
  const bubble = document.createElement('p');
  list.appendChild(bubble);
  document.body.appendChild(list);
  const open = vi.fn();
  const menu = { current: null } as React.RefObject<HTMLElement | null>;
  renderHook(() => usePhoneMenuOpenSwipe(true, menuOpen, open, vi.fn(), menu, vi.fn()));
  return { list, bubble, open };
}

describe('swipe right in the chat opens the phone menu (usePhoneMenuOpenSwipe)', () => {
  afterEach(() => { cleanup(); document.body.innerHTML = ''; });

  it('opens on a rightward, mostly sideways move that starts in the message list', () => {
    const { bubble, open } = setup();
    finger(bubble, 'pointerdown', 40, 300);
    finger(bubble, 'pointermove', 80, 304);
    expect(open).toHaveBeenCalledTimes(1);
    finger(bubble, 'pointerup', 200, 306);
  });

  it('leaves a scroll (mostly up or down) and a leftward move alone', () => {
    const { bubble, open } = setup();
    finger(bubble, 'pointerdown', 40, 300);
    finger(bubble, 'pointermove', 60, 360);
    finger(bubble, 'pointerup', 60, 360);
    finger(bubble, 'pointerdown', 200, 300);
    finger(bubble, 'pointermove', 150, 302);
    finger(bubble, 'pointerup', 150, 302);
    expect(open).not.toHaveBeenCalled();
  });

  it('ignores a swipe that starts outside the message list, or on a box being typed in', () => {
    const { list, open } = setup();
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    finger(outside, 'pointerdown', 40, 300);
    finger(outside, 'pointermove', 120, 302);
    const box = document.createElement('textarea');
    list.appendChild(box);
    finger(box, 'pointerdown', 40, 300);
    finger(box, 'pointermove', 120, 302);
    expect(open).not.toHaveBeenCalled();
  });

  it('does nothing while the menu is already open', () => {
    const { bubble, open } = setup(true);
    finger(bubble, 'pointerdown', 40, 300);
    finger(bubble, 'pointermove', 120, 302);
    expect(open).not.toHaveBeenCalled();
  });
});
