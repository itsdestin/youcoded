// @vitest-environment jsdom
// The idle pill's times reach the rows without redrawing rows whose time did not move.
import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useMessageTimes } from './useSessionSummaries';
import type { SessionSummary } from '../../shared/session-summary-types';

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
