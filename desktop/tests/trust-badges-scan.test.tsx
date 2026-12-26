// @vitest-environment jsdom
// Pins the scan badge's hover hint wiring, the claims it may and may not make, and what the source badge names.

import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import { ScanBadge, scanExplainer, SourceBadge, sourceLabel, sourceExplainer } from '../src/renderer/components/marketplace/TrustBadges';
import type { CatalogMeta } from '../src/shared/catalog-types';

afterEach(cleanup);

describe('ScanBadge', () => {
  it('puts the explanation on hover, keyed to the status', () => {
    const { container } = render(<ScanBadge scan={{ status: 'unchecked' }} />);
    const badge = container.querySelector('[data-scan="unchecked"]')!;
    expect(badge.getAttribute('data-hint')).toBe(scanExplainer({ status: 'unchecked' }));
  });

  it('counts the findings in the caution label', () => {
    render(<ScanBadge scan={{ status: 'caution', findings: ['a', 'b'] }} />);
    expect(screen.getByText(/\b2\b/)).toBeInTheDocument();
  });

  it('never claims a check that did not happen', () => {
    // WHY kept: the badge may say files were read only when the scan ran, and the unchecked state must never imply a clean result.
    expect(scanExplainer({ status: 'checked' })).toMatch(/read every file/i);
    expect(scanExplainer({ status: 'unchecked' })).not.toMatch(/found nothing/i);
    expect(scanExplainer({ status: 'unchecked' })).not.toBe(scanExplainer({ status: 'checked' }));
  });
});

describe('SourceBadge', () => {
  const origin = (tier: 'youcoded' | 'verified' | 'community', mirroredFrom?: string) =>
    ({ tier, ...(mirroredFrom ? { mirroredFrom } : {}) }) as CatalogMeta['origin'];

  it('shows the real source name, not a trust tier', () => {
    expect(sourceLabel(origin('verified', 'anthropics/claude-plugins-official'))).toBe('Anthropic');
    expect(sourceLabel(origin('verified', 'github/awesome-copilot'))).toBe('GitHub');
    expect(sourceLabel(origin('community', 'Docker MCP Catalog'))).toBe('Docker');
    expect(sourceLabel(origin('youcoded'))).toBe('YouCoded');
  });

  it('falls back to a readable name for an upstream we have not mapped', () => {
    expect(sourceLabel(origin('community', 'SomeOwner/some-new-list'))).toBe('some-new-list');
  });

  it('never renders the words that made a promise nobody kept, and its hover claims no vetting', () => {
    // WHY kept: this badge once said "Verified" with no check behind it; it may only name where a listing was mirrored from.
    for (const o of [origin('verified', 'github/awesome-copilot'), origin('community', 'Docker MCP Catalog')]) {
      render(<SourceBadge origin={o} />);
    }
    expect(screen.queryByText('Verified')).toBeNull();
    expect(screen.queryByText('Community')).toBeNull();
    const text = sourceExplainer(origin('verified', 'anthropics/claude-plugins-official'));
    expect(text).toMatch(/Anthropic/);
    expect(text).not.toMatch(/proved|verif/i);
  });

  it('renders nothing when there is nothing true to say', () => {
    // A community row with no upstream list: silence beats an empty trust word.
    const { container } = render(<SourceBadge origin={origin('community')} />);
    expect(container.firstChild).toBeNull();
  });
});

it('inside "What this can do" no scan result sends the person to "What this can do"', () => {
  for (const status of ['checked', 'caution', 'unreviewed']) {
    expect(scanExplainer({ status, findings: ['x'] } as never, true)).not.toContain('What this can do');
  }
});
