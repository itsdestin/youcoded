// When rarely used screens may load their code (components/deferred-screen.tsx): on a phone
// after its conversation is drawn (remote-shim reportFill), elsewhere once the first screen is up.
import { useEffect, useSyncExternalStore } from 'react';

let ready = false;
const listeners = new Set<() => void>();

/** Idempotent. */
export function markScreensReady(): void {
  if (ready) return;
  ready = true;
  for (const listener of [...listeners]) listener();
}

/** For the computer and the Android app. Marking at once built the closed Settings panel, and ran its status lookups,
 *  while the first screen was still being drawn: wait for the open chats to be listed, then an idle moment. Opening one
 *  of these screens sooner still loads it at once. */
export function useScreensReadyAfterFirstScreen(on: boolean, listLoaded: boolean): void {
  useEffect(() => {
    if (!on) return;
    // A list that never arrives must not leave the Settings screen unloaded.
    if (!listLoaded) { const t = setTimeout(markScreensReady, 5_000); return () => clearTimeout(t); }
    if (typeof requestIdleCallback !== 'function') { const t = setTimeout(markScreensReady, 0); return () => clearTimeout(t); }
    const id = requestIdleCallback(() => markScreensReady(), { timeout: 2_000 });
    return () => cancelIdleCallback(id);
  }, [on, listLoaded]);
}

export function useScreensReady(): boolean {
  return useSyncExternalStore(
    (onChange) => { listeners.add(onChange); return () => { listeners.delete(onChange); }; },
    () => ready,
  );
}
