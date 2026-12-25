// Which documents are open in Office, which is in front, and where each file is being edited (an
// Office tab or a file panel's Edit), so no file ever gets two editors. Also each file's save
// state. A module store, so tabs outlive the page view.
import { useSyncExternalStore } from 'react';
import type { OfficeFile } from '../../../shared/office-types';
import { holdUnsavedEditor } from '../../state/unsaved-editors';
import { announce } from '../../utils/announce';

export const HOME_TAB = 'home';

interface OpenDoc {
  file: OfficeFile;
  /** Closed in the background to save memory (office-questions#Q-sleep). */
  asleep: boolean;
    /** Closed by the person but still saving: off the tab strip, its editor kept hidden. */
  closing?: boolean;
}

interface OfficeTabs {
  docs: OpenDoc[];
  active: string;
  /** The file whose Versions window is open, if any. */
  versionsFor: OfficeFile | null;
}

let state: OfficeTabs = { docs: [], active: HOME_TAB, versionsFor: null };
const listeners = new Set<() => void>();
function set(next: OfficeTabs) { state = next; listeners.forEach((l) => l()); }
function subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; }

export function useOfficeTabs(): OfficeTabs {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

/** The tabs as they are now, outside a render (tests read the store through this). */
export function officeTabsNow(): OfficeTabs {
  return state;
}

// One editor per file: a file panel's in-place editor registers here with how to end it, so
// opening the file in an Office tab ends it first (else its autosave overwrites the newer work).
const inlineHolders = new Map<string, () => void>();

/** A file panel's in-place editor holds `path` until the returned function is called.
 *  A second in-place editor of the same file ends the first. */
export function holdInline(path: string, release: () => void): () => void {
  const previous = inlineHolders.get(path);
  if (previous && previous !== release) previous();
  inlineHolders.set(path, release);
  return () => { if (inlineHolders.get(path) === release) inlineHolders.delete(path); };
}

/** How a "save what is unsaved" ended. `ok: false` carries main's own reason; the caller keeps
 *  the editor open with it (Retry, Save a copy…, Close without saving — the save-failed actions). */
export type FlushResult = { ok: true } | { ok: false; message: string };

// Each mounted editor's "save what is unsaved, then resolve". Autosave lags 3–20 s, so anything
// that ends an editor waits for this first.
const flushers = new Map<string, (capMs?: number) => Promise<FlushResult>>();
// Each mounted editor's "throw unsaved changes away" (Discard and quit).
const discarders = new Map<string, () => void | Promise<void>>();
// Each mounted editor's "send your newest edits to the recovery journal now".
const journalers = new Map<string, () => Promise<void>>();
/** A reload waits for all documents' saves at once, never longer than this. */
const RELOAD_FLUSH_CAP_MS = 4_000;

export function registerFlush(
  path: string, flush: (capMs?: number) => Promise<FlushResult>,
  opts: { discard?: () => void | Promise<void>; journal?: () => Promise<void> } = {},
): () => void {
  flushers.set(path, flush);
  if (opts.discard) discarders.set(path, opts.discard); else discarders.delete(path);
  if (opts.journal) journalers.set(path, opts.journal); else journalers.delete(path);
  return () => { if (flushers.get(path) === flush) { flushers.delete(path); discarders.delete(path); journalers.delete(path); } };
}

/**
 * Reload once every Office document has saved (or the cap passed); "reload" buttons use this.
 * No prompt: a late or failed save is still in the recovery journal.
 */
export function reloadAfterOfficeSave(reload: () => void = () => window.location.reload()): void {
  void Promise.all([...flushers.values()].map((f) => f(RELOAD_FLUSH_CAP_MS).catch(() => null))).then(() => reload());
}

// Unsaved Office documents count in the one quit prompt (main/unsaved-quit.ts): unsaved is any
// save state but "Saved". Discard there runs the editor's discard, dropping its journal too.
const unsavedHolds = new Map<string, () => void>();
// The host that can bring a document forward (OfficeAlerts, mounted with or without the page).
let reviewer: ((path: string) => void) | null = null;
export function setOfficeReviewer(fn: (path: string) => void): void { reviewer = fn; }
function syncUnsavedHold(path: string): void {
  const unsaved = (saves[path]?.phase ?? 'saved') !== 'saved';
  const release = unsavedHolds.get(path);
  if (unsaved && !release) {
    unsavedHolds.set(path, holdUnsavedEditor({
      name: path.split(/[\\/]/).pop() ?? path,
      discard: () => discarders.get(path)?.(),
      review: () => reviewer?.(path),
      // Main's own reason once a save has failed.
      hint: { subscribe: subscribeSaves, get: () => saves[path]?.message ?? (saves[path]?.phase === 'saving' ? 'Saving…' : 'Not saved yet') },
    }));
  } else if (!unsaved && release) {
    unsavedHolds.delete(path);
    release();
  }
}

// In-place edits that moved to their copy ("Save a copy…"): the panel still shows the original,
// but its Office icon must open the copy.
const inlineCopies = new Map<string, string>();
export function noteInlineCopy(original: string, copy: string | null): void {
  if (copy) inlineCopies.set(original, copy); else inlineCopies.delete(original);
}
export function inlineCopyFor(original: string): string | null {
  return inlineCopies.get(original) ?? null;
}

// In-place editors can be brought forward for Review (the unsaved prompt).
const inlineRevealers = new Map<string, () => void>();
export function registerInlineReveal(path: string, reveal: () => void): () => void {
  inlineRevealers.set(path, reveal);
  return () => { if (inlineRevealers.get(path) === reveal) inlineRevealers.delete(path); };
}
/** Bring the in-place editor of `path` forward; false when no in-place editor has it. */
export function revealInline(path: string): boolean {
  const r = inlineRevealers.get(path);
  if (!r) return false;
  r();
  return true;
}

/** Whether a file panel's in-place editor has this file. */
export function heldInline(path: string): boolean {
  return inlineHolders.has(path);
}

/** Save the file's unsaved changes, if an editor has it open. */
export function flushOffice(path: string): Promise<FlushResult> {
  return flushers.get(path)?.() ?? Promise.resolve({ ok: true });
}

/** The person chose to leave without this file's last changes: its kept copy of them goes too. */
export function discardOffice(path: string): void {
  void discarders.get(path)?.();
}

/** Save every editor that may hold this file under any spelling (a linked folder, other capitals or slashes),
 *  before main copies what is on disk. Matched by name: saving a namesake too is harmless. */
export async function flushOfficeSpellings(path: string): Promise<FlushResult> {
  const name = (p: string) => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1).toLowerCase();
  const results = await Promise.all([...flushers].filter(([p]) => name(p) === name(path)).map(([, f]) => f()));
  return results.find((r) => !r.ok) ?? { ok: true };
}

