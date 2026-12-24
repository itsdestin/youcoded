// Tabs whose chat holds something only a newer YouCoded can act on (main tells the window: `mesh-update-needed`). Kept for the life of the window: only an update clears it.
import { useSyncExternalStore } from 'react';

const tabs = new Set<string>();
const listeners = new Set<() => void>();
export function markUpdateNeeded(sessionId: string): void {
  if (tabs.has(sessionId)) return;
  tabs.add(sessionId);
  for (const l of listeners) l();
}
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const useUpdateNeededTab = (sessionId: string | null): boolean => useSyncExternalStore(subscribe, () => !!sessionId && tabs.has(sessionId));
