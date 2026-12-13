// main/drawing-status.ts — Chromium's compositing answer decides "drawing without the graphics chip", and the offer's
// claim is handed to one window per launch (card #351).
import { describe, it, expect, vi, beforeEach } from 'vitest';

let status: Record<string, string> = { gpu_compositing: 'enabled' };
vi.mock('electron', () => ({ app: { getGPUFeatureStatus: () => status, on: vi.fn() } }));

beforeEach(() => { vi.resetModules(); });

describe('drawing status', () => {
  it('reads Chromium software compositing as drawing without the graphics chip', async () => {
    const { isSoftwareCompositing } = await import('../src/main/drawing-status');
    expect(isSoftwareCompositing('disabled_software')).toBe(true);
    expect(isSoftwareCompositing('unavailable_software')).toBe(true);
    expect(isSoftwareCompositing('enabled')).toBe(false);
    expect(isSoftwareCompositing('enabled_on')).toBe(false);
    expect(isSoftwareCompositing(undefined)).toBe(false);
  });

  it('hands the offer to one window per launch, and only while drawing without the chip', async () => {
    status = { gpu_compositing: 'enabled' };
    const m = await import('../src/main/drawing-status');
    expect(m.claimDrawingOffer()).toBe(false);
    status = { gpu_compositing: 'disabled_software' };
    expect(m.claimDrawingOffer()).toBe(true);
    expect(m.claimDrawingOffer()).toBe(false);
  });
});
