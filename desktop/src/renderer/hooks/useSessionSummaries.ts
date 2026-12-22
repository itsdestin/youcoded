import { useEffect, useMemo, useRef, useState } from 'react';
import { playSoundOncePerBurst } from '../utils/sound-burst';
import { takeNewNotifies } from '../state/notify-seen';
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
      takeNewNotifies(next);
      setSummaries(next);
    });
    return () => { unsub?.(); };
  }, []);
  return summaries;
}

const minute = (ms: number | undefined) => (ms === undefined ? -1 : Math.floor(ms / 60_000));

/**
 * The same rows with each one's last message time ("10m Idle") and the assistant's own words for its light ("Draft ready") filled in, for
 * the pill. A row is copied only when its time moved by a minute or its words changed, and the list itself is handed back unchanged when none did, so a push about another conversation redraws no row.
 */
function withMessageTimes<T extends { id: string; lastMessageAt?: number; note?: string }>(
  rows: T[], summaries: Record<string, SessionSummary> | null, memo: Map<string, { from: T; row: T }>,
): T[] {
  if (!summaries) return rows;
  let changed = false;
  const live = new Set<string>();
  const next = rows.map((from) => {
    live.add(from.id);
    const at = summaries[from.id]?.lastMessageAt ?? from.lastMessageAt;
    const note = summaries[from.id]?.note;
    if (minute(at) === minute(from.lastMessageAt) && note === from.note) { memo.delete(from.id); return from; }
    const had = memo.get(from.id);
    changed = true;
    if (had && had.from === from && minute(had.row.lastMessageAt) === minute(at) && had.row.note === note) return had.row;
    const row = { ...from, lastMessageAt: at, note };
    memo.set(from.id, { from, row });
    return row;
  });
  for (const id of memo.keys()) if (!live.has(id)) memo.delete(id);
  return changed ? next : rows;
}

/** withMessageTimes with its memory, returning the SAME list while every row in it is the same. */
export function useMessageTimes<T extends { id: string; lastMessageAt?: number; note?: string }>(rows: T[], summaries: Record<string, SessionSummary> | null): T[] {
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

interface DirectoryLike { windows?: Array<{ sessions?: Array<{ id: string; lastMessageAt?: number; note?: string }> | null }> | null }

/** The chats open in OTHER windows with their message times, handed back unchanged while nothing in them moved. */
export function useDirectoryTimes<D extends DirectoryLike | null | undefined>(directory: D, summaries: Record<string, SessionSummary> | null): D {
  const memos = useRef<Array<Map<string, any>>>([]);
  const last = useRef<{ from: D; out: D }>({ from: directory, out: directory });
  return useMemo(() => {
    if (!summaries || !directory?.windows) return directory;
    const windows = directory.windows.map((w, i) => (w?.sessions ? { ...w, sessions: withMessageTimes(w.sessions, summaries, (memos.current[i] ??= new Map())) } : w));
    const had = last.current;
    const same = had.from === directory && windows.every((w, i) => {
      const before = had.out?.windows?.[i]?.sessions ?? [];
      return (w?.sessions ?? []).length === before.length && (w?.sessions ?? []).every((r, j) => r === before[j]);
    });
    if (same) return had.out;
    const out = { ...directory, windows } as D;
    last.current = { from: directory, out };
    return out;
  }, [directory, summaries]);
}

/**
 * A phone app newer than the computer it is connected to: that computer never says which replies are unseen, nor when to chime. The phone
 * then works both out as it did before card #232, for itself: finished while not on its screen, until opened. With a current computer this
 * hands its input straight back.
 */
export function useOlderComputerReady(summaries: Record<string, SessionSummary> | null, activeId: string | null): Record<string, SessionSummary> | null {
  const [finished, setFinished] = useState<ReadonlySet<string>>(() => new Set());
  const working = useRef(new Map<string, boolean>());
  const old = !!summaries && Object.values(summaries).some((s) => s.ready === undefined);
  useEffect(() => {
    if (!old || !summaries) return;
    let ended = false;
    const next = new Set(finished);
    for (const [id, s] of Object.entries(summaries)) {
      if (s.working) next.delete(id);
      else if (working.current.get(id)) { ended = true; next.add(id); }
      working.current.set(id, s.working);
    }
    if (activeId) next.delete(activeId);
    if (next.size !== finished.size || [...next].some((id) => !finished.has(id))) setFinished(next);
    if (ended) playSoundOncePerBurst('ready');
  }, [old, summaries, activeId, finished]);
  return useMemo(() => (old && summaries && finished.size
    ? Object.fromEntries(Object.entries(summaries).map(([id, s]) => [id, finished.has(id) ? { ...s, ready: true } : s]))
    : summaries), [old, summaries, finished]);
}
