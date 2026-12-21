import { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionSummary } from '../../shared/session-summary-types';

/**
 * The computer's per-session summaries (`session:summary`), on every screen. Null until the first one arrives.
 *
 * WHY it exists: a phone watches only the conversation on its screen and a few it looked at lately, so for every other conversation the
 * summary is the ONLY thing it hears; its dots and attention sound read it (one-core R5-3). Every screen also takes "response ready",
 * "still running in the background" and the last message's time from it, so all screens agree (card #232). The ready chime is NOT
 * derived here: the computer says when to play it (`attention:chime`).
 *
 * Re-renders only when a summary actually changed: the computer pushes the whole map on any change anywhere and every 10 s, and a
 * phone sitting idle must not redraw its whole tree for an identical one (same reason as useAttentionSummary).
 */
export function useSessionSummaries(): Record<string, SessionSummary> | null {
  const [summaries, setSummaries] = useState<Record<string, SessionSummary> | null>(null);
  useEffect(() => {
    const subscribe = (window.claude?.on as { sessionSummary?: (cb: (p: unknown) => void) => () => void } | undefined)?.sessionSummary;
    if (typeof subscribe !== 'function') return;
    let last = '';
    const unsub = subscribe((payload) => {
      const next = (payload as { summaries?: Record<string, SessionSummary> } | null)?.summaries;
      // Shape guard: the workbench's mock answers channels it does not implement with `[]`, which has no summaries.
      if (!next || typeof next !== 'object' || Array.isArray(next)) return;
      const signature = JSON.stringify(next);
      if (signature === last) return;
      last = signature;
      setSummaries(next);
    });
    return () => { unsub?.(); };
  }, []);
  return summaries;
}

const minute = (ms: number | undefined) => (ms === undefined ? -1 : Math.floor(ms / 60_000));

/**
 * The same rows with each one's last message time filled in, for the "10m Idle" pill. A row is copied only when its time moved by a
 * minute, and the list itself is handed back unchanged when none did, so a push about another conversation redraws no row.
 */
export function withMessageTimes<T extends { id: string; lastMessageAt?: number }>(
  rows: T[], summaries: Record<string, SessionSummary> | null, memo: Map<string, { from: T; row: T }>,
): T[] {
  if (!summaries) return rows;
  let changed = false;
  const live = new Set<string>();
  const next = rows.map((from) => {
    live.add(from.id);
    const at = summaries[from.id]?.lastMessageAt;
    if (at === undefined || minute(at) === minute(from.lastMessageAt)) { memo.delete(from.id); return from; }
    const had = memo.get(from.id);
    changed = true;
    if (had && had.from === from && minute(had.row.lastMessageAt) === minute(at)) return had.row;
    const row = { ...from, lastMessageAt: at };
    memo.set(from.id, { from, row });
    return row;
  });
  for (const id of memo.keys()) if (!live.has(id)) memo.delete(id);
  return changed ? next : rows;
}

/** withMessageTimes with its memory, returning the SAME list while every row in it is the same. */
export function useMessageTimes<T extends { id: string; lastMessageAt?: number }>(rows: T[], summaries: Record<string, SessionSummary> | null): T[] {
  const memo = useRef(new Map<string, { from: T; row: T }>());
  const last = useRef<T[]>(rows);
  return useMemo(() => {
    const next = withMessageTimes(rows, summaries, memo.current);
    const prev = last.current;
    if (prev.length === next.length && prev.every((r, i) => r === next[i])) return prev;
    last.current = next;
    return next;
  }, [rows, summaries]);
}
