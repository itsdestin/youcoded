// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { countTyping, movedOn, placeNow } from '../src/renderer/state/screen-place';

const all = () => true;
let stop = () => {};
afterEach(() => { stop(); document.body.innerHTML = ''; });
const field = (html: string) => { document.body.innerHTML = html; return document.body.firstElementChild as HTMLElement; };
const raise = (el: HTMLElement, e: Event) => el.dispatchEvent(e);

describe('has the person moved on since clicking Resume', () => {
  it('another chat on screen counts; the reopening chat itself, or one the app closed, does not', () => {
    const from = placeNow('a');
    expect(movedOn(from, 'a', ['new'], all)).toBe(false);
    expect(movedOn(from, 'b', ['new'], all)).toBe(true);
    expect(movedOn(from, 'new', ['new'], all)).toBe(false);
    expect(movedOn(from, 'b', ['new'], (id) => id !== 'a')).toBe(false);
    expect(movedOn(placeNow(null), null, ['new'], all)).toBe(false);
    expect(movedOn(placeNow(null), 'b', ['new'], all)).toBe(true);
  });

  it('counts letters typed into text, terminals included; not shortcuts, buttons, switches or an ignored moment', () => {
    let ignored = false;
    stop = countTyping(() => ignored);
    const after = (el: HTMLElement, e: Event) => { const from = placeNow('a'); raise(el, e); return movedOn(from, 'a', [], all); };
    const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { bubbles: true, ...init });
    expect(after(field('<textarea></textarea>'), new Event('input', { bubbles: true }))).toBe(true);
    expect(after(field('<textarea></textarea>'), key({ key: 'x' }))).toBe(true);
    expect(after(field('<textarea></textarea>'), key({ key: 'c', ctrlKey: true }))).toBe(false);
    expect(after(field('<textarea></textarea>'), key({ key: 'ArrowDown' }))).toBe(false);
    expect(after(field('<div contenteditable="true"></div>'), new Event('input', { bubbles: true }))).toBe(true);
    expect(after(field('<input type="checkbox">'), new Event('input', { bubbles: true }))).toBe(false);
    expect(after(field('<button></button>'), key({ key: ' ' }))).toBe(false);
    ignored = true;
    expect(after(field('<textarea></textarea>'), new Event('input', { bubbles: true }))).toBe(false);
  });
});
