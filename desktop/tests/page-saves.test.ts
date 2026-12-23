// A page's newest data must reach the disk or stay held: refused and failed saves are retried,
// and one that can never be saved is kept and reported.
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { discardPageSave, flushPageSave, queuePageSave, unsavedPageData, usePageSaveProblems, usePageSaveSuperseded } from '../src/renderer/components/pages/page-saves';
import { discardUnsaved, unsavedEditsNow } from '../src/renderer/state/unsaved-editors';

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

  // Closing the app quit at once and lost this data: it was in no list the quit looks at.
  it('lists data that cannot be saved with the unsaved changes a quit asks about, until it is discarded', async () => {
    const names = vi.fn();
    (window as any).claude.office = { setOtherUnsaved: names };
    setData.mockResolvedValue({ ok: false, message: 'gone', final: true });
    queue(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(names).toHaveBeenLastCalledWith(['Page']);
    expect(unsavedEditsNow()[0].copyData).toBeTypeOf('function');
    await discardUnsaved(unsavedEditsNow());
    expect(unsavedPageData('p')).toBeNull();
    expect(names).toHaveBeenLastCalledWith([]);
  });

  it('takes it off that list once a retry gets it written', async () => {
    for (let i = 0; i < 4; i++) setData.mockResolvedValueOnce({ ok: false, message: 'busy' });
    queue(1);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(unsavedEditsNow()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(unsavedEditsNow()).toHaveLength(0);
  });

  it('does not send data over the cap', async () => {
    queue('x'.repeat(5_000_001));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(setData).not.toHaveBeenCalled();
    expect(unsavedPageData('p')).not.toBeNull();
  });

  it('never sends oversized data after an earlier small save succeeds', async () => {
    let answer!: (r: unknown) => void;
    setData.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    queue(1);
    await vi.advanceTimersByTimeAsync(600);
    queue('x'.repeat(5_000_001));
    await act(async () => { answer({ ok: true }); await vi.advanceTimersByTimeAsync(5_000); });
    expect(setData).toHaveBeenCalledTimes(1);
    expect(unsavedPageData('p')).not.toBeNull();
  });

  it('keeps one write in flight until the window is closing', async () => {
    setData.mockReturnValue(new Promise(() => {}));
    queue(1);
    flushPageSave('p');
    queue(2);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(setData).toHaveBeenCalledTimes(1);
  });

  it('sends how old the edit is, and drops it when something newer is on disk', async () => {
    setData.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: false, message: 'newer', superseded: true });
    const { result } = renderHook(() => usePageSaveSuperseded());
    queue(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(setData.mock.calls[1][2].ageMs).toBeGreaterThanOrEqual(1_000);
    expect(unsavedPageData('p')).toBeNull();
    expect(result.current).toBe(1);
  });

  it('gives up on a missing page only after several looks', async () => {
    setData.mockResolvedValue({ ok: false, message: 'gone', gone: true });
    const { result } = renderHook(() => usePageSaveProblems());
    await act(async () => { queue(1); await vi.advanceTimersByTimeAsync(600); });
    expect(result.current).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    expect(result.current).toMatchObject([{ final: true }]);
    expect(setData.mock.calls.length).toBeLessThan(6);
  });
});