// A quit refused for unsaved files (main/unsaved-quit.ts): show their list. Subscribed once per
// window; remote and phone have no such push.
let promptWatched = false;
export function watchUnsavedPrompt(): void {
  const office = typeof window === 'undefined' ? undefined : window.claude?.office;
  if (promptWatched || !office?.onUnsavedPrompt) return;
  promptWatched = true;
  office.onUnsavedPrompt((p) => {
    setAlerts({ ...alerts, quitRefused: { mode: p.mode === 'close' ? 'close' : 'quit', afterTeardown: p.afterTeardown === true, restartDropped: p.restartDropped === true, confirming: false } });
    // Each listed document is only waiting for autosave: save now, and the list empties itself.
    flushers.forEach((f) => void f().catch(() => null));
  });
  // The window is closing: every editor journals and starts its save, then tells main.
  office.onJournalRequest?.((id) => {
    void Promise.all([...journalers.values()].map((j) => j().catch(() => {}))).then(() => office.journalDone?.(id));
  });
}

// Edits kept for a file that changed outside Office: the strip shows Recover / Discard until the
// person answers (OfficeRecoverOffer).
let recoverOffers: ReadonlySet<string> = new Set();
const offerListeners = new Set<() => void>();
export function noteRecoverOffer(path: string, on: boolean): void {
  if (recoverOffers.has(path) === on) return;
  const next = new Set(recoverOffers);
  if (on) next.add(path); else next.delete(path);
  recoverOffers = next;
  offerListeners.forEach((l) => l());
}
export function useRecoverOffer(path: string | null): boolean {
  const get = () => (path ? recoverOffers.has(path) : false);
  return useSyncExternalStore((l) => { offerListeners.add(l); return () => { offerListeners.delete(l); }; }, get, get);
}

