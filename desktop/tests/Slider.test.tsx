// @vitest-environment jsdom
// The shared slider.
// WHY (Destin, submit-ticket-5#ST5-5): one slider look everywhere — Appearance's glass
// sliders and Sound's volume used the browser's thin default range.
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Slider } from '../src/renderer/components/ui';

describe('Slider', () => {
  it('is a real slider: named, valued, and it reports numbers', () => {
    const onChange = vi.fn();
    render(<Slider aria-label="Volume" aria-valuetext="50%" min={0} max={1} step={0.05} value={0.5} onChange={onChange} />);
    const s = screen.getByRole('slider', { name: 'Volume' });
    expect(s.getAttribute('aria-valuetext')).toBe('50%');
    fireEvent.change(s, { target: { value: '0.75' } });
    expect(onChange).toHaveBeenCalledWith(0.75);
  });
});
