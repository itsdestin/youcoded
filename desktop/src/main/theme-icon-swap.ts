// The active theme's icons on the window, taskbar, Mac Dock and tray (window:set-icon, ipc/window.ts).
import { app, nativeImage, type BrowserWindow } from 'electron';
import os from 'os';
import path from 'path';
import { loadDefaultAppIcon, fitForMacDock, chooseDockIcon, hasLiquidGlass, type MacIconLook } from './app-icon';
import { readMacIconLook, watchMacIconLook } from './mac-icon-look';
import { setBuddyTrayTheme } from './buddy-tray';
import { applyWindowsTaskbarIcon } from './windows-taskbar-icon';
import type { ThemeIconSet } from '../shared/theme-icons';
import { SAFE_SLUG_RE } from './ipc/appearance';

// Each entry of the bundle is one of:
//   1. theme-asset://<slug>/<relative-path>  — a file in a community/user theme's asset dir
//      (resolved here and confined to that dir, so the renderer cannot read arbitrary files).
//   2. data:image/png;base64,<...> — an icon the renderer draws. Size-capped.
// null, or a file that fails to load, falls back to the app's own icon for that spot.
const ASSETS_DIR = path.join(__dirname, '../../assets');
const THEMES_DIR_FOR_ICON = path.join(os.homedir(), '.claude', 'wecoded-themes');
const MAX_DATA_ICON_BYTES = 1024 * 1024; // 1 MB — a 256px PNG is typically <100KB

/** The confined file path behind a theme-asset:// URL, or null. */
function themeAssetFile(url: unknown): string | null {
  if (typeof url !== 'string' || !url.startsWith('theme-asset://')) return null;
  try {
    const parsed = new URL(url);
    const slug = parsed.hostname;
    if (!SAFE_SLUG_RE.test(slug)) return null;
    const themeDir = path.join(THEMES_DIR_FOR_ICON, slug);
    const resolved = path.resolve(themeDir, decodeURIComponent(parsed.pathname.replace(/^\//, '')));
    return resolved.startsWith(themeDir + path.sep) ? resolved : null;
  } catch { return null; }
}
function loadIcon(url: unknown): Electron.NativeImage | null {
  try {
    const file = themeAssetFile(url);
    const img = file ? nativeImage.createFromPath(file)
      : typeof url === 'string' && url.startsWith('data:image/png;base64,') && url.length <= MAX_DATA_ICON_BYTES ? nativeImage.createFromDataURL(url)
      : null;
    return img && !img.isEmpty() ? img : null;
  } catch { return null; }
}

// The last bundle, so the Mac Dock can be re-chosen when the user changes their icon look.
let currentIcons: ThemeIconSet | null = null;
let watching = false;
/** Windows showing a theme's icon. A window is built with the app's own (app-window.ts), so setting that one again
 *  only re-reads and re-decodes the 1024 px file, which every launch did. */
const themed = new WeakSet<BrowserWindow>();
function applyMacDock(): void {
  if (process.platform !== 'darwin' || !app.dock) return;
  // Before macOS 26 there is no icon look, so the theme's icon always shows.
  const look: MacIconLook = hasLiquidGlass(os.release()) ? readMacIconLook() : 'default';
  const choice = chooseDockIcon(look, !!currentIcons, !!currentIcons?.macGlass);
  const img = choice === 'glass' ? loadIcon(currentIcons?.macGlass) ?? loadIcon(currentIcons?.app)
    : choice === 'app' ? loadIcon(currentIcons?.app) : null;
  // null (despite the typings) resets to the bundled icon; setting icon-mac.png would flatten
  // the Liquid Glass one.
  app.dock.setIcon(img ? fitForMacDock(img) : (null as unknown as Electron.NativeImage));
}

/** Put the theme's icons on the window, taskbar, Mac Dock and tray (null = the app's own). */
export function applyThemeIcons(mainWindow: BrowserWindow | null, icons: ThemeIconSet | null): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // Not at import: the look watcher hooks app events.
  if (!watching) { watching = true; watchMacIconLook(applyMacDock); }
  currentIcons = icons && typeof icons === 'object' && typeof icons.app === 'string' ? icons : null;
  // Windows gets the .ico: it has a sharp drawing per small size.
  const winIcon = (process.platform === 'win32' ? loadIcon(currentIcons?.windows) : null) ?? loadIcon(currentIcons?.app);
  if (winIcon) { themed.add(mainWindow); mainWindow.setIcon(winIcon); }
  else if (themed.delete(mainWindow)) mainWindow.setIcon(loadDefaultAppIcon(ASSETS_DIR));
  // The taskbar BUTTON follows the shortcut, not the window (windows-taskbar-icon.ts). Only a
  // loaded .ico is handed over; anything else puts the shortcuts back on the app's own icon.
  const winIco = process.platform === 'win32' && winIcon ? themeAssetFile(currentIcons?.windows) : null;
  void applyWindowsTaskbarIcon(mainWindow, winIco);
  applyMacDock();
  const trayIdle = themeAssetFile(currentIcons?.tray);
  setBuddyTrayTheme(trayIdle ? { idle: trayIdle, alert: themeAssetFile(currentIcons?.trayAlert) ?? undefined } : null);
}
