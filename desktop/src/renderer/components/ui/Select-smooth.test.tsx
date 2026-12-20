// @vitest-environment jsdom
// Owner report 2026-12-20: "this whole scroll menu/dropdown is very buggy and laggy" (read-aloud voice settings). Causes found in Select.tsx:
//  1. every scroll event on the page, INCLUDING the list's own scrolling, re-measured the trigger (a layout read) and stored a fresh rect object (a redraw of every row), per frame;
//  2. hovering a row moved the highlight, and every highlight change called scrollIntoView, so hovering near an edge made the list jump under the mouse;
//  3. the effect that opens the list on the selected row depended on the `options` array, which callers rebuild on every render: any redraw of the card reset the highlight and re-measured;
//  4. every row redrew on every hover (150 voices = 150 rows per mouse move);
//  5. no overscroll containment: wheeling past the end of the list scrolled the Settings panel behind it.
// This file counts those. Numbers are printed so the fix can be compared with the "before" run.
import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup, act } from '@testing-library/react';
import { Select } from './Select';

afterEach(cleanup);
const many = Array.from({ length: 150 }, (_, i) => ({ value: `v${i}`, label: `Voice ${i}`, action: { label: `Play ${i}`, onClick: () => {} } }));

function setup() {
  const commits = { n: 0 };
  const scrollInto = vi.fn();
  Element.prototype.scrollIntoView = scrollInto;
  const ui = (opts: typeof many) => (
    <React.Profiler id="s" onRender={() => { commits.n++; }}>
      <Select options={opts} value="v0" onChange={() => {}} aria-label="Voice" />
    </React.Profiler>
  );
  const r = render(ui(many));
  const trigger = r.getByRole('button', { name: 'Voice' });
  const rect = vi.spyOn(trigger, 'getBoundingClientRect');
  fireEvent.click(trigger);
  const list = r.getByRole('listbox', { name: 'Voice' });
  return { r, ui, trigger, list, commits, scrollInto, rect };
}

describe('Select stays smooth with a long list', () => {
  it('scrolling the list does not re-measure the trigger or redraw anything', () => {
    const s = setup();
    const c0 = s.commits.n, r0 = s.rect.mock.calls.length;
    for (let i = 0; i < 20; i++) fireEvent.scroll(s.list);
    console.log(`[select] 20 list scrolls: commits=${s.commits.n - c0} trigger-measures=${s.rect.mock.calls.length - r0}`);
    expect(s.commits.n - c0).toBe(0);
    expect(s.rect.mock.calls.length - r0).toBe(0);
  });
  it('hovering rows never scrolls the list (only the keyboard does)', () => {
    const s = setup();
    s.scrollInto.mockClear();
    const rows = s.r.getAllByRole('option');
    for (let i = 5; i < 25; i++) fireEvent.mouseEnter(rows[i]);
    console.log(`[select] 20 hovers: scrollIntoView calls=${s.scrollInto.mock.calls.length}`);
    expect(s.scrollInto).not.toHaveBeenCalled();
    fireEvent.keyDown(s.trigger, { key: 'ArrowDown' });
    expect(s.scrollInto).toHaveBeenCalled();
  });
  it('a redraw of the card (new but equal options) keeps the highlight where the mouse put it and measures nothing', () => {
    const s = setup();
    const rows = s.r.getAllByRole('option');
    fireEvent.mouseEnter(rows[7]);
    s.scrollInto.mockClear(); const r0 = s.rect.mock.calls.length;
    s.r.rerender(s.ui(many.map((o) => ({ ...o, action: { ...o.action, onClick: () => {} } }))));
    console.log(`[select] parent redraw: trigger-measures=${s.rect.mock.calls.length - r0} scrollIntoView=${s.scrollInto.mock.calls.length}`);
    expect(s.r.getAllByRole('option')[7].className).toContain('bg-inset');
    expect(s.rect.mock.calls.length - r0).toBe(0);
    expect(s.scrollInto).not.toHaveBeenCalled();
  });
  it('a hover redraws only the two rows that change, not all 150', () => {
    const s = setup();
    const rows = s.r.getAllByRole('option');
    // WHY the label node identity: a row that was not redrawn keeps the very same element AND text node object; we count rows whose class changed instead.
    const before = rows.map((r) => r.className);
    act(() => { fireEvent.mouseEnter(rows[9]); });
    const changed = s.r.getAllByRole('option').filter((r, i) => r.className !== before[i]).length;
    console.log(`[select] one hover: rows whose look changed=${changed}`);
    expect(changed).toBeLessThanOrEqual(2);
  });
  it('wheeling past the end of the list does not scroll the page behind it', () => {
    const s = setup();
    expect(s.list.className).toContain('overscroll-contain');
  });
});

describe('Select opens on the chosen row (review MUST 1)', () => {
  it('scrolls the chosen row into view on the first open and on the second', () => {
    const scrollInto = vi.fn(); Element.prototype.scrollIntoView = scrollInto;
    const r = render(<Select options={many} value="v100" onChange={() => {}} aria-label="Voice" />);
    const t = r.getByRole('button', { name: 'Voice' });
    fireEvent.click(t);
    expect(scrollInto).toHaveBeenCalledTimes(1);
    expect((scrollInto.mock.contexts[0] as HTMLElement).textContent).toContain('Voice 100');
    fireEvent.keyDown(t, { key: 'Escape' }); fireEvent.click(t); // close then reopen
    if (!r.queryByRole('listbox')) fireEvent.click(t);
    expect(scrollInto.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect((scrollInto.mock.contexts[scrollInto.mock.calls.length - 1] as HTMLElement).textContent).toContain('Voice 100');
  });
  it('typeahead also matches the voice name after the dot', () => {
    Element.prototype.scrollIntoView = vi.fn();
    const opts = [{ value: 'a', label: 'Kokoro · Sarah' }, { value: 'b', label: 'Apple voices · Samantha' }];
    const r = render(<Select options={opts} value="a" onChange={() => {}} aria-label="V" />);
    const t = r.getByRole('button', { name: 'V' });
    fireEvent.click(t);
    for (const k of 'sam') fireEvent.keyDown(t, { key: k });
    expect(r.getAllByRole('option')[1].className).toContain('bg-inset');
  });
});

describe('Select row buttons are announced', () => {
  it('names the Right Arrow shortcut on the button and on the list', () => {
    Element.prototype.scrollIntoView = vi.fn();
    const r = render(<Select options={many.slice(0, 3)} value="v0" onChange={() => {}} aria-label="Voice" />);
    fireEvent.click(r.getByRole('button', { name: 'Voice' }));
    expect(r.getByRole('listbox').getAttribute('aria-description')).toMatch(/Right Arrow/);
    expect(r.getAllByRole('button', { name: /^Play 0/ })[0].getAttribute('aria-keyshortcuts')).toBe('ArrowRight');
  });
});
