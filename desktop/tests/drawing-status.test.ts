// main/drawing-status.ts — Chromium's compositing answer decides "drawing without the graphics chip", and the offer's
// claim is handed to one window per launch (card #351).
import { describe, it, expect, vi, beforeEach } from 'vitest';

let status: Record<string, string> = { gpu_compositing: 'enabled' };
vi.mock('electron', () => ({ app: { getGPUFeatureStatus: () => status, on: vi.fn(), getPath: () => '/tmp', getVersion: () => '0.0.0', quit: vi.fn() } }));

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

describe('the performance:drawing channel', () => {
  it('answers without claiming unless asked, and gives the claim once', async () => {
    status = { gpu_compositing: 'unavailable_software' };
    const { appChannels } = await import('../src/main/ipc/app');
    const ch = appChannels.find((c) => c.name === 'performance:drawing')!;
    expect(ch.desktopOnly).toBe(true);
    const call = (p: unknown) => (ch as any).handler(p, {});
    expect(await call({})).toEqual({ withoutGpu: true });
    expect(await call({ claim: true })).toEqual({ withoutGpu: true, claimed: true });
    expect(await call({ claim: true })).toEqual({ withoutGpu: true, claimed: false });
  });
});
