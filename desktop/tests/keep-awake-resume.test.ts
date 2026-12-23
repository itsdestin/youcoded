// "Keep awake for N hours" ends N hours after it was chosen, however often the app restarts in between.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const blocker = vi.hoisted(() => ({ start: vi.fn(() => 1), stop: vi.fn() }));
vi.mock('electron', () => ({ powerSaveBlocker: blocker }));
import { createKeepAwake, resumeKeepAwake } from '../src/main/keep-awake';

const HOUR = 3600_000;
const config = (over: Record<string, unknown> = {}) => ({ keepAwakeHours: 0, keepAwakeUntil: 0, save: vi.fn(), ...over });
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000_000_000); vi.clearAllMocks(); });
afterEach(() => { vi.useRealTimers(); });

describe('keep awake across restarts', () => {
  it('choosing a duration records when it ends', () => {
    const c = config();
    createKeepAwake(c as never)(8);
    expect(c.keepAwakeUntil).toBe(Date.now() + 8 * HOUR);
  });

  it('a restart keeps only the time that is left', () => {
    const c = config({ keepAwakeHours: 8, keepAwakeUntil: Date.now() + HOUR });
    resumeKeepAwake(c as never, createKeepAwake(c as never));
    expect(blocker.start).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(HOUR);
    expect(blocker.stop).toHaveBeenCalledTimes(1);
    expect(c.keepAwakeHours).toBe(0);
  });

  it('a duration that ran out while the app was closed reads Off', () => {
    const c = config({ keepAwakeHours: 8, keepAwakeUntil: Date.now() - 1 });
    resumeKeepAwake(c as never, createKeepAwake(c as never));
    expect(blocker.start).not.toHaveBeenCalled();
    expect(c.keepAwakeHours).toBe(0);
    expect(c.save).toHaveBeenCalled();
  });

  it('a setting saved before end times were stored starts its duration once, and records it', () => {
    const c = config({ keepAwakeHours: 4 });
    resumeKeepAwake(c as never, createKeepAwake(c as never));
    expect(c.keepAwakeUntil).toBe(Date.now() + 4 * HOUR);
    expect(c.save).toHaveBeenCalled();
  });

  it('ends within a minute of waking when the end time passed during sleep', () => {
    const c = config();
    createKeepAwake(c as never)(4);
    vi.setSystemTime(Date.now() + 10 * HOUR); // asleep: the clock moved, timers did not
    vi.advanceTimersByTime(60_000);
    expect(blocker.stop).toHaveBeenCalledTimes(1);
    expect(c.keepAwakeHours).toBe(0);
    expect(c.save).toHaveBeenCalled();
  });

  it('a failed save when the time is up does not crash the app', () => {
    const c = config({ save: vi.fn(() => { throw new Error('ENOSPC'); }) });
    createKeepAwake(c as never)(1);
    expect(() => vi.advanceTimersByTime(HOUR)).not.toThrow();
  });
});
