// The Electron half of computer alerts (system-notifications.ts): draws them, knows which chat is in front, and
// opens a chat when its alert is clicked. Desktop only; the phone app has its own (StatusNotifier.kt).
import fs from 'fs';
import path from 'path';
import { app, BrowserWindow, Notification, webContents } from 'electron';
import { IPC } from '../shared/backend-contract';
import { atomicWrite } from './atomic-write';
import { bindAlerts } from './ipc/alerts';
import { log } from './logger';
import type { NativeRuntime } from './create-runtime';
import { SystemNotifications } from './system-notifications';

export interface DesktopAlertsDeps {
  userData: string;
  runtime: Pick<NativeRuntime, 'records' | 'replyAttention' | 'replyScreens'>;
  sessionManager: { getSession(id: string): { name: string } | undefined; on(event: 'session-exit', fn: (sessionId: string) => void): unknown };
  windows: { getOwner(sessionId: string): number | undefined; getLastFocusedMainId(): number | undefined; getKind(id: number): string | undefined };
  buddySession(): string | null;
  mainWindow(): BrowserWindow | null;
}

const shownWindow = (win: BrowserWindow | null | undefined): win is BrowserWindow => !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();

export function startDesktopAlerts(deps: DesktopAlertsDeps): void {
  const file = path.join(deps.userData, 'notification-settings.json');

  const onScreen = (sessionId: string): boolean => {
    // No focused window = the person is in another app.
    if (!BrowserWindow.getFocusedWindow()) return false;
    if (deps.buddySession() === sessionId) return true;
    return deps.runtime.replyAttention.screensShowing(sessionId).some((id) => {
      const wc = webContents.fromId(id);
      return !!wc && !wc.isDestroyed() && shownWindow(BrowserWindow.fromWebContents(wc));
    });
  };

  const open = (sessionId: string): void => {
    // A buddy window can own nothing the person can read: fall back to a main window.
    const owner = deps.windows.getOwner(sessionId);
    const id = owner !== undefined && deps.windows.getKind(owner) === 'main' ? owner : deps.windows.getLastFocusedMainId();
    const wc = id !== undefined ? webContents.fromId(id) : undefined;
    const main = deps.mainWindow();
    const win = (wc && !wc.isDestroyed() ? BrowserWindow.fromWebContents(wc) : null) ?? (main && !main.isDestroyed() ? main : null);
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    if (process.platform === 'darwin') app.focus({ steal: true });
    win.focus();
    win.webContents.send(IPC.SESSION_FOCUS_REQUEST, sessionId);
  };

  const alerts = new SystemNotifications({
    supported: () => Notification.isSupported(),
    show: (spec) => {
      // silent: the app's own chime is the sound, under its own volume and mute; never two sounds.
      const n = new Notification({ title: spec.title, body: spec.body, silent: true });
      n.on('click', () => spec.onClick());
      n.on('show', () => spec.onShown());
      n.on('failed', (_event, error) => {
        log('WARN', 'Alerts', 'The system did not show an alert', { error });
        spec.onFailed(error);
      });
      n.show();
      return { close: () => n.close() };
    },
    load: async () => JSON.parse(await fs.promises.readFile(file, 'utf8')),
    save: (prefs) => atomicWrite(file, JSON.stringify(prefs)),
    nameOf: (id) => { const s = deps.sessionManager.getSession(id); return s ? s.name || 'A chat' : null; },
    summary: (id) => deps.runtime.records.summary(id),
    onScreen,
    open,
  });

  void alerts.start();
  deps.runtime.records.addSummaryListener((id) => alerts.summaryChanged(id));
  deps.runtime.replyScreens.ended = (id, kind) => alerts.chatEvent(id, kind);
  deps.sessionManager.on('session-exit', (id) => alerts.forget(id));
  // Looking at a chat takes its alert down: by switching to it inside YouCoded, or by coming back to the app.
  deps.runtime.replyScreens.moved = () => alerts.recheck();
  // After a tick: a window coming to the front may not have reported what it shows yet.
  const looked = () => { setTimeout(() => alerts.recheck(), 250).unref?.(); };
  app.on('browser-window-focus', looked);
  bindAlerts(alerts);
  // An alert left in the system's list after quitting could not open anything.
  app.once('will-quit', () => alerts.stop());
}