// Alerts that must show even with the Office page closed (OfficeAlerts).
//   closeFailed   a tab closed while the page was hidden could not save, so it came back
interface OfficeAlertsState {
    /** A quit was refused for unsaved files; `confirming` = the "Discard?" step is showing. */
  quitRefused: QuitRefused | null;
  closeFailed: string | null;
}
export interface QuitRefused { mode: 'quit' | 'close'; afterTeardown: boolean; restartDropped: boolean; confirming: boolean }
let alerts: OfficeAlertsState = { closeFailed: null, quitRefused: null };
const alertListeners = new Set<() => void>();
function setAlerts(next: OfficeAlertsState) { alerts = next; alertListeners.forEach((l) => l()); }
export function useOfficeAlerts(): OfficeAlertsState {
  return useSyncExternalStore((l) => { alertListeners.add(l); return () => { alertListeners.delete(l); }; }, () => alerts, () => alerts);
}
export function clearQuitRefused(): void { setAlerts({ ...alerts, quitRefused: null }); }
export function confirmDiscardForQuit(confirming: boolean): void {
  if (alerts.quitRefused) setAlerts({ ...alerts, quitRefused: { ...alerts.quitRefused, confirming } });
}
/** Photo-only (`shoot`): a refused quit — before teardown, after it (a restart), or at the
 *  discard step. The files are placed by the screen (UnsavedBeforeQuit's preview). */
export function previewQuitRefused(v: Partial<QuitRefused> = {}): void {
  setAlerts({ ...alerts, quitRefused: { mode: 'quit', afterTeardown: false, restartDropped: false, confirming: false, ...(alerts.quitRefused ?? {}), ...v } });
}
export function noteCloseFailedWhileHidden(path: string): void { setAlerts({ ...alerts, closeFailed: path }); }
export function clearCloseFailed(): void { setAlerts({ ...alerts, closeFailed: null }); }

/** The file's Office tab, if it has one (a closing tab still counts: its editor is mounted). */
export function officeDocFor(path: string): OpenDoc | null {
  return state.docs.find((d) => d.file.path === path) ?? null;
}

/** Open a file, or bring it forward (taking back a closing tab, so no second editor starts). A
 *  file edited in place is saved first; if that save fails it stays in place with its error. */
export function openDoc(file: OfficeFile): void {
  const holder = inlineHolders.get(file.path);
  if (holder) {
    void flushOffice(file.path).then((r) => {
      // The panel's editor cannot save: show it, with its reason and actions, rather than ignoring the click.
      if (!r.ok) { revealInline(file.path); return; }
      if (inlineHolders.get(file.path) === holder) holder();
      showDoc(file);
    });
    return;
  }
  showDoc(file);
}

function showDoc(file: OfficeFile): void {
  const existing = state.docs.find((d) => d.file.path === file.path);
  const docs = existing
    ? state.docs.map((d) => (d.file.path === file.path ? { ...d, asleep: false, closing: false } : d))
    : [...state.docs, { file, asleep: false }];
  set({ ...state, docs, active: file.path });
}

/** Save As wrote a copy Office can edit: open it in a new tab right after the original, in front
 *  (openDoc would add it at the far end). */
export function openCopyBeside(file: OfficeFile, originalPath: string): void {
  if (state.docs.some((d) => d.file.path === file.path)) { showDoc(file); return; }
  const docs = [...state.docs];
  const at = docs.findIndex((d) => d.file.path === originalPath);
  docs.splice(at < 0 ? docs.length : at + 1, 0, { file, asleep: false });
  set({ ...state, docs, active: file.path });
}

/** Choosing a sleeping tab wakes it: its editor opens again where it was. */
export function selectTab(id: string): void {
  set({ ...state, docs: state.docs.map((d) => (d.file.path === id ? { ...d, asleep: false } : d)), active: id });
}

