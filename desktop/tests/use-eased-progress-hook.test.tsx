// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useEasedProgress } from '../src/renderer/hooks/use-eased-progress';

// The hook as the screen uses it, driven by hand-made frames so the result does not depend on a browser's timing.
describe('useEasedProgress', () => {
  let t = 0; let cbs: Array<(n: number) => void> = [];
  const frames = (ms: number) => { for (let i = 0; i < ms / 16; i++) { t += 16; const run = cbs; cbs = []; act(() => run.forEach((f) => f(t))); } };
  beforeEach(() => {
    t = 1000; cbs = [];
    vi.spyOn(performance, 'now').mockImplementation(() => t);
    vi.stubGlobal('requestAnimationFrame', (f: (n: number) => void) => { cbs.push(f); return cbs.length; });
    vi.stubGlobal('cancelAnimationFrame', () => { cbs = []; });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('starts at the report, then creeps toward the ceiling without passing it', () => {
    const { result } = renderHook(() => useEasedProgress(12.9, 14.4));
    expect(result.current).toBeCloseTo(12.9, 5);
    frames(3000);
    expect(result.current).toBeGreaterThan(13.2);
    frames(60_000);
    expect(result.current).toBeLessThan(14.4);
    expect(result.current).toBeGreaterThan(14.0);
  });

  it('glides up to a bigger report', () => {
    const { result, rerender } = renderHook(({ r, c }) => useEasedProgress(r, c), { initialProps: { r: 10, c: 11.5 } });
    frames(500);
    rerender({ r: 20, c: 21.5 });
    frames(16);
    expect(result.current).toBeLessThan(11);          // not a jump
    frames(2500);
    expect(result.current).toBeGreaterThan(19.5);
  });

  it('with easing switched off it shows the report exactly', () => {
    const { result } = renderHook(() => useEasedProgress(30, 31, false));
    frames(1000);
    expect(result.current).toBe(30);
  });
});
