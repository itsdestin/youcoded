// The spinner draws every 80ms: its colour must be left to the browser (a CSS variable), never read back from the page,
// which forces a style recalculation on every draw.
// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import BrailleSpinner from '../src/renderer/components/BrailleSpinner';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('BrailleSpinner', () => {
  it('cycles theme colours without reading computed style', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const read = vi.spyOn(window, 'getComputedStyle');
    const { container } = render(<BrailleSpinner />);
    const span = container.querySelector('span')!;
    const seen = new Set([span.style.color]);
    for (let i = 0; i < 4; i++) { act(() => { vi.advanceTimersByTime(640); }); seen.add(span.style.color); }
    expect([...seen].sort()).toEqual([
      'var(--accent, #85C1E9)', 'var(--fg-2, #D0D0D0)', 'var(--fg-dim, #B0B0B0)', 'var(--fg-muted, #A8D8A8)',
    ]);
    expect(read).not.toHaveBeenCalled();
  });
});
