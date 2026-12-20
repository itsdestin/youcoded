import { describe, it, expect } from 'vitest';
import { versionPillTooltip } from '../src/renderer/components/version-pill-tooltip';

// The pill's hover text must agree with the popup for an install owned by another package.
// WHY relations, not sentences: what matters is that a package-manager install is never
// told to "download", and that each state reads differently.
describe('versionPillTooltip', () => {
  const base = { current: '1.0.0', latest: '1.1.0', update_available: true };

  it('available, downloaded and up-to-date read differently for a normal install', () => {
    const available = versionPillTooltip(base);
    const downloaded = versionPillTooltip({ ...base, downloaded: true });
    const none = versionPillTooltip({ ...base, update_available: false });
    expect(new Set([available, downloaded, none]).size).toBe(3);
    expect(available).toContain('1.1.0');
    expect(downloaded).toContain('1.1.0');
    expect(none).toContain('1.0.0');
  });

  it('points an install owned by another package at its package manager, not a download', () => {
    const normal = versionPillTooltip(base);
    const managed = versionPillTooltip({ ...base, managed_by_other_package: true });
    expect(managed).not.toBe(normal);
    expect(managed).not.toMatch(/download/i);
  });

  it('says nothing special when there is no update', () => {
    expect(versionPillTooltip({ ...base, update_available: false, managed_by_other_package: true }))
      .toBe(versionPillTooltip({ ...base, update_available: false }));
  });
});
