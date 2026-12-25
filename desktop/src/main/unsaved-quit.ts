// Refuses a quit or window close while a responding window holds unsaved edits (renderer
// state/unsaved-editors.ts). Main must know up front: an unload veto arrives only after teardown, and a parked
// draft has none. The channel names keep an `office` prefix.
import path from 'node:path';
import { BrowserWindow, app } from 'electron';
import { officeIpc } from './ipc/office';
import { isUnresponsive } from './crash-diagnostics';

export const OFFICE_UNSAVED_PROMPT = 'office:unsaved-prompt';
export const OFFICE_OTHER_UNSAVED = 'office:other-unsaved';
export const OFFICE_PROCEED = 'office:proceed';
export const OFFICE_DISMISS = 'office:dismiss';

interface UnsavedIpc {
  on(channel: string, l: (e: unknown, ...args: unknown[]) => void): unknown;
}
interface PromptWindow {
  webContents: { id: number; send(channel: string, ...args: unknown[]): void; isDestroyed(): boolean };
  isDestroyed(): boolean;
  close(): void;
  focus?(): void;
}

const unsaved = new Map<number, string[]>(); // window → file names (never folders)
interface ReportingSender {
  id: number;
  once?(event: 'destroyed', l: () => void): unknown;
  on?(event: 'did-start-navigation', l: (d: { isMainFrame?: boolean; isSameDocument?: boolean }) => void): unknown;
  on?(event: 'render-process-gone', l: () => void): unknown;
}
const watchedSenders = new Set<number>();
/** Call once at startup: records each window's "unsaved edits" state. */
export function watchUnsavedEdits(ipc: UnsavedIpc = officeIpc): void {
  ipc.on(OFFICE_OTHER_UNSAVED, (e: unknown, names: unknown) => {
    const s = (e as { sender?: ReportingSender } | null)?.sender;
    if (!s || typeof s.id !== 'number') return;
    const id = s.id;
    // Names only, whatever arrives: a path's folders are cut off (they are logged, never shown).
    const list = Array.isArray(names) ? names.filter((n): n is string => typeof n === 'string').map((n) => path.basename(n)) : names === true ? ['a file'] : [];
    if (list.length > 0) unsaved.set(id, list); else unsaved.delete(id);
    if (watchedSenders.has(id)) return;
    watchedSenders.add(id);
    s.once?.('destroyed', () => { unsaved.delete(id); watchedSenders.delete(id); });
    s.on?.('did-start-navigation', (d) => { if (d?.isMainFrame && !d.isSameDocument) unsaved.delete(id); });
    // A crashed page has lost its editor (and its edits) already: it cannot hold a quit.
    s.on?.('render-process-gone', () => { unsaved.delete(id); });
  });
}

/**
 * Refuses the quit in a window with unsaved edits and shows its list; returns whether it refused.
 * `afterTeardown`/`restartDropped` change the prompt's words. A hung window is skipped: it could block forever.
 */
export function refuseQuitForUnsaved(
  windows: PromptWindow[] = BrowserWindow.getAllWindows() as unknown as PromptWindow[],
  hung: (w: PromptWindow) => boolean = (w) => isUnresponsive(w as unknown as BrowserWindow),
  opts: { afterTeardown?: boolean; restartDropped?: boolean; ipc?: UnsavedIpc; act?: () => void } = {},
): boolean {
  const editing = windows.find((w) => !w.isDestroyed() && unsaved.has(w.webContents.id) && !hung(w));
  if (!editing) return false;
  return refuseIn(editing, 'quit', opts.act ?? (() => app.quit()), opts);
}

/** The same for one window's close. Every window, not only the last: a parked draft has no unload veto. */
export function refuseCloseForUnsaved(
  win: PromptWindow,
  opts: { ipc?: UnsavedIpc; hung?: (w: PromptWindow) => boolean } = {},
): boolean {
  if (win.isDestroyed() || !unsaved.has(win.webContents.id)) return false;
  // A hung window must reach the close gate's "close it anyway?" question.
  if ((opts.hung ?? ((w: PromptWindow) => isUnresponsive(w as unknown as BrowserWindow)))(win)) return false;
  return refuseIn(win, 'close', () => { if (!win.isDestroyed()) win.close(); }, { ipc: opts.ipc });
}

// What "Discard and quit/close" goes ahead with, by the webContents id of the window showing it.
const held = new Map<number, () => void>();
const proceedListening = new WeakSet<object>();
function listenForProceed(ipc: UnsavedIpc): void {
  if (proceedListening.has(ipc)) return;
  proceedListening.add(ipc);
  // The prompt was dismissed: its held quit/close must not fire on a later proceed.
  ipc.on(OFFICE_DISMISS, (e: unknown) => {
    const id = (e as { sender?: { id?: unknown } } | null)?.sender?.id;
    if (typeof id === 'number') held.delete(id);
  });
  ipc.on(OFFICE_PROCEED, (e: unknown) => {
    const id = (e as { sender?: { id?: unknown } } | null)?.sender?.id;
    const act = typeof id === 'number' ? held.get(id) : undefined;
    if (!act || typeof id !== 'number') return;
    held.delete(id);
    act();
  });
}

function refuseIn(w: PromptWindow, mode: 'quit' | 'close', act: () => void, opts: { afterTeardown?: boolean; restartDropped?: boolean; ipc?: UnsavedIpc }): boolean {
  listenForProceed(opts.ipc ?? officeIpc);
  held.set(w.webContents.id, act);
  w.focus?.();
  if (!w.webContents.isDestroyed()) {
    w.webContents.send(OFFICE_UNSAVED_PROMPT, { mode, afterTeardown: opts.afterTeardown === true, restartDropped: opts.restartDropped === true });
  }
  return true;
}
