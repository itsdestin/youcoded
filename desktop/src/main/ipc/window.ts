// window.ts — the computer's own window controls (window:minimize / maximize / close / set-traffic-light-pos / set-icon /
// get-id / get-directory / answer-close) and zoom (zoom:in / out / reset / get).
//
// Window controls are `desktopOnly`. Zoom is also driven by a paired remote browser: the computer's door zooms
// the main window, a phone's door the first open one. Answers the new percentage, or 100 with no window.
import { BrowserWindow } from 'electron';
import { IPC } from '../../shared/backend-contract';
import { applyThemeIcons } from '../theme-icon-swap';
import { pickLiveWindow } from '../live-window';
import { defineChannel, type MainChannelDef } from './channel-def';

/** What main hands over: the main window, the window list, and the close-request queue (the "welcome back" prompt). */
interface WindowDeps {
  getMainWindow(): BrowserWindow | null;
  getDirectory(): unknown;
  answerClose(answer: { requestId: string; close: boolean; reopen?: boolean }): void;
}
// Merged, not replaced: ipc-handlers.ts and main.ts each bind their own part.
const deps: Partial<WindowDeps> = {};
export function bindWindow(next: Partial<WindowDeps>): void { Object.assign(deps, next); }
// The first window may be closed while another stays open, so fall back to any live one.
const mainWindow = (sender?: unknown): BrowserWindow | null => pickLiveWindow(sender, deps.getMainWindow?.() ?? null);
/** The window that SENT a call (not the primary one), so window 2's caption buttons act on window 2. */
const senderWindow = (sender: unknown): BrowserWindow | null => BrowserWindow.fromWebContents(sender as Electron.WebContents);

// Zoom: each call returns the new zoom percentage for the overlay UI (Electron's zoom is a logarithmic scale).
const ZOOM_STEP = 0.5; // ~12% per step
const ZOOM_MIN = -3;   // ~50%
const ZOOM_MAX = 5;    // ~300%
const zoomLevelToPercent = (level: number): number => Math.round(Math.pow(1.2, level) * 100);
function zoomBy(delta: number | 'reset' | 'get', door: 'desktop' | 'remote', sender?: unknown): number {
  const win = door === 'remote' ? BrowserWindow.getAllWindows()[0] : mainWindow(sender);
  if (!win || win.isDestroyed()) return 100;
  const wc = win.webContents;
  if (delta === 'get') return zoomLevelToPercent(wc.getZoomLevel());
  if (delta === 'reset') { wc.setZoomLevel(0); return 100; }
  const next = delta > 0 ? Math.min(wc.getZoomLevel() + delta, ZOOM_MAX) : Math.max(wc.getZoomLevel() + delta, ZOOM_MIN);
  wc.setZoomLevel(next);
  return zoomLevelToPercent(next);
}

export const windowChannels: MainChannelDef[] = [
  // Window controls — used by the custom caption buttons on Windows/Linux.
  defineChannel({
    name: IPC.WINDOW_MINIMIZE, kind: 'handle', desktopOnly: true,
    handler: (_p, ctx) => { const win = senderWindow(ctx.sender); if (win && !win.isDestroyed()) win.minimize(); },
  }),
  defineChannel({
    name: IPC.WINDOW_MAXIMIZE, kind: 'handle', desktopOnly: true,
    handler: (_p, ctx) => { const win = senderWindow(ctx.sender); if (win && !win.isDestroyed()) { win.isMaximized() ? win.unmaximize() : win.maximize(); } },
  }),
  defineChannel({
    name: IPC.WINDOW_CLOSE, kind: 'handle', desktopOnly: true,
    handler: (_p, ctx) => { const win = senderWindow(ctx.sender); if (win && !win.isDestroyed()) win.close(); },
  }),
  // macOS only: floating chrome's rounded header would leave the default traffic lights over empty space.
  defineChannel({
    name: IPC.WINDOW_SET_TRAFFIC_LIGHT_POS, kind: 'handle', desktopOnly: true,
    handler: ({ pos }, ctx) => {
      if (process.platform !== 'darwin') return;
      const win = senderWindow(ctx.sender);
      if (!win || win.isDestroyed()) return;
      // Electron 28+: setWindowButtonPosition(null) resets to the platform default.
      (win as unknown as { setWindowButtonPosition: (p: Electron.Point | null) => void }).setWindowButtonPosition(pos ?? null);
    },
  }),
  // theme-icon-swap.ts applies it to window, taskbar, Dock and tray.
  defineChannel({
    name: IPC.WINDOW_SET_ICON, kind: 'handle', desktopOnly: true,
    handler: ({ icons }, ctx) => applyThemeIcons(mainWindow(ctx.sender), icons),
  }),

  // "Which window am I?" — used by SessionStrip to avoid treating its own directory entry as a remote session.
  defineChannel({ name: IPC.WINDOW_GET_ID, kind: 'handle', desktopOnly: true, handler: (_p, ctx) => ctx.sender?.id ?? -1 }),
  // Pulled on mount: the WINDOW_DIRECTORY_UPDATED push can fire before React subscribes.
  defineChannel({
    name: IPC.WINDOW_GET_DIRECTORY, kind: 'handle', desktopOnly: true,
    handler: () => { if (!deps.getDirectory) throw new Error('window list is not ready'); return deps.getDirectory(); },
  }),
  // Answer to window:close-request; the queue routes it by requestId.
  defineChannel({
    name: IPC.WINDOW_ANSWER_CLOSE, kind: 'handle', desktopOnly: true,
    handler: (answer) => {
      if (!answer || typeof answer.requestId !== 'string') return;
      deps.answerClose?.({ requestId: answer.requestId, close: !!answer.close, reopen: answer.reopen });
    },
  }),

  // Zoom — also answered for a paired phone (see the header).
  defineChannel({ name: IPC.ZOOM_IN, kind: 'handle', handler: (_p, ctx) => zoomBy(ZOOM_STEP, ctx.door, ctx.sender) }),
  defineChannel({ name: IPC.ZOOM_OUT, kind: 'handle', handler: (_p, ctx) => zoomBy(-ZOOM_STEP, ctx.door, ctx.sender) }),
  defineChannel({ name: IPC.ZOOM_RESET, kind: 'handle', handler: (_p, ctx) => zoomBy('reset', ctx.door, ctx.sender) }),
  defineChannel({ name: IPC.ZOOM_GET, kind: 'handle', handler: (_p, ctx) => zoomBy('get', ctx.door, ctx.sender) }),
];
