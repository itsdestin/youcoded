// The backend notices by itself that the app was paused (iPhone, 2026-12-04): see src/main/headless/pause-watch.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchForPause } from '../src/main/headless/pause-watch';

describe('watchForPause', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('says nothing while the backend keeps running', () => {
    const resumed = vi.fn();
    const stop = watchForPause(resumed);
    vi.advanceTimersByTime(10 * 60_000);
    expect(resumed).not.toHaveBeenCalled();
    stop();
  });

  it('reports a pause once, with roughly how long it lasted, and then goes quiet again', () => {
    let clock = 0;
    const resumed = vi.fn();
    const stop = watchForPause(resumed, { now: () => clock });
    clock += 5_000; vi.advanceTimersByTime(5_000);
    // Five hours pass in which no timer ran (the app was suspended); the next tick is that late.
    clock += 5 * 3_600_000 + 5_000; vi.advanceTimersByTime(5_000);
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(resumed.mock.calls[0][0]).toBe(5 * 3_600_000);
    clock += 5_000; vi.advanceTimersByTime(5_000);
    expect(resumed).toHaveBeenCalledTimes(1);
    stop();
  });

  it('does not mistake a busy moment for a pause', () => {
    let clock = 0;
    const resumed = vi.fn();
    const stop = watchForPause(resumed, { now: () => clock });
    clock += 5_000 + 20_000; vi.advanceTimersByTime(5_000);
    expect(resumed).not.toHaveBeenCalled();
    stop();
  });
});
