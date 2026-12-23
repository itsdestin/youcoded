// A page's unsaved data, kept outside PageHost so closing the page cannot drop it. Debounced,
// one write in flight per page, retried; unsavable data stays until copied or discarded.
import { useSyncExternalStore } from 'react';
import { MAX_PAGE_DATA_BYTES, PAGE_DATA_TOO_BIG } from '../../../shared/pages-types';
import { pagesBridge as bridge } from './pages-bridge';
import { holdUnsavedEditor } from '../../state/unsaved-editors';
import { copyText } from '../context-menu/clipboard';

const DEBOUNCE_MS = 500;
const MAX_WAIT_MS = 30_000;
const QUIET_ATTEMPTS = 3;

export interface SaveProblem { pageId: string; name: string; message: string; final: boolean }

interface Entry {
  name: string;
  data: unknown;
  editedAt: number;
  /** Over the cap, whatever an earlier write answers. */
  tooBig: boolean;
  dirty: boolean;
  sending: number;
  /** Settles once every write sent so far has answered. */
  writing: Promise<unknown>;
  timer: ReturnType<typeof setTimeout> | null;
  attempts: number;
  problem: SaveProblem | null;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
/** So our own write never counts as someone else's. */
const written = new Map<string, string>();
let superseded = 0;
let problems: SaveProblem[] = [];

/** Data only this window holds joins the quit/close list, or closing the app would drop it without a word. */
const held = new Map<string, () => void>();

export function copyUnsavedPageData(pageId: string): void {
  void copyText(JSON.stringify(unsavedPageData(pageId)?.data ?? null));
}

function holdProblems(): void {
  for (const { pageId, name } of problems) {
    if (held.has(pageId)) continue;
    held.set(pageId, holdUnsavedEditor({
      name,
      copyData: () => copyUnsavedPageData(pageId),
      discard: () => { held.delete(pageId); return discardPageSave(pageId).then(() => {}); },
    }));
  }
  for (const [pageId, release] of held) {
    if (problems.some((p) => p.pageId === pageId)) continue;
    held.delete(pageId);
    release();
  }
}

function publish(): void {
  problems = [...entries.values()].flatMap((e) => (e.problem ? [e.problem] : []));
  holdProblems();
  listeners.forEach((l) => l());
}

function cancel(e: Entry): void {
  if (e.timer !== null) clearTimeout(e.timer);
  e.timer = null;
}

function schedule(pageId: string, e: Entry, wait: number): void {
  if (e.timer === null) e.timer = setTimeout(() => send(pageId), wait);
}

// `force` sends over a write in flight: there is no later.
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
    const dropped = !!failure?.superseded && !newer;
    if (dropped) superseded++;
    if (!failure || failure.superseded) {
      e.attempts = 0;
      e.problem = e.tooBig ? e.problem : null;
      if (e.dirty) schedule(pageId, e, DEBOUNCE_MS);
      else if (e.sending === 0) entries.delete(pageId);
    } else {
      e.dirty = true; // newest, so it is what gets retried
      e.attempts++;
      const final = !newer && (!!failure.final || (!!failure.gone && e.attempts > QUIET_ATTEMPTS));
      if (!e.tooBig) e.problem = final || e.attempts > QUIET_ATTEMPTS ? { pageId, name: e.name, message: failure.message, final } : null;
      if (!final) schedule(pageId, e, Math.min(MAX_WAIT_MS, DEBOUNCE_MS * 2 ** e.attempts));
    }
    publish();
  };
  const answered = write.then(
    (r) => {
      if (r?.ok && r.savedAt) written.set(pageId, r.savedAt);
      settle(r && r.ok === false ? r : null);
    },
    () => settle({ message: 'The page data could not be sent.' }),
  );
  e.writing = Promise.all([e.writing, answered]);
}

export function queuePageSave(pageId: string, name: string, data: unknown, json: string): void {
  let e = entries.get(pageId);
  if (!e) {
    e = { name, data, editedAt: 0, tooBig: false, dirty: true, sending: 0, writing: Promise.resolve(), timer: null, attempts: 0, problem: null };
    entries.set(pageId, e);
  }
  e.name = name;
  e.data = data;
  e.editedAt = Date.now();
  e.dirty = true;
  // An oversized message can drop a remote connection, so never send one.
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

/** Write what is waiting and wait for the answer (Put back keeps this as "what you had"). Never rejects. */
export async function savePageNow(pageId: string): Promise<void> {
  const e = entries.get(pageId);
  if (!e) return;
  await e.writing;
  if (entries.get(pageId) !== e || e.problem?.final) return;
  send(pageId);
  await e.writing;
}

export function retryPageSave(pageId: string): void {
  send(pageId);
}

/** Settles once a write already on its way has answered, so a re-read after it sees what is really saved. */
export function discardPageSave(pageId: string): Promise<unknown> {
  const e = entries.get(pageId);
  if (e) cancel(e);
  entries.delete(pageId);
  publish();
  return e?.writing ?? Promise.resolve();
}

export function unsavedPageData(pageId: string): { data: unknown } | null {
  const e = entries.get(pageId);
  return e ? { data: e.data } : null;
}

function flushAll(closing: boolean): void {
  for (const [pageId, e] of entries) if (!e.problem?.final) send(pageId, closing);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => flushAll(true));
  window.addEventListener('beforeunload', () => flushAll(true));
  window.addEventListener('online', () => flushAll(false));
  // A phone may never return from the background.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushAll(false); });
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export function usePageSaveSuperseded(): number {
  return useSyncExternalStore(subscribe, () => superseded);
}

export function usePageSaveProblems(): SaveProblem[] {
  return useSyncExternalStore(subscribe, () => problems);
}
