// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';
import { useBrowserBackDismiss } from './use-browser-back';

// jsdom's history.back() is asynchronous and fires popstate; these tests drive popstate by hand so each step is exact.
function back() { window.dispatchEvent(new PopStateEvent('popstate')); }

describe('useBrowserBackDismiss (a phone browser\'s Back closes the top screen)', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('holds one history entry while something is open, and Back closes the top instead of leaving', () => {
    const push = vi.spyOn(history, 'pushState');
    const dismiss = vi.fn();
    const { rerender } = renderHook(({ depth }) => useBrowserBackDismiss(true, depth, dismiss), { initialProps: { depth: 0 } });
    expect(push).not.toHaveBeenCalled();
    rerender({ depth: 1 });
    expect(push).toHaveBeenCalledTimes(1);
    back();
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('holds a fresh entry when a Back leaves something still open under it', () => {
    const push = vi.spyOn(history, 'pushState');
    const dismiss = vi.fn();
    const { rerender } = renderHook(({ depth }) => useBrowserBackDismiss(true, depth, dismiss), { initialProps: { depth: 2 } });
    back();
    rerender({ depth: 1 });
    expect(push).toHaveBeenCalledTimes(2);
    back();
    expect(dismiss).toHaveBeenCalledTimes(2);
  });

  it('holds a fresh entry even when a Back closed nothing (so the next Back does not leave the app)', () => {
    vi.useFakeTimers();
    try {
      const push = vi.spyOn(history, 'pushState');
      const dismiss = vi.fn();
      renderHook(({ depth }) => useBrowserBackDismiss(true, depth, dismiss), { initialProps: { depth: 1 } });
      back(); // the top layer refuses: the depth stays 1
      vi.runAllTimers();
      expect(push).toHaveBeenCalledTimes(2);
      back();
      expect(dismiss).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('takes its entry back quietly when the ✕ closes the screen, closing nothing more', () => {
    const goBack = vi.spyOn(history, 'back').mockImplementation(() => back());
    const dismiss = vi.fn();
    const { rerender } = renderHook(({ depth }) => useBrowserBackDismiss(true, depth, dismiss), { initialProps: { depth: 1 } });
    rerender({ depth: 0 });
    expect(goBack).toHaveBeenCalledTimes(1);
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('does nothing outside a phone-layout browser (the phone app and computers keep their own Back)', () => {
    const push = vi.spyOn(history, 'pushState');
    const dismiss = vi.fn();
    renderHook(() => useBrowserBackDismiss(false, 1, dismiss));
    back();
    expect(push).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });
});
