// @vitest-environment jsdom
// The idle pill's times reach the rows without redrawing rows whose time did not move.
import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useDirectoryTimes, useMessageTimes, useOlderComputerReady } from './useSessionSummaries';
import { playSoundOncePerBurst } from '../utils/sound-burst';
import type { SessionSummary } from '../../shared/session-summary-types';

vi.mock('../utils/sound-burst', () => ({ playSoundOncePerBurst: vi.fn() }));

const at = (lastMessageAt: number): SessionSummary => ({ working: false, awaitingCount: 0, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, lastMessageAt });

describe('useMessageTimes', () => {
  it('copies only the row whose minute moved, and keeps the list itself when none did', () => {
    const rows: Array<{ id: string; lastMessageAt?: number }> = [{ id: 'a' }, { id: 'b' }];
    const { result, rerender } = renderHook(({ s }) => useMessageTimes(rows, s), { initialProps: { s: null as Record<string, SessionSummary> | null } });
    expect(result.current).toBe(rows);
    rerender({ s: { a: at(60_000), b: at(60_000) } });
    const first = result.current;
    expect(first.map((r) => r.lastMessageAt)).toEqual([60_000, 60_000]);
    rerender({ s: { a: at(61_000), b: at(62_000) } });
    expect(result.current).toBe(first);
    rerender({ s: { a: at(180_000), b: at(62_000) } });
    expect(result.current[0].lastMessageAt).toBe(180_000);
    expect(result.current[1]).toBe(first[1]);
  });
});

describe('useDirectoryTimes', () => {
  it('hands back the same rows while no minute moved', () => {
    const dir = { windows: [{ sessions: [{ id: 'a' }] }] };
    const { result, rerender } = renderHook(({ s }) => useDirectoryTimes(dir, s), { initialProps: { s: { a: at(60_000) } as Record<string, SessionSummary> } });
    const first = result.current;
    expect((first.windows[0].sessions[0] as any).lastMessageAt).toBe(60_000);
    rerender({ s: { a: at(61_000), other: at(5) } });
    expect(result.current).toBe(first);
    rerender({ s: { a: at(180_000) } });
    expect((result.current.windows[0].sessions[0] as any).lastMessageAt).toBe(180_000);
  });
});

describe('a phone connected to a computer older than it', () => {
  const s = (working: boolean, ready?: boolean) => ({ a: { ...at(1), working, ...(ready === undefined ? {} : { ready }) } });
  const run = (first: Record<string, SessionSummary>) => renderHook(({ v, active }) => useOlderComputerReady(v, active), { initialProps: { v: first, active: 'other' as string } });

  it('still shows a finished reply and chimes, until the chat is opened', () => {
    vi.mocked(playSoundOncePerBurst).mockClear();
    const { result, rerender } = run(s(true));
    rerender({ v: s(false), active: 'other' });
    expect(result.current!.a.ready).toBe(true);
    expect(playSoundOncePerBurst).toHaveBeenCalledTimes(1);
    rerender({ v: s(false), active: 'a' });
    expect(result.current!.a.ready).toBeUndefined();
  });

  it('adds nothing when the computer says it itself', () => {
    vi.mocked(playSoundOncePerBurst).mockClear();
    const { result, rerender } = run(s(true, false));
    const done = s(false, false);
    rerender({ v: done, active: 'other' });
    expect(result.current).toBe(done);
    expect(playSoundOncePerBurst).not.toHaveBeenCalled();
  });
});
