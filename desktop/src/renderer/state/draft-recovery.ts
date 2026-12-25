import { remotePlaceHost } from './remote-place';
import { isRemoteMode } from '../platform';

/** `conversation`: which saved conversation a message box draft belongs to, as the chat's own id does not outlive the app. */
interface RecoveryDraft { text: string; attachments?: string[]; mtimeMs?: number | null; base?: string; name?: string; conversation?: string }
const PREFIX = 'youcoded-draft-v1:';
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_CHARS = 2_250_000; // below the usual 5 MiB UTF-16 storage quota
const MAX_ENTRIES = 32;
const pending = new Map<string, RecoveryDraft>();
let timer: ReturnType<typeof setTimeout> | undefined;
let listening = false;
const keyFor = (key: string) => `${PREFIX}${encodeURIComponent(remotePlaceHost())}:${key}`;

// Unsent messages and unsaved file edits survive the app being closed, killed or logged out of, so on the app's own
// screen they are kept on disk (this computer only, cleared on send/save/discard, gone after 7 days). Everything
// else, and a browser reaching the app from somewhere else, only has to outlive the window reloading.
const kindOf = (full: string): string => full.slice(PREFIX.length).split(':')[1];
const onDisk = (full: string): boolean => !isRemoteMode() && (kindOf(full) === 'composer' || kindOf(full) === 'file');
// File edits get their own room on disk, so a large file can never push an unsent message out.
const FILE_DISK_CHARS = 1_500_000;
// A file edit is per window while the app runs (`sessionStorage`, as two windows can open one file); its disk copy
// is only for a later run, so an open window's typing is never handed to another.
declare global { interface Window { ycRunStartedAt?: number } }
const fromThisRun = (at: number): boolean => at >= (window.ycRunStartedAt ?? Infinity);
/** Where a record of this key may be, the window's own first. */
const storesFor = (full: string): Storage[] => {
  if (!onDisk(full)) return [window.sessionStorage];
  return kindOf(full) === 'file' ? [window.sessionStorage, window.localStorage] : [window.localStorage];
};
const isFileOnDisk = (full: string): boolean => onDisk(full) && kindOf(full) === 'file';
function dropDiskCopy(full: string): void {
  try { window.localStorage.removeItem(full); } catch { /* benign: storage that refuses a removal holds nothing newer either */ }
}

function valid(value: unknown): value is RecoveryDraft {
  if (!value || typeof value !== 'object') return false;
  const d = value as RecoveryDraft;
  return typeof d.text === 'string'
    && (d.attachments === undefined || (Array.isArray(d.attachments) && d.attachments.length <= 100 && d.attachments.every((p) => typeof p === 'string')))
    && (d.mtimeMs === undefined || d.mtimeMs === null || (typeof d.mtimeMs === 'number' && Number.isFinite(d.mtimeMs)))
    && (d.base === undefined || typeof d.base === 'string')
    && (d.name === undefined || typeof d.name === 'string')
    && (d.conversation === undefined || typeof d.conversation === 'string');
}

/** Nothing here is ever sent anywhere. */
export function readRecoveryDraft(key: string): RecoveryDraft | null {
  try {
    const full = keyFor(key);
    const queued = pending.get(full);
    if (queued) return queued;
    for (const store of storesFor(full)) {
      const raw = store.getItem(full);
      if (!raw || raw.length > MAX_CHARS) continue;
      const record = JSON.parse(raw);
      if (store === window.localStorage && isFileOnDisk(full) && fromThisRun(record.at)) continue; // another window's
      if (record.v === 1 && typeof record.at === 'number' && Date.now() - record.at <= MAX_AGE && valid(record.draft)) return record.draft;
      store.removeItem(full);
    }
  } catch { /* denied or damaged storage must not stop editing */ }
  return null;
}

/** What follows `prefix` in every saved draft's key (this computer's drafts only). */
export function recoveryDraftIds(prefix: string): string[] {
  const full = keyFor(prefix);
  const keys = new Set(pending.keys());
  try { for (const store of storesFor(full)) for (let i = 0; i < store.length; i++) keys.add(store.key(i) ?? ''); } catch { /* benign: denied storage holds no drafts, so only what is still in memory counts */ }
  return [...keys].filter((k) => k.startsWith(full)).map((k) => k.slice(full.length));
}

// Which composer drafts were emptied on purpose (sent, erased, moved), so a box still holding a copy can tell that
// from a copy storage lost. Holds no words, and sits outside PREFIX so it is never evicted along with the drafts.
const clearedAt = new Map<string, number>();
const clearedKey = () => `youcoded-draft-cleared-v1:${encodeURIComponent(remotePlaceHost())}`;
function readCleared(store: Storage): Record<string, number> {
  try { return JSON.parse(store.getItem(clearedKey()) ?? '{}') ?? {}; } catch { /* benign: without the list, only this window's clears count */ return {}; }
}
export function draftClearedSince(key: string, since: number): boolean {
  const full = keyFor(key);
  let at = clearedAt.get(full) ?? 0;
  try { at = Math.max(at, readCleared(storesFor(full)[0])[full] ?? 0); } catch { /* benign: denied storage, memory only */ }
  return at >= since;
}

