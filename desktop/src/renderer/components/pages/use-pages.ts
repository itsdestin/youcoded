import { useSettingsArrived } from '../../state/settings-arrived';
// The one page list and bridge subscription for every consumer (the header renders per
// keystroke).
import { useMemo, useSyncExternalStore } from 'react';
import type { PageSummary } from '../../../shared/pages-types';
import { REMOTE_RECONNECTED_EVENT } from '../../remote-events';
import { OFFICE_PAGE_ID } from '../../../shared/pages-types';
import { useOfficeHere } from '../office/office-availability';
import { notePageChange } from './page-change-notices';
import { pagesBridge as bridge } from './pages-bridge';

type Snapshot = { pages: PageSummary[]; loaded: boolean; failed: boolean };

let snapshot: Snapshot = { pages: [], loaded: false, failed: false };
const listeners = new Set<() => void>();
let started = false;

function publish(next: Snapshot) {
  snapshot = next;
  listeners.forEach((l) => l());
}

function start() {
  if (started) return;
  started = true;
  const b = bridge();
  if (!b) { publish({ pages: [], loaded: true, failed: false }); return; }
  b.list().then(
    (pages) => publish({ pages, loaded: true, failed: false }),
    () => publish({ pages: [], loaded: true, failed: true }),
  );
  b.onChanged((pages) => { notePageChange(); publish({ pages, loaded: true, failed: false }); });
  // `pages:changed` is one-shot and a sleeping phone misses it; refetch on reconnect. A failed
  // ask keeps the list shown.
  window.addEventListener(REMOTE_RECONNECTED_EVENT, () => {
    notePageChange();
    void b.list().then((pages) => publish({ pages, loaded: true, failed: false }), () => {});
  });
}

function subscribe(l: () => void) {
  listeners.add(l);
  start();
  return () => { listeners.delete(l); };
}

/** pinnedTotal counts hidden pins too: main enforces the cap over all of them. */
export function usePages(): Snapshot & { pinnedTotal: number } {
  const snap = useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
  // The host lists Office wherever installed, even to a remote browser that cannot run it; hide
  // it here for every consumer until this app confirms.
  const office = useOfficeHere();
  useSettingsArrived(['pinnedPages'], () => { void refreshPages(); });
  return useMemo(() => {
    const pinnedTotal = snap.pages.filter((p) => p.pinned).length;
    if (office || !snap.pages.some((p) => p.id === OFFICE_PAGE_ID)) return { ...snap, pinnedTotal };
    return { ...snap, pages: snap.pages.filter((p) => p.id !== OFFICE_PAGE_ID), pinnedTotal };
  }, [snap, office]);
}

/** The workbench fake may not fire onChanged. */
export function publishPages(pages: PageSummary[]): void {
  publish({ pages, loaded: true, failed: false });
}

/** The first list is from app start; later pages show only once asked again. */
export async function refreshPages(): Promise<void> {
  const b = bridge();
  if (!b) return;
  try { publish({ pages: await b.list(), loaded: true, failed: false }); }
  catch { publish({ pages: snapshot.pages, loaded: true, failed: true }); }
}

export async function setPagePinned(id: string, pinned: boolean): Promise<void> {
  const b = bridge();
  if (!b) return;
  const pages = await b.setPinned(id, pinned);
  publish({ pages, loaded: true, failed: false });
}
