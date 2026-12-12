// Pins the capture-exclusion contract: only macOS/Windows can hide the buddy windows from screen capture; everything else must report false so callers use the opacity-dim fallback.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const logMock = vi.fn();
vi.mock('electron', () => ({ BrowserWindow: class {} }));
vi.mock('../src/main/logger', () => ({ log: (...a: unknown[]) => logMock(...a) }));

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function setPlatform(p: string) {
  Object.defineProperty(process, 'platform', { value: p, configurable: true });
}

// Fresh module each time: probe results are cached in module-level state.
async function load() {
  vi.resetModules();
  return await import('../src/main/window-exclude-capture');
}

function fakeWin(over: Record<string, unknown> = {}) {
  return {
    isDestroyed: vi.fn(() => false),
    setContentProtection: vi.fn(),
    getNativeWindowHandle: vi.fn(() => Buffer.alloc(8)),
    ...over,
  } as any;
}

describe('window-exclude-capture', () => {
  beforeEach(() => logMock.mockClear());
  afterEach(() => Object.defineProperty(process, 'platform', realPlatform));

  it('reports availability per platform', async () => {
    setPlatform('darwin');
    expect((await load()).nativeCaptureExclusionAvailable()).toBe(true);
    setPlatform('linux');
    expect((await load()).nativeCaptureExclusionAvailable()).toBe(false);
  });

  it('linux: excludeFromCapture is a no-op returning false', async () => {
    setPlatform('linux');
    const win = fakeWin();
    expect((await load()).excludeFromCapture(win)).toBe(false);
    expect(win.setContentProtection).not.toHaveBeenCalled();
  });

  it('destroyed window returns false without touching it', async () => {
    setPlatform('darwin');
    const win = fakeWin({ isDestroyed: vi.fn(() => true) });
    expect((await load()).excludeFromCapture(win)).toBe(false);
    expect(win.setContentProtection).not.toHaveBeenCalled();
  });

  it('darwin: enables content protection and returns true', async () => {
    setPlatform('darwin');
    const win = fakeWin();
    expect((await load()).excludeFromCapture(win)).toBe(true);
    expect(win.setContentProtection).toHaveBeenCalledWith(true);
  });

  it('darwin: a throwing setContentProtection is swallowed, logged, returns false', async () => {
    setPlatform('darwin');
    const win = fakeWin({ setContentProtection: vi.fn(() => { throw new Error('boom'); }) });
    expect((await load()).excludeFromCapture(win)).toBe(false);
    expect(logMock).toHaveBeenCalledWith('WARN', 'Capture', expect.any(String), expect.anything());
  });

  it('win32 on an old build (<19041) is unavailable and never touches the window', async () => {
    setPlatform('win32');
    vi.doMock('os', async (orig) => {
      const real: any = await orig();
      return { ...real, default: { ...real, release: () => '10.0.18363' }, release: () => '10.0.18363' };
    });
    const mod = await load();
    const win = fakeWin();
    expect(mod.nativeCaptureExclusionAvailable()).toBe(false);
    expect(mod.excludeFromCapture(win)).toBe(false);
    expect(win.getNativeWindowHandle).not.toHaveBeenCalled();
    vi.doUnmock('os');
  });
});
