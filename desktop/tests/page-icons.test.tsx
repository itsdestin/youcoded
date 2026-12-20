// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { PageGlyph } from '../src/renderer/components/pages/page-icons';
import type { PageCustomIcon, PageIcon } from '../src/shared/pages-types';

const house: PageCustomIcon = { version: 1, paths: ['M3 10 L12 3 L21 10', 'M5 9 L5 21 L10 21 L10 15 L14 15 L14 21 L19 21 L19 9'] };

describe('PageGlyph', () => {
  it('draws the custom paths it is given', () => {
    const { container } = render(<PageGlyph icon="page" customIcon={house} className="w-5 h-5" />);
    const svg = container.querySelector('svg')!;
    expect([...svg.children].map(p => p.getAttribute('d'))).toEqual(house.paths);
  });

  it.each([undefined, { version: 2, paths: ['M0 0'] }, { version: 1, paths: ['<script>alert(1)</script>'] }])(
    'falls back without interpreting invalid custom metadata', customIcon => {
      const { container, rerender } = render(<PageGlyph icon="timer" />);
      const legacy = container.innerHTML;
      rerender(<PageGlyph icon="timer" customIcon={customIcon as PageCustomIcon} />);
      expect(container.innerHTML).toBe(legacy);
    },
  );

  it('preserves each legacy glyph and the unknown-name default', () => {
    const { container, rerender } = render(<PageGlyph icon="page" />);
    const fallback = container.innerHTML;
    for (const icon of ['timer', 'notes', 'paint', 'chart', 'calendar', 'list', 'game', 'money', 'office'] as PageIcon[]) {
      rerender(<PageGlyph icon={icon} />);
      expect(container.querySelectorAll('path')).toHaveLength(1);
      expect(container.innerHTML).not.toBe(fallback);
    }
    rerender(<PageGlyph icon={'unknown' as PageIcon} />);
    expect(container.innerHTML).toBe(fallback);
  });
});
