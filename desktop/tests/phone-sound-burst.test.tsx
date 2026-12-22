// @vitest-environment jsdom
// A phone that reconnects to a computer with several conversations already waiting sounds ONCE, not once per conversation;
// a conversation that newly needs the person afterwards still sounds (one-core sync-fix5). Fake timers drive the quiet window.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

vi.mock('../src/renderer/utils/sounds', () => ({ playSound: vi.fn() }));
import { playSound } from '../src/renderer/utils/sounds';
import { useAttentionSound } from '../src/renderer/hooks/useAttentionSound';
import { useSessionSummaries } from '../src/renderer/hooks/useSessionSummaries';
import { SOUND_BURST_WINDOW_MS } from '../src/renderer/utils/sound-burst';

const ids = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `s${i}` }));
const colours = (entries: Record<string, string>) => new Map(Object.entries(entries));
const asks = () => (playSound as any).mock.calls.filter((c: any[]) => c[0] === 'attention').length;

describe('the phone attention sound', () => {
  beforeEach(() => { vi.useFakeTimers(); (playSound as any).mockClear(); });
  afterEach(() => { vi.runOnlyPendingTimers(); vi.useRealTimers(); });

  function mount() {
    const sessions = ids(6);
    const view = renderHook(({ statuses }) => useAttentionSound(sessions, statuses, true, {}), { initialProps: { statuses: colours({}) } });
    return { set: (e: Record<string, string>) => view.rerender({ statuses: colours(e) }) };
  }

  it('reconnecting with 5 conversations already waiting sounds exactly once', () => {
    const { set } = mount();
    set({ s0: 'red', s1: 'red', s2: 'red', s3: 'red', s4: 'red', s5: 'green' });
    expect(asks()).toBe(1);
  });

  it('a conversation that newly starts waiting after that settles sounds once', () => {
    const { set } = mount();
    set({ s0: 'red', s1: 'red', s2: 'red', s3: 'red', s4: 'red', s5: 'green' });
    act(() => { vi.advanceTimersByTime(SOUND_BURST_WINDOW_MS + 1); });
    set({ s0: 'red', s1: 'red', s2: 'red', s3: 'red', s4: 'red', s5: 'red' });
    expect(asks()).toBe(2);
  });

  it('3 conversations asking inside the window sound once', () => {
    const { set } = mount();
    set({ s0: 'green', s1: 'green', s2: 'green' });
    set({ s0: 'red', s1: 'green', s2: 'green' });
    act(() => { vi.advanceTimersByTime(300); });
    set({ s0: 'red', s1: 'red', s2: 'green' });
    act(() => { vi.advanceTimersByTime(300); });
    set({ s0: 'red', s1: 'red', s2: 'red' });
    expect(asks()).toBe(1);
  });

  it('2 asks far apart sound twice', () => {
    const { set } = mount();
    set({ s0: 'green', s1: 'green' });
    set({ s0: 'red', s1: 'green' });
    act(() => { vi.advanceTimersByTime(10_000); });
    set({ s0: 'red', s1: 'red' });
    expect(asks()).toBe(2);
  });

  it('sounds once for every card, a second one in a red conversation too, and never for one answered already', () => {
    const say = (awaitingCount: number, alerts: number) => ({ s0: { working: true, awaitingCount, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, alerts } });
    const sessions = ids(1);
    const view = renderHook(({ summaries }) => useAttentionSound(sessions, colours({ s0: 'red' }), false, summaries), { initialProps: { summaries: say(1, 1) } });
    expect(asks()).toBe(1);
    view.rerender({ summaries: say(1, 1) });
    expect(asks()).toBe(1);
    view.rerender({ summaries: say(2, 2) });
    expect(asks()).toBe(2);
    view.rerender({ summaries: say(0, 3) });
    expect(asks()).toBe(2);
  });

  it('an older computer that counts no cards: the colour turning red sounds', () => {
    const sessions = ids(1);
    const view = renderHook(({ statuses }) => useAttentionSound(sessions, statuses, false, {}), { initialProps: { statuses: colours({}) } });
    view.rerender({ statuses: colours({ s0: 'red' }) });
    expect(asks()).toBe(1);
  });

  it('a computer that sends no summaries: the colour is all there is, and the first count for that same card is no second alert', () => {
    const sessions = ids(1);
    const card = { s0: { working: true, awaitingCount: 1, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, alerts: 1 } };
    const view = renderHook(({ color, summaries }) => useAttentionSound(sessions, colours({ s0: color }), false, summaries), { initialProps: { color: 'green', summaries: null as typeof card | null } });
    view.rerender({ color: 'red', summaries: null });
    expect(asks()).toBe(1);
    view.rerender({ color: 'red', summaries: card });
    expect(asks()).toBe(1);
  });

  it('a reply parked on Retry or Stop sounds too', () => {
    const parked = (attention: string, alerts: number) => ({ s0: { working: true, awaitingCount: 0, attention, hasHistory: true, queuedCount: 0, started: true, alerts } });
    const sessions = ids(1); const statuses = colours({});
    const view = renderHook(({ summaries }) => useAttentionSound(sessions, statuses, false, summaries), { initialProps: { summaries: parked('ok', 0) } });
    view.rerender({ summaries: parked('stalled', 1) });
    expect(asks()).toBe(1);
  });
});
