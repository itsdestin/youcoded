// The videos a conversation is making, as the host publishes them (`session:live media-jobs`, card 267 task 7). A tiny selector store, not chat state:
// a job card subscribes to ITS job only (performance rule 3), so a progress update redraws one card and no other row or chat.
// WHY not the chat reducer: the host replays the fact to every window that opens, so nothing here needs saving or restoring.
import { useSyncExternalStore } from 'react';
import type { MediaJobFact } from '../../shared/media-types';

const byId = new Map<string, Map<string, MediaJobFact>>(); // sessionId -> mediaId -> fact
const listeners = new Map<string, Set<() => void>>();       // `${sessionId}:${mediaId}` -> subscribers
const key = (sessionId: string, mediaId: string) => `${sessionId}:${mediaId}`;

/** Replace this conversation's list. A fact that did not change keeps its object, so only the cards whose job changed are woken. */
export function setMediaJobs(sessionId: string, jobs: MediaJobFact[]): void {
  const old = byId.get(sessionId) ?? new Map<string, MediaJobFact>();
  const next = new Map<string, MediaJobFact>();
  const wake = new Set<string>();
  for (const j of jobs) {
    const before = old.get(j.mediaId);
    if (before && JSON.stringify(before) === JSON.stringify(j)) next.set(j.mediaId, before);
    else { next.set(j.mediaId, j); wake.add(j.mediaId); }
  }
  for (const id of old.keys()) if (!next.has(id)) wake.add(id);
  byId.set(sessionId, next);
  for (const id of wake) listeners.get(key(sessionId, id))?.forEach((cb) => cb());
}

/** This job's latest fact, or undefined when the host has said nothing about it (then media:info is the truth). */
export function useMediaJob(sessionId: string, mediaId: string): MediaJobFact | undefined {
  return useSyncExternalStore(
    (cb) => {
      const k = key(sessionId, mediaId);
      let set = listeners.get(k); if (!set) listeners.set(k, (set = new Set()));
      set.add(cb);
      return () => { set!.delete(cb); if (set!.size === 0) listeners.delete(k); };
    },
    () => byId.get(sessionId)?.get(mediaId),
  );
}

/** Test seam. */
export function resetMediaJobs(): void { byId.clear(); }
