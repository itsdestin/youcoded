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
  editedAt: number;
  /** `data` is over the cap, whatever the answer to an earlier write says. */
  tooBig: boolean;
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
/** The `savedAt` of this window's last write per page, so it never counts as someone else's. */
const written = new Map<string, string>();
let superseded = 0;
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
  if (!e.dirty || e.tooBig || (e.sending > 0 && !force)) return;
  const write = bridge()?.setData(pageId, e.data, { ageMs: Date.now() - e.editedAt, after: written.get(pageId) });
  if (!write) return;
  const sent = e.data;
  e.dirty = false;
  e.sending++;
  const settle = (failure: { message: string; final?: boolean; gone?: boolean; superseded?: boolean } | null) => {
    if (entries.get(pageId) !== e) return;
    e.sending--;
    const newer = e.data !== sent;
    // A newer edit is on disk: drop ours and let the page take it.
    const dropped = !!failure?.superseded && !newer;
    if (dropped) superseded++;
    if (!failure || failure.superseded) {
      e.attempts = 0;
      e.problem = e.tooBig ? e.problem : null;
      if (e.dirty) schedule(pageId, e, DEBOUNCE_MS);
      else if (e.sending === 0) entries.delete(pageId);
    } else {
      e.dirty = true; // `data` is the newest there is, so it is what gets retried
      e.attempts++;
      const final = !newer && (!!failure.final || (!!failure.gone && e.attempts > QUIET_ATTEMPTS));
      if (!e.tooBig) e.problem = final || e.attempts > QUIET_ATTEMPTS ? { pageId, name: e.name, message: failure.message, final } : null;
      if (!final) schedule(pageId, e, Math.min(MAX_WAIT_MS, DEBOUNCE_MS * 2 ** e.attempts));
    }
    publish();
  };
  write.then(
    (r) => {
      if (r?.ok && r.savedAt) written.set(pageId, r.savedAt);
      settle(r && r.ok === false ? r : null);
    },
    () => settle({ message: 'The page data could not be sent.' }),
  );
}

/** A page asked to save. `json` is `data` serialised, which the caller already has. */
export function queuePageSave(pageId: string, name: string, data: unknown, json: string): void {
  let e = entries.get(pageId);
  if (!e) {
    e = { name, data, editedAt: 0, tooBig: false, dirty: true, sending: 0, timer: null, attempts: 0, problem: null };
    entries.set(pageId, e);
  }
  e.name = name;
  e.data = data;
  e.editedAt = Date.now();
  e.dirty = true;
  // Measured here so an impossible message is never sent: an oversized one can drop a remote connection.
  e.tooBig = json.length * 3 > MAX_PAGE_DATA_BYTES && new Blob([json]).size > MAX_PAGE_DATA_BYTES;
  if (e.tooBig) {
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

// `closing` may send over a write in flight; otherwise one page's data is never in flight twice.
function flushAll(closing: boolean): void {
  for (const [pageId, e] of entries) if (!e.problem?.final) send(pageId, closing);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => flushAll(true));
  window.addEventListener('beforeunload', () => flushAll(true));
  window.addEventListener('online', () => flushAll(false));
  // A phone may never come back from the background.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushAll(false); });
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** Counts edits dropped for a newer one on disk, so the page knows to read it. */
export function usePageSaveSuperseded(): number {
  return useSyncExternalStore(subscribe, () => superseded);
}

export function usePageSaveProblems(): SaveProblem[] {
  return useSyncExternalStore(subscribe, () => problems);
}
