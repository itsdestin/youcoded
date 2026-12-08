// @vitest-environment jsdom
// The status bar of a chat another device runs shows the numbers THAT device sent for it (watching deck W-13: full parity), and nothing of this device's own before they arrive.
import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useStatusBarData } from '../src/renderer/hooks/useStatusBarProps';
import { applyWatchState, getWatchState, resetWatchStates } from '../src/renderer/state/watch-state';

const feed = {
  usage: { five_hour: { utilization: 42, resets_at: 'x' } }, chatgptUsage: { five_hour: { utilization: 9, resets_at: 'x' } }, updateStatus: null, announcement: null,
  contextMap: { s1: 61 }, gitBranchMap: { s1: 'main' }, sessionStatsMap: { s1: { costUsd: 1.5 } }, syncWarnings: null,
};
const theirs = { contextPercent: 17, gitBranch: 'feature/x', sessionStats: { costUsd: 9.25 }, usage: { five_hour: { utilization: 70, resets_at: 'y' } }, chatgptUsage: { five_hour: { utilization: 3, resets_at: 'y' } } };

describe('the numbers of a watched chat', () => {
  it('are the running device\'s own once they have arrived, on either plan, and never this device\'s', () => {
    const a = renderHook(() => useStatusBarData(feed as never, 's1', false, true, theirs)).result.current;
    expect(a).toMatchObject({ usage: theirs.usage, contextPercent: 17, gitBranch: 'feature/x', sessionStats: { costUsd: 9.25 } });
    const b = renderHook(() => useStatusBarData(feed as never, 's1', true, true, theirs)).result.current;
    expect(b.usage).toEqual(theirs.chatgptUsage);
  });
  it('are none at all before the first set has arrived (this device\'s own never fill the gap)', () => {
    const r = renderHook(() => useStatusBarData(feed as never, 's1', false, true, null)).result.current;
    expect(r).toMatchObject({ usage: null, contextPercent: null, gitBranch: null, sessionStats: null });
  });
  it('a chat this device runs is unchanged', () => {
    const r = renderHook(() => useStatusBarData(feed as never, 's1', false)).result.current;
    expect(r).toMatchObject({ usage: feed.usage, contextPercent: 61, gitBranch: 'main' });
  });
  it('the window\'s store keeps the latest numbers with the chat\'s state, and drops them when the chat is not reachable', () => {
    resetWatchStates();
    applyWatchState({ sessionId: 's1', hostDevice: 'h', version: 'v', state: 'live', status: theirs });
    expect(getWatchState('s1')?.status?.contextPercent).toBe(17);
    applyWatchState({ sessionId: 's1', hostDevice: 'h', version: 'v', state: 'live', status: { ...theirs, contextPercent: 18 } });
    expect(getWatchState('s1')?.status?.contextPercent).toBe(18);       // numbers changing alone is an update
    applyWatchState({ sessionId: 's1', hostDevice: 'h', version: 'v', state: 'host-offline' });
    expect(getWatchState('s1')?.status).toBeUndefined();
  });
});
