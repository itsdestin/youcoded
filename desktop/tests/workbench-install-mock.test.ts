import { describe, it, expect, beforeEach } from 'vitest';
import { installMock } from '../src/renderer/dev/workbench/install-mock';

describe('installMock', () => {
  beforeEach(() => { delete (globalThis as any).window; (globalThis as any).window = {}; });

  // platform.ts sets <html data-platform> at module load from `window.claude`, which the
  // workbench installs later, so the mock must declare it or platform-gated CSS is dead.
  it('declares the electron platform so platform-gated CSS applies', () => {
    const el: any = { dataset: {} };
    (globalThis as any).document = { documentElement: el };

    installMock();

    expect((window as any).__PLATFORM__).toBe('electron');
    expect(el.dataset.platform).toBe('electron');
    delete (globalThis as any).document;
  });

  it('does not overwrite a platform something else already decided', () => {
    const el: any = { dataset: { platform: 'android' } };
    (globalThis as any).document = { documentElement: el };
    (window as any).__PLATFORM__ = 'android';

    installMock();

    expect((window as any).__PLATFORM__).toBe('android');
    expect(el.dataset.platform).toBe('android');
    delete (globalThis as any).document;
  });

  it('installs a claude bridge when none exists', () => {
    installMock();
    expect((window as any).claude).toBeTruthy();
  });

  // The load-bearing safety property: it must never shadow a real preload
  // bridge or a live remote shim.
  it('refuses to install over an existing bridge', () => {
    const real = { session: {} };
    (window as any).claude = real;
    installMock();
    expect((window as any).claude).toBe(real);
  });
});
