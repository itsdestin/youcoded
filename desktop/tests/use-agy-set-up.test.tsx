// @vitest-environment jsdom
// useAgySetUp: is Antigravity set up here? Read by Settings > General (its models in the default-model picker) and Settings > Permissions
// (its two sentences). WHY these tests (task 20 re-review, New 1): the hook asked once and nothing asks Antigravity at launch, so right after
// a launch it said "no" to someone who uses Antigravity until Settings was reopened after another screen had checked.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook, waitFor, cleanup } from '@testing-library/react';
import { useAgySetUp } from '../src/renderer/hooks/useAgySetUp';
import { AGY_ACCOUNT_EVENT } from '../src/renderer/components/SignInNotices';

type Answer = { state: string; signedInLastTime?: true };

/** A status stub whose fresh check (refresh) answers only when the test says so. */
function stubStatus(now: Answer) {
  let answerRefresh!: (a: Answer) => void;
  const refreshed = new Promise<Answer>((resolve) => { answerRefresh = resolve; });
  let current = now;
  const status = vi.fn((opts?: { refresh?: boolean }) => (opts?.refresh ? refreshed.then((a) => { current = a; return a; }) : Promise.resolve(current)));
  (window as any).claude = { antigravity: { status } };
  return { status, answerRefresh, set: (a: Answer) => { current = a; } };
}

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('useAgySetUp', () => {
  it('right after a launch, uses what was true last time at once, without waiting for Antigravity', async () => {
    const s = stubStatus({ state: 'unknown', signedInLastTime: true });
    const { result } = renderHook(() => useAgySetUp());
    await waitFor(() => expect(result.current).toBe(true));
    // The fresh check is still out: the answer above came from the saved state alone.
    expect(s.status).toHaveBeenCalledWith({ refresh: true });
  });

  it('asks Antigravity again when Settings opens, and changes what it says when that answer differs', async () => {
    const s = stubStatus({ state: 'unknown', signedInLastTime: true });
    const { result } = renderHook(() => useAgySetUp());
    await waitFor(() => expect(result.current).toBe(true));
    await act(async () => { s.answerRefresh({ state: 'signed-out' }); });
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('follows a sign-in made while Settings is open', async () => {
    const s = stubStatus({ state: 'signed-out' });
    const { result } = renderHook(() => useAgySetUp());
    await act(async () => { s.answerRefresh({ state: 'signed-out' }); });
    expect(result.current).toBe(false);
    s.set({ state: 'signed-in' });
    act(() => { window.dispatchEvent(new Event(AGY_ACCOUNT_EVENT)); });
    await waitFor(() => expect(result.current).toBe(true));
  });

  it('nothing known now or last time is "not set up"', async () => {
    const s = stubStatus({ state: 'unknown' });
    const { result } = renderHook(() => useAgySetUp());
    await act(async () => { s.answerRefresh({ state: 'unknown' }); });
    expect(s.status).toHaveBeenCalledTimes(2);
    expect(result.current).toBe(false);
  });
});
