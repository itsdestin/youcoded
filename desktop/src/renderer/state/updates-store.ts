// What has a newer version, for every place that shows a count: asked at first use, then hourly and
// when the window comes back after an hour, without loading the whole marketplace into the screen.
import { useEffect, useSyncExternalStore } from 'react';
import type { ItemUpdate } from '../../shared/update-available';

const HOUR = 60 * 60 * 1000;
const NONE: ItemUpdate[] = [];
let updates: ItemUpdate[] = NONE;
let askedAt = 0;
let started = false;
const listeners = new Set<() => void>();

/** `force`: something was just installed, updated or removed. */
export async function refreshUpdates(force = false): Promise<void> {
  if (!force && Date.now() - askedAt < HOUR) return;
  askedAt = Date.now();
  try {
    const next = (await window.claude?.skills?.updates?.())?.updates;
    // An older computer answers nothing: keep what is known.
    if (!Array.isArray(next)) return;
    updates = next;
    for (const l of listeners) l();
  } catch (e) {
    console.warn('[marketplace] update check failed:', e);
  }
}

function start(): void {
  if (started) return;
  started = true;
  void refreshUpdates(true);
  setInterval(() => { void refreshUpdates(); }, HOUR);
  window.addEventListener('focus', () => { void refreshUpdates(); });
}

export function useUpdates(): ItemUpdate[] {
  useEffect(start, []);
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => updates);
}

export function resetUpdatesForTests(): void {
  updates = NONE; askedAt = 0; started = false;
}
