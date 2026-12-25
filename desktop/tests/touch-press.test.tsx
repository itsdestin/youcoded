// @vitest-environment jsdom
// A finger's press-and-hold: typing boxes are the phone's, words and things get the app's menu, and a mouse's
// right-click is as it always was (touch-press.ts, context-menu/).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { ContextMenuHost } from '../src/renderer/components/context-menu/ContextMenuHost';
import { ContextMenu } from '../src/renderer/components/context-menu/ContextMenu';
import { placeMenu } from '../src/renderer/components/context-menu/place-menu';
import { holdKind } from '../src/renderer/touch-press';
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
afterEach(() => { cleanup(); getSelection()!.removeAllRanges(); chat.remove(); press('mouse'); vi.restoreAllMocks(); });
const q = (s: string) => chat.querySelector(s) as HTMLElement;

// jsdom has no layout, so the point and the letters' boxes are stand-ins. Its focus() also drops the
// page's selection, which no browser does.
function layout(node: Node, offset: number) {
  vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(() => {});
  (document as any).caretRangeFromPoint = () => { const r = document.createRange(); r.setStart(node, offset); return r; };
  Range.prototype.getClientRects = () => [new DOMRect(40, 100, 60, 20)] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect(40, 100, 60, 20);
}
describe('what a press-and-hold is on', () => {
  it('tells typing boxes, words and whole things apart', () => {
    expect(holdKind(q('p'))).toBe('words');
    expect(holdKind(q('textarea'))).toBe('field');
    expect(holdKind(q('a'))).toBe('thing');
    expect(holdKind(q('[data-file-path]'))).toBe('thing');
    const chrome = document.createElement('div');
    chrome.style.userSelect = 'none';
    chat.append(chrome);
    expect(holdKind(chrome)).toBe('thing');
  });

  it('a finger in the message box is left to the phone', () => {
    render(<ContextMenuHost />);
    press('touch');
    expect(hold(q('textarea'))).toBe(false);
    expect(labels()).toEqual([]);
  });

  it('a finger on words selects the word and opens the same menu a right-click does, with drag markers', () => {
    layout(q('p').firstChild!, 8);
    render(<ContextMenuHost />);
    press('touch');
    expect(hold(q('p'))).toBe(true);
    expect(getSelection()!.toString()).toBe('there');
    expect(labels()).toEqual(['Ask about this', 'Copy', 'Select all']);
    expect(document.querySelectorAll('[data-selection-handle]')).toHaveLength(2);
  });

  it('a link held while words are selected keeps its own menu', async () => {
    layout(q('p').firstChild!, 8);
    render(<ContextMenuHost />);
    press('touch');
    hold(q('p'));
    hold(q('a'));
    const link = labels();
    expect(link).not.toContain('Ask about this');
    act(() => { document.dispatchEvent(new Event('selectionchange')); }); // the browser reports the dropped selection late
    expect(labels()).toEqual(link);
    expect(link.length).toBeGreaterThan(0);
    expect(document.querySelectorAll('[data-selection-handle]')).toHaveLength(0);
  });

  it('dragging a marker puts the menu away, moves that end, and brings the menu back on release', () => {
    layout(q('p').firstChild!, 8);
    render(<ContextMenuHost />);
    press('touch');
    hold(q('p'));
    const end = document.querySelector('[data-selection-handle="end"]')!;
    const touch = (type: string) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ clientX: 50, clientY: 130 }] });
      act(() => { end.dispatchEvent(e); });
    };
    touch('touchstart');
    expect(labels()).toEqual([]);
    layout(q('p').firstChild!, 9);
    touch('touchmove');
    expect(getSelection()!.toString()).toBe('the');
    expect(labels()).toEqual([]);
    touch('touchend');
    expect(labels()).toContain('Copy');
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

  const around = (l: number, t: number, r: number, b: number) => ({
    words: { left: l, top: t, right: r, bottom: b },
    room: { left: l, top: t - 8, right: r, bottom: b + 34 },
    markers: [{ left: l - 30, top: t, right: l + 14, bottom: b }, { left: r - 14, top: t, right: r + 30, bottom: b }],
  });

  it('centres over the selected words, else under them', () => {
    expect(placeMenu({ x: 150, y: 400 }, size, area, around(140, 380, 240, 400))).toEqual({ left: 90, top: 222 });
    expect(placeMenu({ x: 150, y: 110 }, size, area, around(140, 100, 240, 120))).toEqual({ left: 90, top: 154 });
  });

  it('stays on screen for words at either edge', () => {
    expect(placeMenu({ x: 20, y: 400 }, size, area, around(10, 380, 60, 400)).left).toBe(8);
    expect(placeMenu({ x: 380, y: 400 }, size, area, around(340, 380, 385, 400)).left).toBe(182);
  });

  it('never covers a drag marker, even when the words fill the screen', () => {
    const markers = [{ left: 10, top: 10, right: 54, bottom: 70 }, { left: 300, top: 410, right: 344, bottom: 470 }];
    const at = placeMenu({ x: 100, y: 240 }, size, area, { words: { left: 0, top: 10, right: 390, bottom: 470 }, room: { left: 0, top: 2, right: 390, bottom: 504 }, markers });
    for (const m of markers) {
      const apart = at.left >= m.right || at.left + size.width <= m.left || at.top >= m.bottom || at.top + size.height <= m.top;
      expect(apart).toBe(true);
    }
  });
});

describe('a finger that rested before moving', () => {
  it('is holding, not swiping', () => {
    expect(held(1000, { timeStamp: 1200 })).toBe(false);
    expect(held(1000, { timeStamp: 1400 })).toBe(true);
  });
});