export function clearRecoveryDraft(key: string): void {
  try {
    const full = keyFor(key);
    const queued = pending.delete(full); // a delayed write must not resurrect a cleared draft
    const [store, disk] = storesFor(full);
    // The disk copy goes if it was this window's, or is left from an earlier run; not another open window's.
    if (disk) {
      const raw = disk.getItem(full);
      if (raw && (queued || store.getItem(full) !== null || !fromThisRun(storedAt(raw)))) disk.removeItem(full);
    }
    // Only a draft that existed: an empty box opening must not count as someone emptying it.
    if (key.startsWith('composer:') && (queued || store.getItem(full) !== null)) {
      const now = Date.now();
      clearedAt.set(full, now);
      const recent = Object.entries({ ...readCleared(store), [full]: now }).filter(([, at]) => now - at <= MAX_AGE);
      store.removeItem(full); // first, so a full store has room for the note
      store.setItem(clearedKey(), JSON.stringify(Object.fromEntries(recent.sort((a, b) => b[1] - a[1]).slice(0, 100))));
      return;
    }
    store.removeItem(full);
  } catch { /* editing still works without browser storage */ }
}

export function writeRecoveryDraft(key: string, draft: RecoveryDraft): void {
  // Empty composer means sent/cleared; an empty file draft can mean select-all/delete.
  if (!key.startsWith('file:') && !draft.text && !draft.attachments?.length) { clearRecoveryDraft(key); return; }
  try {
    pending.set(keyFor(key), draft);
    if (!listening) { window.addEventListener('pagehide', flushRecoveryDrafts); listening = true; }
    // At most one batch per 250 ms, not per keystroke.
    if (!timer) timer = setTimeout(flushRecoveryDrafts, 250);
  } catch { /* no window/storage in an unavailable browser context */ }
}

// Reads the `at` stamp from the record's prefix (keys keep insertion order) instead of
// parsing multi-MB drafts on every flush. Anything else is fully parsed; a failed parse
// sorts first, to be evicted first.
const AT_PREFIX_RE = /^\{"v":1,"at":(\d+),/;
export function storedAt(raw: string): number {
  const m = raw.charCodeAt(raw.length - 1) === 125 /* } */ ? AT_PREFIX_RE.exec(raw.slice(0, 48)) : null;
  if (m) return Number(m[1]);
  try { return JSON.parse(raw).at ?? 0; } catch { /* discard malformed records first */ return 0; }
}

export function flushRecoveryDrafts(): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
  for (const [key, draft] of pending) {
    try {
      const record = JSON.stringify({ v: 1, at: Date.now(), draft });
      const file = isFileOnDisk(key);
      // Stays pending, as does a refused write: readers must not get an older copy (now or after a restart).
      if (record.length > MAX_CHARS) { if (file) dropDiskCopy(key); continue; }
      if (file) {
        // The copy for a later run. Too big for the disk's share, or refused: better none than an older one.
        const fits = record.length + key.length <= FILE_DISK_CHARS;
        try { if (fits) putWithRoom(window.localStorage, key, record, FILE_DISK_CHARS); else dropDiskCopy(key); }
        catch { dropDiskCopy(key); }
      }
      putWithRoom(storesFor(key)[0], key, record, MAX_CHARS);
      pending.delete(key);
    } catch { /* quota/private mode: keep the existing in-memory editor behavior */ }
  }
}

/** Store it, first dropping the oldest drafts until it has room. */
function putWithRoom(store: Storage, key: string, record: string, room: number): void {
  const older: Array<{ key: string; at: number; size: number }> = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (!k?.startsWith(PREFIX) || k === key) continue;
    if (store === window.localStorage && kindOf(k) !== kindOf(key)) continue; // each kind has its own room on disk
    const raw = store.getItem(k) ?? '';
    const at = storedAt(raw);
    older.push({ key: k, at, size: raw.length + k.length });
  }
  older.sort((a, b) => a.at - b.at);
  let size = record.length + key.length + older.reduce((n, r) => n + r.size, 0);
  while (older.length && (size > room || older.length >= MAX_ENTRIES || Date.now() - older[0].at > MAX_AGE)) {
    const removed = older.shift()!;
    store.removeItem(removed.key);
    if (store === window.sessionStorage && isFileOnDisk(removed.key)) dropDiskCopy(removed.key); // or clearing it later would miss that copy
    size -= removed.size;
  }
  store.setItem(key, record);
}

/** Leaves words for a chat this page is not connected to yet: a computer's (`host:port`), or the phone's own (''). They last as
 *  long as any draft there does: a computer's until the app closes, the phone's own on disk. Null takes them back. */
export function leaveDraftAt(place: string, key: string, draft: RecoveryDraft | null): void {
  const full = `${PREFIX}${encodeURIComponent(place)}:${key}`; const store = () => (place ? window.sessionStorage : window.localStorage);
  try { if (!draft) store().removeItem(full); else store().setItem(full, JSON.stringify({ v: 1, at: Date.now(), draft })); } catch { /* benign: storage that refuses drafts holds none for any chat */ }
}
