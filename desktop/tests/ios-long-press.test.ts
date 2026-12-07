// @vitest-environment jsdom
// Press-and-hold opens the app's menus on an iPhone, which never sends `contextmenu` for a finger (ios-long-press.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installLongPressMenus } from '../src/renderer/ios-long-press';

function touch(type: string, target: Element, points: Array<{ x: number; y: number }>) {
  const e = new Event(type, { bubbles: true, cancelable: true }) as Event & { touches: unknown[] };
  e.touches = points.map((p) => ({ clientX: p.x, clientY: p.y }));
  target.dispatchEvent(e);
}

describe('press-and-hold menus on an iPhone', () => {
  let uninstall: () => void;
  let button: HTMLButtonElement;
  let menus: MouseEvent[];
  let claim = true;
  const onMenu = (e: Event) => { menus.push(e as MouseEvent); if (claim) e.preventDefault(); };

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '<button id="b">x</button><div role="menu"><div role="menuitem" id="item">Copy</div></div>';
    button = document.getElementById('b') as HTMLButtonElement;
    menus = []; claim = true;
    document.addEventListener('contextmenu', onMenu);
    uninstall = installLongPressMenus(document);
  });
  afterEach(() => { uninstall(); document.removeEventListener('contextmenu', onMenu); vi.useRealTimers(); });

  it('a finger held still for half a second asks for the menu, where the finger is', () => {
    touch('touchstart', button, [{ x: 40, y: 60 }]);
    vi.advanceTimersByTime(499);
    expect(menus).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(menus).toHaveLength(1);
    expect(menus[0]).toMatchObject({ clientX: 40, clientY: 60, button: 2 });
    expect(menus[0].target).toBe(button);
  });

  it('a scroll, a drag, a pinch or a quick tap is not a press-and-hold', () => {
    touch('touchstart', button, [{ x: 40, y: 60 }]);
    touch('touchmove', button, [{ x: 40, y: 80 }]);
    vi.advanceTimersByTime(600);
    touch('touchstart', button, [{ x: 40, y: 60 }, { x: 90, y: 60 }]);
    vi.advanceTimersByTime(600);
    touch('touchstart', button, [{ x: 40, y: 60 }]);
    touch('touchend', button, []);
    vi.advanceTimersByTime(600);
    touch('touchstart', button, [{ x: 40, y: 60 }]);
    document.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(600);
    expect(menus).toHaveLength(0);
  });

  it('a finger that only trembles still counts', () => {
    touch('touchstart', button, [{ x: 40, y: 60 }]);
    touch('touchmove', button, [{ x: 44, y: 57 }]);
    vi.advanceTimersByTime(500);
    expect(menus).toHaveLength(1);
  });

  it('after a menu opened, lifting the finger neither presses what was held nor closes the menu', () => {
    const clicks = vi.fn();
    const presses = vi.fn();
    button.addEventListener('click', clicks);
    window.addEventListener('mousedown', presses, true); // how the menu closes itself on an outside press
    touch('touchstart', button, [{ x: 40, y: 60 }]);
    vi.advanceTimersByTime(500);
    touch('touchend', button, []);
    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(clicks).not.toHaveBeenCalled();
    expect(presses).not.toHaveBeenCalled();
    // The next tap is an ordinary one again.
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(clicks).toHaveBeenCalledTimes(1);
    window.removeEventListener('mousedown', presses, true);
  });

  it('choosing an item in the menu that opened works', () => {
    const chosen = vi.fn();
    document.getElementById('item')!.addEventListener('click', chosen);
    touch('touchstart', button, [{ x: 40, y: 60 }]);
    vi.advanceTimersByTime(500);
    document.getElementById('item')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(chosen).toHaveBeenCalledTimes(1);
  });

  it('where the app has no menu, the tap after a hold is left alone', () => {
    claim = false;
    const clicks = vi.fn();
    button.addEventListener('click', clicks);
    touch('touchstart', button, [{ x: 40, y: 60 }]);
    vi.advanceTimersByTime(500);
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(clicks).toHaveBeenCalledTimes(1);
  });
});

describe('what a press-and-hold may select on an iPhone', () => {
  const css = readFileSync(join(__dirname, '../src/renderer/styles/globals.css'), 'utf8');
  const index = readFileSync(join(__dirname, '../src/renderer/index.tsx'), 'utf8');

  it('nothing but real content: the whole window can no longer turn blue', () => {
    expect(index).toContain("document.documentElement.dataset.phoneOs = 'ios'");
    expect(css).toMatch(/html\[data-phone-os="ios"\] body \{\s*-webkit-user-select: none;/);
    const optIn = /html\[data-phone-os="ios"\] :is\(([^{]+)\) \{\s*-webkit-user-select: text;/.exec(css)?.[1] ?? '';
    // Messages, an open file, code and text boxes stay selectable: these are what people copy.
    for (const content of ['.assistant-bubble', '.user-bubble', '[data-artifact-viewer]', '.yc-code-block', '.select-text', 'input', 'textarea']) expect(optIn).toContain(content);
  });
});
