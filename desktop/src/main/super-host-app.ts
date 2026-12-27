// The Electron side of the super-host's background life: builds the real tray, notice, login entry and quiet update, and gives main.ts the two small
// answers it needs (keep running on close? start hidden?). The decisions are in super-host-background.ts and super-host-update.ts; this file only connects them to Electron.
import path from 'path';
import { app, Menu, Notification, Tray, nativeImage } from 'electron';
import { execFile } from 'child_process';
import { SuperHostBackground, clearQuietRestart, desktopExecQuote, linuxLoginItem, markQuietRestart, startsHidden, TRAY_WORDS, BACKGROUND_FLAG } from './super-host-background';
import { fileNightState, quietRestartAnswer, startQuietUpdate, type Plan } from './super-host-update';
import { onSuperHostRole, superHostRoleOn } from './mesh/super-host-role';
import { createRestartToUpdate, type RestartDeps } from './update-restart';
import { log } from './logger';
import { isTestCopy } from './test-copy';

let bg: SuperHostBackground | null = null;

/** For main.ts's window-all-closed handler. True = the app was kept running (the one-time notice is shown here); false = quit as always. */
export function holdOnAllWindowsClosed(): boolean {
  if (!bg || !bg.holdOnClose()) return false;
  void bg.onAllWindowsClosed();
  return true;
}

/** A super-host that stays running after its window closed: a second launch has to make one. */
export const runsWithoutWindow = (): boolean => !!bg?.holdOnClose();

/** For main.ts before the first window: a hidden start (the login entry's flag or a quiet-update restart), only when the role was saved on. */
let startedHidden = false;
export async function superHostStartsHidden(): Promise<boolean> {
  const userData = app.getPath('userData');
  startedHidden = await startsHidden({ argv: process.argv, userData, roleOn: await (await import('./mesh/config')).readSuperHostSetting(userData), now: Date.now() });
  return startedHidden;
}

/** Linux: is anything listening for tray icons? (the StatusNotifier service on the user's session bus). Unknown answers count as yes. */
function linuxTrayHost(): Promise<boolean> {
  return new Promise((resolve) => execFile('busctl', ['--user', 'list', '--no-legend'], { timeout: 5_000 }, (err, out) => resolve(err ? true : /org\.(kde|freedesktop)\.StatusNotifierWatcher/.test(out))));
}

export function startSuperHostApp(o: { restartDeps: RestartDeps; openWindow: () => void; replyRunning: () => boolean; moveInProgress: () => boolean }): void {
  const userData = app.getPath('userData');
  const iconPath = path.join(__dirname, '../../assets', process.platform === 'darwin' ? 'tray-macTemplate.png' : 'tray.png');
  const loginItem = process.platform === 'linux'
    // WHY the AppImage path when there is one: its mounted copy changes on every run
    ? linuxLoginItem({ configDir: process.env.XDG_CONFIG_HOME || path.join(process.env.HOME ?? '', '.config'), execLine: desktopExecQuote(process.env.APPIMAGE || process.execPath) })
    : { set: async (on: boolean) => { if (app.isPackaged && !isTestCopy()) app.setLoginItemSettings({ openAtLogin: on, args: [BACKGROUND_FLAG] }); } };
  bg = new SuperHostBackground({
    platform: process.platform, userData,
    makeTray: (menu) => {
      try {
        const t = new Tray(nativeImage.createFromPath(iconPath));
        t.setToolTip(TRAY_WORDS.tip);
        const m = Menu.buildFromTemplate([{ label: TRAY_WORDS.open, click: menu.open }, { type: 'separator' }, { label: TRAY_WORDS.quit, click: menu.quit }]);
        if (process.platform === 'linux') t.setContextMenu(m); else t.on('right-click', () => t.popUpContextMenu(m));
        t.on('click', menu.open);
        return { destroy: () => { if (!t.isDestroyed()) t.destroy(); } };
      } catch (cause) { log('WARN', 'SuperHost', 'tray-failed', { why: cause instanceof Error ? cause.message : 'unknown' }); return null; }
    },
    trayHostPresent: () => (process.platform === 'linux' ? linuxTrayHost() : Promise.resolve(true)),
    openWindow: o.openWindow,
    quitApp: () => app.quit(),
    showNotice: (title, body) => { try { if (Notification.isSupported()) new Notification({ title, body }).show(); } catch { /* benign: no notification service; the tray icon is still there */ } },
    loginItem,
    log: (what, f) => log('INFO', 'SuperHost', what, f),
  });
  app.on('before-quit', () => bg?.quitting());
  onSuperHostRole((on) => { void bg?.roleChanged(on); });
  // WHY roleFoundAtStart: a hidden start is undone (the window opens) when no tray icon could be made
  if (superHostRoleOn()) void bg.roleFoundAtStart(startedHidden);
  // the quiet update: the same "Restart to update", answered for the person (chats reopen after the restart), and the next start comes up without a window
  const quiet = createRestartToUpdate({ ...o.restartDeps, ask: quietRestartAnswer(() => o.replyRunning() || o.moveInProgress()) });
  startQuietUpdate({
    roleOn: superHostRoleOn, now: Date.now, anyReplyRunning: o.replyRunning, moveInProgress: o.moveInProgress,
    plan: async (): Promise<Plan> => {
      const { peekUpdateService } = await import('./update-service');
      const svc = peekUpdateService();
      // WHY the status first: with nothing downloaded planRestart answers 'interactive', which would read as "needs a person" every night. Only a finished download is worth planning.
      const st = svc?.getUpdateStatus();
      if (!svc || !st?.update_available || !st.downloaded) return 'nothing';
      const p = await svc.planRestart();
      if (p.kind === 'none') return 'nothing';
      return p.kind === 'exit-install' && !p.macPassword ? 'install' : 'needs-password';
    },
    restart: async () => {
      await markQuietRestart(userData, Date.now());
      // WHY the marker is taken back when the restart did not happen (review): a stale marker would hide the window of the person's next, manual launch within ten minutes
      let r: { restarting: boolean } = { restarting: false };
      try { r = await quiet(); } finally { if (!r.restarting) await clearQuietRestart(userData); }
      return r;
    },
    ...fileNightState(userData),
    log: (what, f) => log('INFO', 'SuperHost', what, f),
  });
}
