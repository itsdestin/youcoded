// The buddy's "taskbar icon" style (tray / menu bar) instead of the floating mascot window.
// Separate from BuddyWindowManager so the manager is testable without Electron's Tray.
import path from 'path';
import { Menu, Tray, nativeImage, type NativeImage } from 'electron';
import type { Rect } from '../shared/buddy-geometry';

export interface BuddyTrayHandlers {
  onToggleChat(): void;
  onSwitchToFloating(): void;
  onHide(): void;
}

export interface BuddyTrayHandle {
  setAttention(needed: boolean): void;
  /** Where the icon is on screen, or null where the OS won't say (Linux). */
  bounds(): Rect | null;
  destroy(): void;
}

// The theme's tray pictures (file paths), or null for the app's own. Kept here because a tray
// can be created long after the theme was applied.
let themeTray: { idle: string; alert?: string } | null = null;
const liveTrays = new Set<() => void>();

/** No effect on macOS: its menu-bar icon stays one colour so the OS can tint it. */
export function setBuddyTrayTheme(paths: { idle: string; alert?: string } | null): void {
  themeTray = paths;
  for (const refresh of liveTrays) refresh();
}

export function createBuddyTray(assetsDir: string, handlers: BuddyTrayHandlers): BuddyTrayHandle {
  const isMac = process.platform === 'darwin';
  // A file name ending "Template" makes a macOS template image (tinted to match the menu bar).
  const bundled = (name: string): NativeImage =>
    nativeImage.createFromPath(path.join(assetsDir, `${name}${isMac ? '-macTemplate' : ''}.png`));
  // A theme picture that fails to load falls back to the app's own, never to an empty tray.
  const themed = (file: string | undefined, fallback: NativeImage): NativeImage => {
    if (!file) return fallback;
    const img = nativeImage.createFromPath(file);
    return img.isEmpty() ? fallback : img;
  };
  const baseIdle = bundled('tray'), baseAlert = bundled('tray-alert');
  let idle = baseIdle, alert = baseAlert;
  const pickThemed = () => {
    if (isMac) return;
    idle = themed(themeTray?.idle, baseIdle);
    // A theme with no alert picture keeps the default red-dot icon rather than losing the dot.
    alert = themed(themeTray?.alert, baseAlert);
  };
  pickThemed();

  const tray = new Tray(idle);
  tray.setToolTip('YouCoded buddy');
  tray.on('click', () => handlers.onToggleChat());

  const menu = Menu.buildFromTemplate([
    { label: 'Open chat', click: () => handlers.onToggleChat() },
    { label: 'Switch to floating buddy', click: () => handlers.onSwitchToFloating() },
    { type: 'separator' },
    { label: 'Hide buddy', click: () => handlers.onHide() },
  ]);
  // setContextMenu on macOS also opens on left-click, so Windows/macOS pop it on 'right-click'.
  // Linux emits no 'right-click', so there the menu must be attached.
  if (process.platform === 'linux') tray.setContextMenu(menu);
  else tray.on('right-click', () => tray.popUpContextMenu(menu));

  let attention = false;
  const refresh = () => {
    if (tray.isDestroyed()) return;
    pickThemed();
    tray.setImage(attention ? alert : idle);
  };
  liveTrays.add(refresh);
  return {
    setAttention(needed) {
      if (needed === attention || tray.isDestroyed()) return;
      attention = needed;
      tray.setImage(needed ? alert : idle);
    },
    bounds() {
      if (tray.isDestroyed()) return null;
      // Linux returns an all-zero rect — treat that as "unknown".
      const b = tray.getBounds();
      return b.width > 0 && b.height > 0 ? b : null;
    },
    destroy() {
      liveTrays.delete(refresh);
      if (!tray.isDestroyed()) tray.destroy();
    },
  };
}
