// @vitest-environment jsdom
// A finger's press-and-hold: text is the phone's to select, things get the app's menu, and a mouse's
// right-click is as it always was (touch-press.ts, context-menu/).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { ContextMenuHost } from '../src/renderer/components/context-menu/ContextMenuHost';
import { ContextMenu } from '../src/renderer/components/context-menu/ContextMenu';
import { placeMenu } from '../src/renderer/components/context-menu/place-menu';
import { isPhoneTextHold } from '../src/renderer/touch-press';
import { held } from '../src/renderer/components/header/phone-session-menu';

function press(pointerType: 'mouse' | 'touch', target: Element = document.body) {
  const e = new MouseEvent('pointerdown', { bubbles: true }) as MouseEvent & { pointerType: string };
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  target.dispatchEvent(e);
}
function hold(target: Element): boolean {
  const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 });
  act(() => { target.dispatchEvent(e); });
  return e.defaultPrevented;
}
const labels = () => [...document.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent);

let chat: HTMLElement;
beforeEach(() => {
  chat = document.createElement('div');
  chat.innerHTML = '<div class="chat-scroll"><div class="assistant-bubble"><p>hello there <a href="https://x.test/">a link</a></p></div>'
    + '<span data-file-path="/tmp/a.txt">a.txt</span></div><textarea class="input-bar-textarea">typed</textarea>';
  document.body.append(chat);
});
afterEach(() => { cleanup(); getSelection()!.removeAllRanges(); chat.remove(); press('mouse'); vi.useRealTimers(); });
const q = (s: string) => chat.querySelector(s) as HTMLElement;

describe('whose press-and-hold it is', () => {
  it('words and text boxes are the phone’s; links and file names are ours', () => {
    expect(isPhoneTextHold(q('p'))).toBe(true);
    expect(isPhoneTextHold(q('textarea'))).toBe(true);
    expect(isPhoneTextHold(q('a'))).toBe(false);
    expect(isPhoneTextHold(q('[data-file-path]'))).toBe(false);
    const chrome = document.createElement('div');
    chrome.style.userSelect = 'none';
    chat.append(chrome);
    expect(isPhoneTextHold(chrome)).toBe(false);
  });

  it('a finger on words or in the message box is left to the phone', () => {
    render(<ContextMenuHost />);
    press('touch');
    expect(hold(q('p'))).toBe(false);
    expect(hold(q('textarea'))).toBe(false);
    expect(labels()).toEqual([]);
  });

  it('a mouse right-click opens the same menus as before, shortcuts and all', () => {
    render(<ContextMenuHost />);
    press('mouse');
    expect(hold(q('p'))).toBe(true);
    expect(labels().join()).toMatch(/Copy(Ctrl\+|⌘)C/);
    act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(hold(q('textarea'))).toBe(true);
    expect(labels().join()).toContain('Paste');
  });

  it('a finger on a link gets our menu with no keyboard shortcuts, and drops the word the phone picked', () => {
    render(<ContextMenuHost />);
    press('touch');
    getSelection()!.selectAllChildren(q('p'));
    expect(hold(q('a'))).toBe(true);
    expect(getSelection()!.toString()).toBe('');
    expect(labels()).toContain('Open link');
    expect(labels().join()).not.toMatch(/Ctrl|⌘/);
  });
});

describe('the menu beside a finger’s selection', () => {
  const select = (el: Element) => act(() => {
    getSelection()!.removeAllRanges();
    getSelection()!.selectAllChildren(el);
    document.dispatchEvent(new Event('selectionchange'));
  });

  it('waits for the selection to settle, and offers only what the phone’s own bar does not', () => {
    vi.useFakeTimers();
    render(<ContextMenuHost />);
    press('touch');
    select(q('p'));
    expect(labels()).toEqual([]);
    act(() => { vi.advanceTimersByTime(400); });
    expect(labels()).toEqual(['Ask about this', 'Select message']);
    // Dragging a handle: out of the way until it stops.
    act(() => { document.dispatchEvent(new Event('selectionchange')); });
    expect(labels()).toEqual([]);
  });

  it('keeps the selection when an item is pressed', () => {
    vi.useFakeTimers();
    render(<ContextMenuHost />);
    press('touch');
    select(q('p'));
    act(() => { vi.advanceTimersByTime(400); });
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    document.querySelector('[role="menuitem"]')!.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });

  it('never appears for a mouse, or for words in the message box', () => {
    vi.useFakeTimers();
    render(<ContextMenuHost />);
    press('mouse');
    select(q('p'));
    act(() => { vi.advanceTimersByTime(400); });
    press('touch');
    select(q('textarea'));
    act(() => { vi.advanceTimersByTime(400); });
    expect(labels()).toEqual([]);
  });
});

describe('a tap outside an open menu', () => {
  const entries = [{ type: 'item' as const, id: 'x', label: 'X', icon: 'copy' as const, run: () => {} }];
  function outside(pointerType: 'mouse' | 'touch') {
    const button = document.createElement('button');
    const clicked = vi.fn();
    const close = vi.fn();
    button.addEventListener('click', clicked);
    chat.append(button);
    render(<ContextMenu x={1} y={1} entries={entries} onClose={close} />);
    press(pointerType, button);
    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(close).toHaveBeenCalled();
    return clicked;
  }

  it('by finger only closes the menu', () => { expect(outside('touch')).not.toHaveBeenCalled(); });
  it('by mouse also presses what was clicked, as before', () => { expect(outside('mouse')).toHaveBeenCalledTimes(1); });
});

describe('where a menu goes', () => {
  const size = { width: 200, height: 150 };
  // A 390px phone with its keyboard up.
  const area = { left: 0, top: 0, width: 390, height: 480 };

  it('stays on screen and above the keyboard', () => {
    const at = placeMenu({ x: 300, y: 460 }, size, area);
    expect(at.left).toBeGreaterThanOrEqual(8);
    expect(at.left + size.width).toBeLessThanOrEqual(382);
    expect(at.top + size.height).toBeLessThanOrEqual(472);
  });

  it('sits below a selection, clear of its handles, or above it when there is no room', () => {
    expect(placeMenu({ x: 20, y: 120, selectionTop: 100 }, size, area).top).toBe(160);
    expect(placeMenu({ x: 20, y: 420, selectionTop: 400 }, size, area).top).toBe(400 - 72 - 150);
  });
});

describe('a finger that rested before moving', () => {
  it('is holding, not swiping', () => {
    expect(held(1000, { timeStamp: 1200 })).toBe(false);
    expect(held(1000, { timeStamp: 1400 })).toBe(true);
  });
});
