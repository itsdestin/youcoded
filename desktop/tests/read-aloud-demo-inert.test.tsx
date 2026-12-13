// @vitest-environment jsdom
// The photo helper for Read aloud (`?readAloudDemo=`) must do nothing in the real app (card 267 task 11): only the workbench may start a pretend reading.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';

const showFrozen = vi.fn();
vi.mock('../src/renderer/components/read-aloud/instance', () => ({ readAloud: () => ({ showFrozen, start: vi.fn(), download: vi.fn(), subscribe: () => () => {}, get: () => ({ phase: 'idle' }) }) }));
import { ReadAloudDemo } from '../src/renderer/components/read-aloud/ReadAloudChip';

const withAddress = (search: string) => { window.history.replaceState({}, '', `/${search}`); };

describe('ReadAloudDemo', () => {
  afterEach(() => { vi.useRealTimers(); showFrozen.mockClear(); document.body.innerHTML = ''; withAddress(''); });

  it('starts nothing outside the workbench, even with the address switch present', () => {
    vi.useFakeTimers();
    const el = document.createElement('div'); el.dataset.readKey = 'k1';
    Object.defineProperty(el, 'innerText', { value: 'long reply '.repeat(30) });
    document.body.appendChild(el);
    withAddress('?readAloudDemo=1');
    render(<ReadAloudDemo sessionId="s1" />);
    vi.advanceTimersByTime(5000);
    expect(showFrozen).not.toHaveBeenCalled();
  });

  it('still starts the frozen reading inside the workbench (the photos need it)', () => {
    vi.useFakeTimers();
    const el = document.createElement('div'); el.dataset.readKey = 'k1';
    Object.defineProperty(el, 'innerText', { value: 'long reply '.repeat(30) });
    document.body.appendChild(el);
    withAddress('?mode=workbench&readAloudDemo=1');
    render(<ReadAloudDemo sessionId="s1" />);
    vi.advanceTimersByTime(1000);
    expect(showFrozen).toHaveBeenCalledWith('k1', 's1');
  });
});
