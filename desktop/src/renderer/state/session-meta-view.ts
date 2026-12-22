// A shared read-only copy of each session's tags, note and flags for surfaces that only show
// them, so reopening the session menu draws chips at once instead of 2×N round trips.
// Refreshed on meta-changed and reconnect; editing stays in useSessionMeta.
import { useCallback, useSyncExternalStore } from 'react';
import type { SessionFlagName, SessionMetaResult } from '../../shared/types';
import { REMOTE_RECONNECTED_EVENT } from '../remote-events';

export interface SessionMetaView {
  tags: ReadonlySet<string>;
  note: string;
  flags: Partial<Record<SessionFlagName, boolean>>;
}

const EMPTY: SessionMetaView = Object.freeze({ tags: new Set<string>(), note: '', flags: {} });

const views = new Map<string, SessionMetaView>();
const readers = new Map<string, Set<() => void>>();
const reads = new Map<string, number>();   // newest read per session: only it may land
const inflight = new Set<string>();          // a first read already asked: a second reader waits for it
let wired = false;

function toView(m: SessionMetaResult | undefined): SessionMetaView {
  // An unreadable answer shows nothing (as the editing hook does); the editing surface explains why.
  if (!m || m.unreadable) return EMPTY;
  return { tags: new Set(m.tags ?? []), note: m.note ?? '', flags: m.flags ?? {} };
}

function read(sessionId: string): void {
  const mine = (reads.get(sessionId) ?? 0) + 1;
  reads.set(sessionId, mine);
  inflight.add(sessionId);
  Promise.resolve(window.claude?.session?.getMeta?.(sessionId))
    .then((m: SessionMetaResult | undefined) => {
      if (reads.get(sessionId) !== mine) return;
      // Nobody shows it: drop it, or a missed change leaves it stale.
      if (!readers.get(sessionId)?.size) return;
      views.set(sessionId, toView(m));
      readers.get(sessionId)?.forEach((f) => f());
    })
    // benign: a failed read of this display-only copy keeps what is shown; editing surfaces (useSessionMeta) report their own failures.
    .catch(() => {})
    .finally(() => { if (reads.get(sessionId) === mine) inflight.delete(sessionId); });
}

function refreshAllRead(): void {
  // Forget sessions nobody shows.
  for (const id of [...views.keys()]) if (!readers.get(id)?.size) views.delete(id);
  for (const id of readers.keys()) read(id);
}

function wire(): void {
  if (wired) return;
  wired = true;
  window.claude?.on?.sessionMetaChanged?.(() => refreshAllRead());
  window.addEventListener(REMOTE_RECONNECTED_EVENT, refreshAllRead);
}

function subscribe(sessionId: string, onChange: () => void): () => void {
  wire();
  let set = readers.get(sessionId);
  if (!set) readers.set(sessionId, (set = new Set()));
  set.add(onChange);
  if (!views.has(sessionId) && !inflight.has(sessionId)) read(sessionId);
  return () => {
    set!.delete(onChange);
    if (set!.size === 0) readers.delete(sessionId);
  };
}

/** The session's tags, note and flags, shared by every reader; EMPTY until the first answer. */
export function useSessionMetaView(sessionId: string): SessionMetaView {
  const sub = useCallback((onChange: () => void) => subscribe(sessionId, onChange), [sessionId]);
  return useSyncExternalStore(sub, () => views.get(sessionId) ?? EMPTY);
}

/** Tests only. */
export function resetSessionMetaViewForTests(): void {
  views.clear(); readers.clear(); reads.clear(); inflight.clear(); wired = false;
}
