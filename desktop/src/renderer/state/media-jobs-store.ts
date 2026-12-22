// The videos a conversation is making (`session:live media-jobs`). A selector store, not chat
// state: a job card re-renders for ITS job only, and the host replays the fact to every new
// window, so nothing is saved.
import { useSyncExternalStore } from 'react';
import type { MediaJobFact } from '../../shared/media-types';

const byId = new Map<string, Map<string, MediaJobFact>>(); // sessionId -> mediaId -> fact
const listeners = new Map<string, Set<() => void>>();       // `${sessionId}:${mediaId}` -> subscribers
const key = (sessionId: string, mediaId: string) => `${sessionId}:${mediaId}`;

/** An unchanged fact keeps its object, so only cards whose job changed wake. */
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

/** Undefined = the host has said nothing (media:info is the truth then). */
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
