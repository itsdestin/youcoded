// Tabs whose chat holds something only a newer YouCoded can act on (main tells the window: `mesh-update-needed`). Cleared only when a session starts under the same id (a chat that started again is not marked: main refuses a marked one).
import { useSyncExternalStore } from 'react';

const tabs = new Set<string>();
const listeners = new Set<() => void>();
export function markUpdateNeeded(sessionId: string): void {
  if (tabs.has(sessionId)) return;
  tabs.add(sessionId);
  for (const l of listeners) l();
}
export function clearUpdateNeeded(sessionId: string): void {
  if (!tabs.delete(sessionId)) return;
  for (const l of listeners) l();
}
export const isUpdateNeededTab = (sessionId: string): boolean => tabs.has(sessionId);
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const useUpdateNeededTab = (sessionId: string | null): boolean => useSyncExternalStore(subscribe, () => !!sessionId && tabs.has(sessionId));
