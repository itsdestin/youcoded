// This window's unsaved edits (open text file, parked draft, Office document, page data that cannot be saved). Main reads the
// names (`office:other-unsaved`) and refuses a quit or last-window close while any exist
// (main/unsaved-quit.ts): a beforeunload veto comes only after sessions are stopped, and a
// parked draft has no editor to veto anything.
import { useSyncExternalStore } from 'react';
import { reportFailure } from '../utils/report-failure';

/** A parked draft's Save result; `unknown` = can't tell whether the file changed. */
export type ParkedSaveResult = { ok: true } | { conflict: true; unknown?: boolean } | { needsConfirm: true } | { protected: true } | { error: string };
/** 'gone' is the only "no longer available" case; an error is the check failing. */
export type DraftFileStatus = 'editable' | 'gone' | 'protected' | { error: string };
/** force skips the changed-on-disk check; confirmed = yes to a settings file. */
export interface ParkedSaveOptions { force?: boolean; confirmed?: boolean }

export interface UnsavedEdit {
  /** Name only, never the folder: shown and sent to main. */
  name: string;
  /** Parked drafts only (no editor on screen). */
  parked?: { available(): Promise<DraftFileStatus>; save(o?: ParkedSaveOptions): Promise<ParkedSaveResult> };
  /** An editor still on screen that can save from the quit prompt; false = it needs an answer there first. */
  save?: () => Promise<boolean>;
  /** Page data that could not be saved (pages/page-saves.ts): nothing to save it to, so it can be copied. */
  copyData?: () => void;
  /** Office: go to the document (it has no Save button, so the quit prompt offers this instead). */
  review?(): void;
  /** Office: why it is not saved yet, kept current. */
  hint?: { subscribe(onChange: () => void): () => void; get(): string };
  /** Office's resolves once main dropped its recovery journal. */
  discard(): void | Promise<void>;
}

const holders = new Map<symbol, UnsavedEdit>();
let snapshot: UnsavedEdit[] = [];
let reported = '';
const listeners = new Set<() => void>();

function changed(): void {
  snapshot = [...holders.values()];
  listeners.forEach((l) => l());
  const names = snapshot.map((e) => e.name);
  const key = JSON.stringify(names);
  if (key === reported) return;
  reported = key;
  // Also runs without a window (tests).
  if (typeof window !== 'undefined') window.claude?.office?.setOtherUnsaved?.(names);
}

/** Hold until saved, discarded or restored; call the release. */
export function holdUnsavedEditor(edit: UnsavedEdit): () => void {
  const key = Symbol('unsaved-edit');
  // Discard releases at once: main is told to go ahead right after.
  holders.set(key, { ...edit, discard: () => { if (holders.delete(key)) changed(); return edit.discard(); } });
  changed();
  return () => { if (holders.delete(key)) changed(); };
}

/** The same list, outside a render. */
export function unsavedEditsNow(): readonly UnsavedEdit[] { return snapshot; }

export function useUnsavedEdits(): UnsavedEdit[] {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => snapshot, () => snapshot);
}

/** Discards only the edits the person saw listed; a newer one is kept. */
export function discardUnsaved(listed: readonly UnsavedEdit[]): Promise<void> {
  const current = new Set(holders.values());
  // A failure is only logged (at worst the file offers recovery again). Awaited so the quit
  // can't race an Office journal's removal.
  return Promise.all(listed.map((e) => (current.has(e) ? Promise.resolve(e.discard()).catch((cause: unknown) => reportFailure({ what: 'discard the unsaved changes to a file', cause, where: 'discardUnsaved', show: 'log-only' })) : undefined))).then(() => {});
}

export function resetUnsavedEditorsForTests(): void {
  holders.clear();
  snapshot = [];
  reported = '';
}
