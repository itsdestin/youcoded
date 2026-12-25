// The one Inbox list this screen holds, for the page and for every dot. Main builds it (main/inbox/).
import { useSyncExternalStore } from 'react';
import type { InboxSnapshot } from '../../../shared/inbox-types';
import { REMOTE_RECONNECTED_EVENT } from '../../remote-events';

interface Held { snapshot: InboxSnapshot | null; failed: boolean }

let held: Held = { snapshot: null, failed: false };
const listeners = new Set<() => void>();
let stop: (() => void) | null = null;
/** Counts pushes: a list asked for before one arrived is older than it. */
let pushes = 0;

function publish(next: Held) {
  held = next;
  listeners.forEach((l) => l());
}

export function refreshInbox(): void {
  const at = pushes;
  window.claude?.inbox?.list().then(
    (snapshot) => { if (at === pushes) publish({ snapshot, failed: false }); },
    () => publish({ ...held, failed: true }),
  );
}

function start() {
  const bridge = window.claude?.inbox;
  if (stop || !bridge) return;
  const off = bridge.onChanged((snapshot) => { pushes++; publish({ snapshot, failed: false }); });
  // A sleeping phone misses pushes.
  window.addEventListener(REMOTE_RECONNECTED_EVENT, refreshInbox);
  stop = () => { off?.(); window.removeEventListener(REMOTE_RECONNECTED_EVENT, refreshInbox); };
  refreshInbox();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  start();
  return () => { listeners.delete(listener); };
}

export function useInbox(): Held {
  return useSyncExternalStore(subscribe, () => held, () => held);
}

/** Only the dot, so the header does not redraw as ages and titles change. */
export function useInboxDot(): boolean {
  return useSyncExternalStore(subscribe, () => !!held.snapshot?.dot, () => false);
}

/** Tests only: the store outlives a render. */
export function resetInboxStore(): void {
  stop?.();
  stop = null;
  held = { snapshot: null, failed: false };
  listeners.clear();
}