/** The person closed the tab. It leaves the strip at once; its editor stays mounted, hidden,
 *  until it has saved (EditorFrame calls finishClose). */
export function closeDoc(path: string): void {
  // Not while its copy is being written: the copy switches this very tab.
  if (copyingPaths.has(path)) return;
  const shown = state.docs.filter((d) => !d.closing);
  const i = shown.findIndex((d) => d.file.path === path);
  if (i < 0) return;
  const rest = shown.filter((d) => d.file.path !== path);
  // Closing the front tab shows its neighbour, like a browser; the last one shows Home.
  const active = state.active !== path ? state.active : (rest[i] ?? rest[i - 1])?.file.path ?? HOME_TAB;
  // An asleep tab has no editor to save through: it goes at once.
  const doc = shown[i];
  const docs = doc.asleep
    ? state.docs.filter((d) => d.file.path !== path)
    : state.docs.map((d) => (d.file.path === path ? { ...d, closing: true } : d));
  set({ ...state, docs, active });
  if (doc.asleep) forgetSaveState(path);
}

/** The closing tab's save failed: it comes back, in front, where its error and actions show. */
export function cancelClose(path: string): void {
  if (!state.docs.some((d) => d.file.path === path && d.closing)) return;
  set({ ...state, docs: state.docs.map((d) => (d.file.path === path ? { ...d, closing: false } : d)), active: path });
}

/** "Save a copy…" landed: the tab now edits the copy, in the same place. */
export function replaceDoc(oldPath: string, file: OfficeFile): void {
  // (The copy is never already open: main refuses that target.)
  set({
    ...state,
    docs: state.docs.map((d) => (d.file.path === oldPath ? { file, asleep: false } : d)),
    active: state.active === oldPath ? file.path : state.active,
  });
  forgetSaveState(oldPath);
}

/** Where a file's tab sits right now, so it can be put back exactly (see putDocBack). */
export interface TabPlace { index: number; active: string; asleep: boolean }
export function tabPlace(path: string): TabPlace | null {
  const index = state.docs.findIndex((d) => d.file.path === path);
  return index < 0 ? null : { index, active: state.active, asleep: state.docs[index].asleep };
}

/** Put a tab back in its ORIGINAL spot after Rename closed it, without changing the front tab
 *  (openDoc would shuffle the strip and jump to it). No-op if it is already back. */
export function putDocBack(oldPath: string, file: OfficeFile, place: TabPlace): void {
  if (state.docs.some((d) => d.file.path === file.path)) return;
  const docs = [...state.docs];
  docs.splice(Math.min(place.index, docs.length), 0, { file, asleep: place.asleep });
  const wanted = place.active === oldPath ? file.path : place.active;
  set({ ...state, docs, active: wanted === HOME_TAB || docs.some((d) => d.file.path === wanted) ? wanted : HOME_TAB });
}

/** Resolves true once `path` has no tab at all, or false after `ms`. Rename must not start while
 *  main still counts the file as open. */
export function whenDocGone(path: string, ms = 8000): Promise<boolean> {
  if (!officeDocFor(path)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (v: boolean) => { clearTimeout(timer); listeners.delete(check); resolve(v); };
    const check = () => { if (!officeDocFor(path)) done(true); };
    const timer = setTimeout(() => done(false), ms);
    listeners.add(check);
  });
}

// One editor per real file. Tabs and panel editors are keyed by path, main by REAL path, so a link,
// other capitals or a Windows file panel's forward slashes would give two editors on one working
// copy. Main's token is the identity: the same token means the same file.
export interface TokenHolder {
  path: string;
  /** Set for a file panel's in-place editor: how to save what it holds. */
  panel?: { flush: () => Promise<FlushResult> };
  /** Its frame has gone. */
  gone?: boolean;
}
const tokenHolders = new Map<string, TokenHolder>();
/** A frame's open succeeded with `token`. Returns who already shows that document, or null. A
 *  panel editor in the way hands over at once (the caller saves and ends it, see EditorFrame); a
 *  tab keeps it and the caller gives way. */
