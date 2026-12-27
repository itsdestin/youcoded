// Builds one app window: main, detached peer, or buddy. Look, load, security and name only; who owns which session and
// what closing asks are wired by main.ts.
import { app, BrowserWindow, dialog } from 'electron';
import path from 'path';
import { VITE_DEV_PORT } from '../shared/ports';
import { BAR_SIZE, MASCOT_SIZE, CHAT_SIZE } from './buddy-bar-geometry';
import { loadDefaultAppIcon } from './app-icon';
import { wireWindowHangDiagnostics } from './crash-diagnostics';
import { excludeFromCapture } from './window-exclude-capture';
import { safeOpenExternal, secureAppWindow } from './window-hardening';
import { isAppPageUrl } from './app-navigation';
import { sealPageFrames } from './pages/page-frame-guard';
import { wireDevLoadRecovery } from './dev-load-recovery';
import { wireRendererRecovery } from './renderer-recovery';
import { log } from './logger';

// When this run of the app began: file drafts on disk from before it are offered again (draft-recovery.ts).
const RUN_STARTED = Date.now();

// Env override wins; otherwise from the port offset, so Vite and main agree without a second variable.
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || `http://localhost:${VITE_DEV_PORT}`;

// A dev instance names itself in the taskbar and Alt-Tab (run-dev.sh passes the label). Undefined in the built app.
const DEV_PROFILE = process.env.YOUCODED_PROFILE;
const DEV_LABEL = process.env.YOUCODED_DEV_LABEL?.trim();
const DEV_WINDOW_TITLE =
  DEV_LABEL ? `YouCoded - ${DEV_LABEL}`
  : DEV_PROFILE && DEV_PROFILE !== 'dev' ? `YouCoded Dev (${DEV_PROFILE})`
  : DEV_PROFILE ? 'YouCoded Dev'
  : undefined;

// A buddy window that is not moved by renaming keeps the page's own title, so nothing visibly changes.
const BUDDY_WINDOW_TITLE = 'YouCoded';

export interface AppWindowOptions {
  x?: number; y?: number; width?: number; height?: number; maximize?: boolean; inactive?: boolean; hidden?: boolean;
  buddy?: 'mascot' | 'chat' | 'bar'; buddyTitle?: string;
}

export interface AppWindowHooks {
  shuttingDown: () => boolean;
  /** End the sessions of a window that could not be restored and is about to be destroyed. */
  endWindowSessions: (webContentsId: number) => void;
}

