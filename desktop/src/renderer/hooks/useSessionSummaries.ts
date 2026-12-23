import { useEffect, useMemo, useRef, useState } from 'react';
import { playSoundOncePerBurst } from '../utils/sound-burst';
import type { SessionSummary } from '../../shared/session-summary-types';

/**
* The computer's `session:summary` map; null until the first. A phone's only word on unwatched
* chats, and every screen takes "response ready", background and last-message time from it. The
* chime is the computer's call (`attention:chime`). Re-renders only on real change.
*/
export function useSessionSummaries(): Record<string, SessionSummary> | null {
  const [summaries, setSummaries] = useState<Record<string, SessionSummary> | null>(null);
  useEffect(() => {
    const subscribe = (window.claude?.on as { sessionSummary?: (cb: (p: unknown) => void) => () => void } | undefined)?.sessionSummary;
    if (typeof subscribe !== 'function') return;
    let last = '';
    const unsub = subscribe((payload) => {
      const next = (payload as { summaries?: Record<string, SessionSummary> } | null)?.summaries;
      // The workbench mock answers `[]`.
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

/** Rows with message time and light words filled in; unchanged rows and lists are returned as is. */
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

/** withMessageTimes with memory. */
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

/** The same for other windows' chats. */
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

/** With a computer too old to report unseen replies or chimes, the phone works them out
*  itself; otherwise the input is returned as is. */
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
