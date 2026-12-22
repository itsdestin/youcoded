// @vitest-environment jsdom
// Android Settings must not flash "Loading..." on each open: the version is read at startup
// and refreshed quietly.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePhoneAbout } from '../src/renderer/components/use-phone-about';

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

describe('the phone app’s version reading', () => {
  let getAbout: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers();
    getAbout = vi.fn().mockResolvedValue({ version: '1.3.0', build: '21' });
    (window as any).claude = {
      android: { getAbout },
    };
  });
  afterEach(() => { vi.useRealTimers(); delete (window as any).claude; });

  it('reads while closed, so the first open is already loaded', async () => {
    const { result, rerender } = renderHook(({ open }) => usePhoneAbout(open), { initialProps: { open: false } });
    await flush();
    expect(result.current.loading).toBe(false);
    expect(result.current.about).toEqual({ version: '1.3.0', build: '21' });
    rerender({ open: true });
    expect(result.current.loading).toBe(false);
    expect(getAbout).toHaveBeenCalledTimes(1);
  });

  it('refreshes on a later open without going back to loading', async () => {
    const { result, rerender } = renderHook(({ open }) => usePhoneAbout(open), { initialProps: { open: false } });
    await flush();
    rerender({ open: true }); rerender({ open: false }); rerender({ open: true });
    expect(result.current.loading).toBe(false);
    await act(async () => { vi.advanceTimersByTime(400); });
    await flush();
    expect(getAbout).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(false);
  });

  it('stops loading even when a reading fails', async () => {
    getAbout.mockRejectedValue(new Error('no answer'));
    const { result } = renderHook(() => usePhoneAbout(false));
    await flush();
    expect(result.current.loading).toBe(false);
  });
});