export function buildAppWindow(opts: AppWindowOptions | undefined, hooks: AppWindowHooks): BrowserWindow {
  const icon = loadDefaultAppIcon(path.join(__dirname, '../../assets'));
  const isMac = process.platform === 'darwin';

  // Buddy "glass" is CSS: native acrylic/vibrancy fail on frameless windows (Electron #38466). These flags remove
  // every OS paint source that shows as a faint rectangle.
  const buddyExtras: Electron.BrowserWindowConstructorOptions = opts?.buddy
    ? {
        transparent: true,
        frame: false,
        resizable: false,
        alwaysOnTop: true,
        hasShadow: false,
        skipTaskbar: true,
        backgroundColor: '#00000000',
        thickFrame: false,
        roundedCorners: false,
        autoHideMenuBar: true,
        ...(isMac ? { type: 'panel' as const } : {}), // out of the Dock and Mission Control
      }
    : {};

  // Buddy sizes come from the positioning math, so window and placement cannot drift apart.
  const buddyDimensions: { width?: number; height?: number } = opts?.buddy === 'mascot'
    ? { width: MASCOT_SIZE.width, height: MASCOT_SIZE.height }
    : opts?.buddy === 'chat'
    ? { width: CHAT_SIZE.width, height: CHAT_SIZE.height }
    : opts?.buddy === 'bar'
    ? { width: BAR_SIZE.width, height: BAR_SIZE.height }
    : {};

  const win = new BrowserWindow({
    width: buddyDimensions.width ?? opts?.width ?? 1200,
    height: buddyDimensions.height ?? opts?.height ?? 800,
    // Below ~340px the top bar's controls overlap. Buddy windows size themselves.
    minWidth: opts?.buddy ? undefined : 340,
    x: opts?.x,
    y: opts?.y,
    icon,
    // On native-Wayland Linux a buddy's title is how it is positioned, and the KDE helper only watches a window that
    // has it at creation (shared/buddy-caption.ts).
    title: opts?.buddy ? (opts.buddyTitle ?? BUDDY_WINDOW_TITLE) : DEV_WINDOW_TITLE,
    titleBarStyle: opts?.buddy ? undefined : (isMac ? 'hiddenInset' as const : 'hidden' as const),
    // A live tear-off must not steal focus from the window being dragged from; buddies are shown by their manager.
    show: !opts?.inactive && !opts?.buddy && !opts?.hidden, // hidden: the super-host's start at login or after a quiet update (super-host-app.ts); the tray icon opens a window
    ...buddyExtras,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [`--yc-run-started=${RUN_STARTED}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // A hung window keeps doing background work, so nothing else would record it.
  wireWindowHangDiagnostics(win, opts?.buddy ? `buddy:${opts.buddy}` : 'main');

  if (opts?.buddy) {
    win.setAlwaysOnTop(true, 'screen-saver'); // the constructor only takes a boolean
    // Security and capture: keeps the floater out of screen shares, and lets "capture" photograph what is under it.
    excludeFromCapture(win);
  }

  // Order: block the page's title BEFORE setting ours, or index.html's <title> overwrites it.
  if (opts?.buddy) {
    win.on('page-title-updated', (e) => e.preventDefault());
    win.setTitle(opts.buddyTitle ?? BUDDY_WINDOW_TITLE);
  } else if (DEV_WINDOW_TITLE) {
    win.on('page-title-updated', (e) => e.preventDefault());
    win.setTitle(DEV_WINDOW_TITLE);
  }

  if (opts?.inactive) {
    win.webContents.once('did-finish-load', () => {
      if (win.isDestroyed()) return;
      // With show:false some Windows Electron versions lose the constructor x/y.
      if (opts.x != null && opts.y != null) win.setPosition(opts.x, opts.y);
      win.showInactive();
    });
  }

  // Security: only the app's own page may load here, because it gets the preload (app-navigation.ts).
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAppPageUrl(url, path.join(__dirname, '../renderer/index.html'), DEV_SERVER_URL)) event.preventDefault();
  });
  secureAppWindow(win, { devServerUrl: DEV_SERVER_URL, mainDir: __dirname, log }); // subframes skip will-navigate (window-hardening.ts)
  sealPageFrames(win.webContents); // WHY too: stricter than secureAppWindow's preview guard: a page frame never leaves its own document
  // Security: deny window.open(); safe http(s)/mailto go to the OS browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?:|mailto:)/i.test(url)) void safeOpenExternal(url).catch(() => {}); // benign: no handler for the scheme
    return { action: 'deny' as const };
  });
  // The IPC zoom handler is the only zoom path.
  void win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {}); // benign: pinch stays as it is

  if (opts?.maximize && !opts?.hidden) win.maximize(); // maximize() would show a hidden window

  const modeQuery = opts?.buddy ? `?mode=buddy-${opts.buddy}` : '';
  if (!app.isPackaged) {
    // YOUCODED_DEV_URL boots the main window into a path such as ?mode=workbench; buddies keep their own routing.
    const devUrlOverride = !opts?.buddy ? process.env.YOUCODED_DEV_URL : undefined;
    const devUrl = devUrlOverride || `${DEV_SERVER_URL}${modeQuery}`;
    void win.loadURL(devUrl).catch(() => {}); // benign: did-fail-load recovers
    wireDevLoadRecovery(win, devUrl);
  } else {
    const load = () => win.loadFile(path.join(__dirname, '../renderer/index.html'), {
      search: modeQuery ? modeQuery.slice(1) : undefined,
    });
    // A dead renderer is reloaded; the sessions and approvals live in this process and survive.
    if (!opts?.buddy) wireRendererRecovery(win, {
      load,
      shuttingDown: hooks.shuttingDown,
      offerRecovery: async () => {
        const result = await dialog.showMessageBox(win, {
          type: 'warning', buttons: ['Try again', 'Close window'], defaultId: 0, cancelId: 1,
          message: "This window couldn't be restored.",
          detail: 'Try restoring it again, or close this window. Closing the last window ends the app.',
          noLink: true,
        });
        if (result.response === 0) return true;
        if (!win.isDestroyed()) {
          // destroy() skips the close gate, so this window's sessions are ended first.
          hooks.endWindowSessions(win.webContents.id);
          win.destroy();
        }
        return false;
      },
    });
    void load().catch(() => {}); // benign: did-fail-load drives recovery
  }

  // The app menu is nulled, so dev builds open DevTools themselves, detached.
  if (!app.isPackaged) {
    win.webContents.on('did-finish-load', () => {
      if (!win.isDestroyed()) win.webContents.openDevTools({ mode: 'detach' });
    });
  }

  // Per window, so macOS traffic-light padding is right.
  win.on('enter-full-screen', () => {
    if (!win.isDestroyed()) win.webContents.send('window:fullscreen-changed', true);
  });
  win.on('leave-full-screen', () => {
    if (!win.isDestroyed()) win.webContents.send('window:fullscreen-changed', false);
  });

  return win;
}
