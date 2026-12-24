// live-window.ts — pick a window that is still open to attach a dialog to or act on.
//
// WHY: main keeps the FIRST window it ever made as "the main window" and never replaces it when that window closes.
// After a person closes window 1 and keeps working in a torn-off window 2, that reference points at a dead window and
// Electron throws "Object has been destroyed" when a picker or save dialog is attached to it. Every caller that used the
// stale reference now asks here instead: the window that sent the request first, then the first window if still open,
// then any open window.
import { BrowserWindow } from 'electron';

export function pickLiveWindow(sender?: unknown, main?: BrowserWindow | null): BrowserWindow | null {
  const alive = (w: BrowserWindow | null | undefined): w is BrowserWindow => !!w && !w.isDestroyed();
  const fromSender = sender ? BrowserWindow.fromWebContents(sender as Electron.WebContents) : null;
  if (alive(fromSender)) return fromSender;
  if (alive(main)) return main;
  return BrowserWindow.getAllWindows().find((w) => alive(w)) ?? null;
}

/** Raise a window the person asked for. focus() alone leaves a minimized one in the taskbar. */
export function bringForward(win: Pick<BrowserWindow, 'isMinimized' | 'restore' | 'show' | 'focus'>): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