export function claimOfficeToken(token: string, mine: TokenHolder): TokenHolder | null {
  const other = tokenHolders.get(token);
  // A frame that is neither a panel's nor on a tab holds nothing.
  if (!other || other === mine || (!other.panel && !officeDocFor(other.path))) { tokenHolders.set(token, mine); return null; }
  if (other.panel) tokenHolders.set(token, mine);
  return other;
}
export function releaseOfficeToken(token: string, mine: TokenHolder): void {
  if (tokenHolders.get(token) === mine) tokenHolders.delete(token);
}
/** The panel editor being taken over could not save: it keeps the document. */
export function returnOfficeToken(token: string, to: TokenHolder): void {
  tokenHolders.set(token, to);
}
/** Leave edit mode in the panel editor of `path`. */
export function endInline(path: string): void {
  inlineHolders.get(path)?.();
}
/** The tab `dupPath` turned out to be a file already open elsewhere: drop it (its editor never
 *  started, so nothing is unsaved). `keepPath` is the tab showing that file, brought forward as
 *  opening the same spelling twice would; null when a file panel keeps it. */
export function mergeDuplicateTab(dupPath: string, keepPath: string | null): void {
  set({
    ...state,
    docs: state.docs
      .filter((d) => d.file.path !== dupPath)
      .map((d) => (d.file.path === keepPath ? { ...d, asleep: false, closing: false } : d)),
    active: keepPath ?? (state.active === dupPath ? HOME_TAB : state.active),
  });
  forgetSaveState(dupPath);
}

/** The closing tab's editor has saved (or given up after 5 s): remove it for good. */
export function finishClose(path: string): void {
  if (!state.docs.some((d) => d.file.path === path && d.closing)) return;
  set({ ...state, docs: state.docs.filter((d) => d.file.path !== path) });
  forgetSaveState(path);
}

export function showVersions(file: OfficeFile | null): void {
  set({ ...state, versionsFor: file });
}

// A file was replaced (a restore, or a change outside Office): main pushes office:changed {path, token, outside?} and
// the holder decides whether to reopen. One subscription fanned out by token — the path may be a link.
type Reload = (outside: boolean, renewed: boolean) => void;
const reloaders = new Map<string, Set<Reload>>();
let changedSubscribed = false;
/** Run `reload` when main replaces the file behind `token`. Returns the unsubscribe. */
export function onDocumentReplaced(token: string, reload: Reload): () => void {
  const office = typeof window === 'undefined' ? undefined : window.claude?.office;
  if (!changedSubscribed && office?.onChanged) {
    changedSubscribed = true;
    office.onChanged((p) => {
      if (p?.copiedAs) {
        announce(`“${p.path.split(/[\\/]/).pop()}” changed on your computer while your phone was away, so your version was saved beside it as “${p.copiedAs}”.`, { untilClosed: true });
        return;
      }
      reloaders.get(p?.token)?.forEach((r) => r(p.outside === true, p.renewed === true));
    });
  }
  const group = reloaders.get(token) ?? new Set();
  group.add(reload);
  reloaders.set(token, group);
  return () => { group.delete(reload); if (group.size === 0 && reloaders.get(token) === group) reloaders.delete(token); };
}

// Comments on an open document go through its editor (main/office/office-comments.ts), fanned
// out by token like onDocumentReplaced.
const commentHandlers = new Map<string, (id: string, op: unknown) => void>();
let commentsSubscribed = false;
/** Run `handler` for main's comment requests to the document behind `token`. Returns the unsubscribe. */
export function onCommentsRequest(token: string, handler: (id: string, op: unknown) => void): () => void {
  const office = typeof window === 'undefined' ? undefined : window.claude?.office;
  if (!commentsSubscribed && office?.onCommentsRequest) {
    commentsSubscribed = true;
    office.onCommentsRequest((r) => {
      const h = r && typeof r.token === 'string' ? commentHandlers.get(r.token) : undefined;
      // No editor here for it (it just closed): main keeps the request and tries again.
      if (h) h(r.id, r.op); else office.commentsAnswer?.(r.id, { ok: false, error: 'editor-not-ready' }, r.token);
    });
  }
  commentHandlers.set(token, handler);
  return () => { if (commentHandlers.get(token) === handler) commentHandlers.delete(token); };
}

