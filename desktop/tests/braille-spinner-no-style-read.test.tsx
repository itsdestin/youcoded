// The spinner's colours must be left to the browser (CSS variables), never read back from the page, which forces a
// style recalculation.
// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import BrailleSpinner from '../src/renderer/components/BrailleSpinner';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('BrailleSpinner', () => {
  it('cycles theme colours without reading computed style', () => {
    const read = vi.spyOn(window, 'getComputedStyle');
    render(<BrailleSpinner />);
    expect(read).not.toHaveBeenCalled();
    const rules = readFileSync('src/renderer/styles/globals.css', 'utf8').split('\n').filter((l) => l.startsWith('.braille-spinner--'));
    for (const colour of ['var(--fg-dim, #B0B0B0)', 'var(--fg-2, #D0D0D0)', 'var(--accent, #85C1E9)', 'var(--fg-muted, #A8D8A8)']) {
      expect(rules.join('\n')).toContain(colour);
    }
  });
});
