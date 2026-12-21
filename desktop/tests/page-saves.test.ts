// A page's newest data must reach the disk or stay held: refused and failed saves are retried,
// and one that can never be saved is kept and reported.
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { discardPageSave, flushPageSave, queuePageSave, unsavedPageData, usePageSaveProblems } from '../src/renderer/components/pages/page-saves';

const setData = vi.fn();
const queue = (data: unknown) => queuePageSave('p', 'Page', data, JSON.stringify(data));

beforeEach(() => {
  vi.useFakeTimers();
  setData.mockReset().mockResolvedValue({ ok: true });
  (window as any).claude = { pages: { setData } };
});
afterEach(() => { discardPageSave('p'); vi.useRealTimers(); });

describe('page saves', () => {
  it('retries a busy or lost save until the newest data is written', async () => {
    setData.mockResolvedValueOnce({ ok: false, message: 'busy' }).mockRejectedValueOnce(new Error('offline'));
    queue(1);
    queue(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(setData.mock.calls.map((c) => c[1])).toEqual([2, 2, 2]);
    expect(unsavedPageData('p')).toBeNull();
  });

  it('sends at once when the page closes, and again when the window goes away mid-write', async () => {
    setData.mockReturnValue(new Promise(() => {}));
    queue(1);
    flushPageSave('p');
    queue(2);
    window.dispatchEvent(new Event('pagehide'));
    expect(setData.mock.calls.map((c) => c[1])).toEqual([1, 2]);
  });

  it('keeps and reports data that can never be saved, without retrying', async () => {
    setData.mockResolvedValue({ ok: false, message: 'gone', final: true });
    const { result } = renderHook(() => usePageSaveProblems());
    await act(async () => { queue(1); await vi.advanceTimersByTimeAsync(120_000); });
    expect(setData).toHaveBeenCalledTimes(1);
    expect(unsavedPageData('p')).toEqual({ data: 1 });
    expect(result.current).toMatchObject([{ pageId: 'p', final: true }]);
  });

  it('does not send data over the cap', async () => {
    queue('x'.repeat(16_000_001));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(setData).not.toHaveBeenCalled();
    expect(unsavedPageData('p')).not.toBeNull();
  });
});