// Save state per file. Autosave is the only save, so the strip only reports it.
export interface OfficeSaveState {
  phase: 'saved' | 'unsaved' | 'saving' | 'failed';
  /** ISO time of the last successful save. */
  savedAt?: string;
  /** Main's own reason, for `failed` (already worded for a person — office-commands.ts). */
  message?: string;
  /** After "Save a copy…": the folder the copy went to (its name only, never a full path). */
  copiedTo?: string;
    /** After Save As / Export: where the separate file went (shown briefly), or why not. */
  note?: string;
  /** The note is a failure: it stays until dismissed or the next export or print (OfficeNote). */
  noteFailed?: boolean;
    /** A restore replaced the file under unsaved typing: only Save a copy… or Close without
   *  saving — a Retry would undo the restore. */
  keptAfterRestore?: boolean;
}

const SAVED: OfficeSaveState = { phase: 'saved' };
let saves: Record<string, OfficeSaveState> = {};
const saveListeners = new Set<() => void>();
function setSave(path: string, next: OfficeSaveState) {
  // A Save As note outlives the save states around it; only its timer or a new note replaces it.
  if (!('note' in next) && saves[path]?.note) next = { ...next, note: saves[path].note, noteFailed: saves[path].noteFailed };
  // An identical state tells nobody, or every keystroke's "modified" would redraw the readers.
  if (sameSave(saves[path], next)) return;
  saves = { ...saves, [path]: next };
  saveListeners.forEach((l) => l());
  syncUnsavedHold(path);
}
/** The same save state field for field (an absent field and an undefined one are the same). */
function sameSave(a: OfficeSaveState | undefined, b: OfficeSaveState): boolean {
  if (!a) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as Array<keyof OfficeSaveState>);
  for (const k of keys) if (a[k] !== b[k]) return false;
  return true;
}
function forgetSaveState(path: string) {
  if (!(path in saves)) return;
  const { [path]: _gone, ...rest } = saves;
  saves = rest;
  saveListeners.forEach((l) => l());
  syncUnsavedHold(path);
}
function subscribeSaves(l: () => void) { saveListeners.add(l); return () => { saveListeners.delete(l); }; }

export function saveStateFor(path: string): OfficeSaveState {
  return saves[path] ?? SAVED;
}
export function useSaveState(path: string | null): OfficeSaveState {
  const get = () => (path ? saveStateFor(path) : SAVED);
  return useSyncExternalStore(subscribeSaves, get, get);
}
export function markChanged(path: string): void {
  setSave(path, { phase: 'unsaved', savedAt: saves[path]?.savedAt });
}
/** "Save a copy…" landed: the changes are in the copy, and the file itself is left as it was. */
let copiedSeqNext = 0;
const copiedSeq: Record<string, number> = {};
export function markCopied(path: string, folder: string): void {
  // Numbered so an earlier note's timer cannot clear a later one with the same text. Never reset.
  const seq = (copiedSeq[path] = ++copiedSeqNext);
  setSave(path, { phase: 'saved', savedAt: saves[path]?.savedAt, copiedTo: folder });
  // The note goes after a few seconds, or with the next save state.
  setTimeout(() => { if (copiedSeq[path] === seq && saves[path]?.copiedTo === folder && saves[path]?.phase === 'saved') setSave(path, { phase: 'saved', savedAt: saves[path]?.savedAt }); }, COPIED_NOTE_MS);
}
const COPIED_NOTE_MS = 8_000;
/** Save As wrote (or failed) a separate file: say so; the document itself is not saved. A failure does not fade. */
const noteSeq: Record<string, number> = {};
export function markNote(path: string, note: string, opts: { failed?: boolean; stay?: boolean } = {}): void {
  // Numbered so an earlier note's timer cannot clear a later one.
  const seq = (noteSeq[path] = (noteSeq[path] ?? 0) + 1);
  setSave(path, { ...saveStateFor(path), note, noteFailed: opts.failed });
  // `stay`: news the person may not be looking for, so it must still be there when they look.
  if (!opts.failed && !opts.stay) setTimeout(() => { if (noteSeq[path] === seq) clearNote(path); }, COPIED_NOTE_MS);
}
export function clearNote(path: string): void {
  if (saves[path]?.note) setSave(path, { ...saves[path], note: undefined, noteFailed: undefined });
}
/** The editor says nothing is unsaved after all (see EditorFrame): back to the last save. */
export function markUnchanged(path: string): void {
  setSave(path, { phase: 'saved', savedAt: saves[path]?.savedAt });
}
export function markSaving(path: string): void {
  setSave(path, { phase: 'saving', savedAt: saves[path]?.savedAt });
}
export function markSaved(path: string): void {
  setSave(path, { phase: 'saved', savedAt: new Date().toISOString() });
}
export function markFailed(path: string, message: string, opts: { keptAfterRestore?: boolean } = {}): void {
    // While kept after a restore, no other failure may replace its message or bring Retry back.
  // (or bring Retry back) — only the person's choice clears it (markUnchanged / markCopied).
  if (saves[path]?.keptAfterRestore && !opts.keptAfterRestore) return;
  setSave(path, { phase: 'failed', savedAt: saves[path]?.savedAt, message, ...(opts.keptAfterRestore ? { keptAfterRestore: true } : {}) });
}

