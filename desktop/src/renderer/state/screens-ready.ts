// When rarely used screens may load their code (components/deferred-screen.tsx): on a phone
// after its conversation is drawn (remote-shim reportFill), elsewhere at once.
import { useSyncExternalStore } from 'react';

let ready = false;
const listeners = new Set<() => void>();

/** Idempotent. */
export function markScreensReady(): void {
  if (ready) return;
  ready = true;
  for (const listener of [...listeners]) listener();
}

export function useScreensReady(): boolean {
  return useSyncExternalStore(
    (onChange) => { listeners.add(onChange); return () => { listeners.delete(onChange); }; },
    () => ready,
  );
}
