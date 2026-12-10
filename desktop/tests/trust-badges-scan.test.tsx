// @vitest-environment jsdom
// Pins the scan badge's hover hint wiring and the source badge's silence when there is no upstream.

import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { ScanBadge, scanExplainer, SourceBadge } from '../src/renderer/components/marketplace/TrustBadges';
import type { CatalogMeta } from '../src/shared/catalog-types';

afterEach(cleanup);

describe('ScanBadge', () => {
  it('puts the explanation on hover, keyed to the status', () => {
    const { container } = render(<ScanBadge scan={{ status: 'unchecked' }} />);
    const badge = container.querySelector('[data-scan="unchecked"]')!;
    expect(badge.getAttribute('data-hint')).toBe(scanExplainer({ status: 'unchecked' }));
  });
});

describe('SourceBadge', () => {
  const origin = (tier: 'youcoded' | 'verified' | 'community', mirroredFrom?: string) =>
    ({ tier, ...(mirroredFrom ? { mirroredFrom } : {}) }) as CatalogMeta['origin'];

  it('renders nothing when there is nothing true to say', () => {
    // A community row with no upstream list: silence beats an empty trust word.
    const { container } = render(<SourceBadge origin={origin('community')} />);
    expect(container.firstChild).toBeNull();
  });
});