// "Save a copy…" in progress, per file. A store because the strip remounts its actions during a
// copy, and the tab must not close under it.
// the tab must not close under the copy.
let copyingPaths: ReadonlySet<string> = new Set();
const copyingListeners = new Set<() => void>();
export function noteCopying(path: string, on: boolean): void {
  if (copyingPaths.has(path) === on) return;
  const next = new Set(copyingPaths);
  if (on) next.add(path); else next.delete(path);
  copyingPaths = next;
  copyingListeners.forEach((l) => l());
}
export function useCopying(path: string | null): boolean {
  const get = () => (path ? copyingPaths.has(path) : false);
  return useSyncExternalStore((l) => { copyingListeners.add(l); return () => { copyingListeners.delete(l); }; }, get, get);
}

/** Workbench and screenshots only: lay out a given set of tabs at once. */
function setOfficeTabsForPreview(docs: OpenDoc[], active: string, versionsFor: OfficeFile | null = null): void {
  set({ docs, active, versionsFor });
}

/** Photo-only (`shoot`): three recent files open, the given one in front, the third asleep unless
 *  in front (an asleep document is not mounted, so could not be photographed). */
export async function previewOfficeTabs(front: number, withVersions = false): Promise<void> {
  commentsPreview = false;
  const recent = (await window.claude?.office?.status(null))?.recent ?? [];
  const docs = recent.slice(0, 3).map((file, i) => ({ file, asleep: i === 2 && front !== 2 }));
  const f = docs[front]?.file;
  setOfficeTabsForPreview(docs, f?.path ?? HOME_TAB, withVersions && f ? f : null);
}

// Photo-only (`shoot`): one document with Office's comments panel open.
let commentsPreview = false;
export function officeCommentsPreview(): boolean { return commentsPreview; }
export function previewOfficeComments(kind: 'document' | 'spreadsheet'): void {
  const name = kind === 'document' ? 'Launch brief.docx' : 'Q3 sales by rep.xlsx';
  const path = `/home/you/Projects/community-garden/${name}`;
  commentsPreview = true;
  setOfficeTabsForPreview([{ file: { path, name, kind, folder: 'community-garden', at: new Date().toISOString() }, asleep: false }], path);
}

/** Tests only: back to no documents and no save states. */
export function resetOfficeStoreForTests(): void {
  state = { docs: [], active: HOME_TAB, versionsFor: null };
  saves = {};
  inlineHolders.clear();
  flushers.clear();
  discarders.clear();
  journalers.clear();
  recoverOffers = new Set();
  unsavedHolds.forEach((release) => release());
  unsavedHolds.clear();
  inlineCopies.clear();
  inlineRevealers.clear();
  tokenHolders.clear();
  promptWatched = false;
  reloaders.clear();
  changedSubscribed = false;
  commentHandlers.clear();
  commentsSubscribed = false;
  copyingPaths = new Set();
  alerts = { closeFailed: null, quitRefused: null };
  listeners.forEach((l) => l());
  saveListeners.forEach((l) => l());
}
