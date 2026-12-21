// A page's unsaved data, kept outside PageHost so that closing or switching the page cannot drop it.
// Saves are debounced, one in flight per page, and retried; only data that cannot be saved at all
// stays unsent, and it stays here until the person copies or discards it.
import { useSyncExternalStore } from 'react';
import { MAX_PAGE_DATA_BYTES, PAGE_DATA_TOO_BIG, type PagesBridge } from '../../../shared/pages-types';

const DEBOUNCE_MS = 500;
const MAX_WAIT_MS = 30_000;
/** Silent retries before the person is told. */
const QUIET_ATTEMPTS = 3;

export interface SaveProblem { pageId: string; name: string; message: string; final: boolean }

interface Entry {
  name: string;
  data: unknown;
  /** `data` still has to be sent. */
  dirty: boolean;
  /** Writes not yet answered. */
  sending: number;
  timer: ReturnType<typeof setTimeout> | null;
  attempts: number;
  problem: SaveProblem | null;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let problems: SaveProblem[] = [];

function publish(): void {
  problems = [...entries.values()].flatMap((e) => (e.problem ? [e.problem] : []));
  listeners.forEach((l) => l());
}

function bridge(): PagesBridge | undefined {
  return (window as unknown as { claude?: { pages?: PagesBridge } }).claude?.pages;
}

function cancel(e: Entry): void {
  if (e.timer !== null) clearTimeout(e.timer);
  e.timer = null;
}

function schedule(pageId: string, e: Entry, wait: number): void {
  if (e.timer === null) e.timer = setTimeout(() => send(pageId), wait);
}

// `force` sends even with a write in flight: the window is going away and there is no later.
function send(pageId: string, force = false): void {
  const e = entries.get(pageId);
  if (!e) return;
  cancel(e);
  if (!e.dirty || (e.sending > 0 && !force)) return;
  const write = bridge()?.setData(pageId, e.data);
  if (!write) return;
  const sent = e.data;
  e.dirty = false;
  e.sending++;
  const settle = (failure: { message: string; final?: boolean } | null) => {
    if (entries.get(pageId) !== e) return;
    e.sending--;
    const newer = e.data !== sent;
    if (!failure) {
      e.attempts = 0;
      e.problem = null;
      if (e.dirty) schedule(pageId, e, DEBOUNCE_MS);
      else if (e.sending === 0) entries.delete(pageId);
    } else {
      e.dirty = true; // `data` is the newest there is, so it is what gets retried
      e.attempts++;
      const final = !!failure.final && !newer;
      e.problem = final || e.attempts > QUIET_ATTEMPTS ? { pageId, name: e.name, message: failure.message, final } : null;
      if (!final) schedule(pageId, e, Math.min(MAX_WAIT_MS, DEBOUNCE_MS * 2 ** e.attempts));
    }
    publish();
  };
  write.then(
    (r) => settle(r && r.ok === false ? r : null),
    () => settle({ message: 'The page data could not be sent.' }),
  );
}

/** A page asked to save. `json` is `data` serialised, which the caller already has. */
export function queuePageSave(pageId: string, name: string, data: unknown, json: string): void {
  let e = entries.get(pageId);
  if (!e) {
    e = { name, data, dirty: true, sending: 0, timer: null, attempts: 0, problem: null };
    entries.set(pageId, e);
  }
  e.name = name;
  e.data = data;
  e.dirty = true;
  // Measured here so an impossible message is never sent: an oversized one can drop a remote connection.
  if (json.length * 3 > MAX_PAGE_DATA_BYTES && new Blob([json]).size > MAX_PAGE_DATA_BYTES) {
    cancel(e);
    e.problem = { pageId, name, message: PAGE_DATA_TOO_BIG, final: true };
    publish();
    return;
  }
  if (e.problem?.final) { e.problem = null; publish(); }
  schedule(pageId, e, DEBOUNCE_MS);
}

export function flushPageSave(pageId: string): void {
  if (!entries.get(pageId)?.problem?.final) send(pageId);
}

export function retryPageSave(pageId: string): void {
  send(pageId);
}

export function discardPageSave(pageId: string): void {
  const e = entries.get(pageId);
  if (e) cancel(e);
  entries.delete(pageId);
  publish();
}

/** The data the page holds that the disk does not, or null when everything is saved. */
export function unsavedPageData(pageId: string): { data: unknown } | null {
  const e = entries.get(pageId);
  return e ? { data: e.data } : null;
}

function flushAll(): void {
  for (const [pageId, e] of entries) if (!e.problem?.final) send(pageId, true);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushAll);
  window.addEventListener('beforeunload', flushAll);
  window.addEventListener('online', flushAll);
  // A phone may never come back from the background.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushAll(); });
}

export function usePageSaveProblems(): SaveProblem[] {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => problems);
}
