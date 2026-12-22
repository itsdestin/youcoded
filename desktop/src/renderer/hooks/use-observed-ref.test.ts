// @vitest-environment jsdom
// An IntersectionObserver holds its elements strongly, and ChatView observes every timeline entry: an
// entry removed without `unobserve` leaks. Nothing removes entries today, so only this would catch it.
import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useObservedRef } from './use-observed-ref';

function fakeObserver() {
  return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() } as unknown as IntersectionObserver;
}

describe('useObservedRef', () => {
  it('observes the element it is attached to', () => {
    const io = fakeObserver();
    const { result } = renderHook(() => useObservedRef({ current: io }));
    const el = document.createElement('div');
    result.current(el);
    expect(io.observe).toHaveBeenCalledWith(el);
  });

  it('returns a cleanup that unobserves that same element', () => {
    // The whole fix. Without the returned cleanup the element is never released
    // and removing it from the DOM reclaims nothing.
    const io = fakeObserver();
    const { result } = renderHook(() => useObservedRef({ current: io }));
    const el = document.createElement('div');
    const cleanup = result.current(el);
    expect(typeof cleanup).toBe('function');
    (cleanup as () => void)();
    expect(io.unobserve).toHaveBeenCalledWith(el);
    expect(io.unobserve).toHaveBeenCalledTimes(1);
  });

  it('releases every element, not just the last one', () => {
    // A conversation read to its beginning holds thousands of entries; a
    // cleanup that closed over shared mutable state instead of its own element
    // would release one and leak the rest.
    const io = fakeObserver();
    const { result } = renderHook(() => useObservedRef({ current: io }));
    const els = [document.createElement('div'), document.createElement('div'), document.createElement('div')];
    const cleanups = els.map((el) => result.current(el) as () => void);
    cleanups.forEach((c) => c());
    expect((io.unobserve as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).toEqual(els);
  });

  it('still returns a cleanup when there is no observer yet', () => {
    // React 19 picks the detach convention per call: returning `undefined` on the first render (the observer
    // does not exist yet) would get this ref called with null later, reaching observe(null).
    const ref: React.RefObject<IntersectionObserver | null> = { current: null };
    const { result } = renderHook(() => useObservedRef(ref));
    const cleanup = result.current(document.createElement('div'));
    expect(typeof cleanup).toBe('function');
    expect(() => cleanup()).not.toThrow();
  });

  it('never passes a null element to observe()', () => {
    // The other half of the same regression: a ref left on the null-call
    // convention by an earlier render re-enters here with null.
    const io = fakeObserver();
    const { result } = renderHook(() => useObservedRef({ current: io }));
    expect(() => result.current(null)).not.toThrow();
    expect(io.observe).not.toHaveBeenCalled();
  });

  it('keeps a stable identity across renders', () => {
    // An unstable ref callback re-attaches on every render: thousands of observe/unobserve pairs per frame.
    const ref: React.RefObject<IntersectionObserver | null> = { current: fakeObserver() };
    const { result, rerender } = renderHook(() => useObservedRef(ref));
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});
