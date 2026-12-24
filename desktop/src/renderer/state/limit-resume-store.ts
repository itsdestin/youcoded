// What the computer says about "Continue when my limit resets" for each chat (`session:live limit-resume`,
// main/limit-resume.ts). Outside chat state: one row reads it and it is never saved.
import { useSyncExternalStore } from 'react';
import type { LimitResumeView } from '../../shared/session-live-types';

const views = new Map<string, LimitResumeView>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function setLimitResume(sessionId: string, view: LimitResumeView | null): void {
  const was = views.get(sessionId);
  // A replay repeats the same fact: keep the object, so nothing redraws.
  if (was && view ? was.phase === view.phase && was.resetsAt === view.resetsAt : !was && !view) return;
  if (view) views.set(sessionId, view); else views.delete(sessionId);
  for (const listener of [...listeners]) listener();
}

export function useLimitResume(sessionId: string): LimitResumeView | null {
  return useSyncExternalStore(subscribe, () => views.get(sessionId) ?? null);
}
