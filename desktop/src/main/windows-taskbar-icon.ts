// Theme icon on the Windows taskbar button. Windows draws it from the Start-menu shortcut (same
// AppUserModelID), not setIcon(): rewrite our shortcuts, then flip the id so an unpinned button rebuilds.
// A pinned button updates only at the next sign-in or re-pin (accepted over restarting Explorer).
import { app, shell, type BrowserWindow } from 'electron';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { isTestCopy, TEST_COPY_APP_ID } from './test-copy';

const AUMID = isTestCopy() ? TEST_COPY_APP_ID : 'com.youcoded.desktop';
const ICON_DIR_NAME = 'taskbar-icons';

/** Named by content hash: Windows caches shortcut icons by path, so a reused name shows the old picture. */
export function taskbarIconName(bytes: Buffer): string {
  return `theme-${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.ico`;
}

/** True when a shortcut launches this very app (so we never touch anyone else's shortcuts). */
export function isOurShortcut(target: string | undefined, exe: string): boolean {
  return !!target && path.normalize(target).toLowerCase() === path.normalize(exe).toLowerCase();
}

async function ourShortcuts(): Promise<{ file: string; pinned: boolean }[]> {
  const appData = app.getPath('appData');
  const exe = process.execPath;
  const out: { file: string; pinned: boolean }[] = [];
  const consider = (file: string, pinned: boolean) => {
    try { if (isOurShortcut(shell.readShortcutLink(file).target, exe)) out.push({ file, pinned }); } catch { /* not a shortcut, or gone */ }
  };
  consider(path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'YouCoded.lnk'), false);
  consider(path.join(app.getPath('desktop'), 'YouCoded.lnk'), false);
  const pinDir = path.join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar');
  try {
    for (const f of await fs.promises.readdir(pinDir)) if (f.toLowerCase().endsWith('.lnk')) consider(path.join(pinDir, f), true);
  } catch { /* no pins folder */ }
  return out;
}

let pending: Promise<void> = Promise.resolve();

/** Point YouCoded's shortcuts at `icoFile` (a theme's .ico) or, with null, back at the app's own
 *  icon; then, if YouCoded isn't pinned, rebuild the taskbar button so the change shows now.
 *  Calls are queued so quick theme flips never interleave. Never throws. */
export function applyWindowsTaskbarIcon(win: BrowserWindow, icoFile: string | null): Promise<void> {
  if (process.platform !== 'win32') return Promise.resolve();
  pending = pending.then(() => apply(win, icoFile)).catch(() => {});
  return pending;
}

async function apply(win: BrowserWindow, icoFile: string | null): Promise<void> {
  const shortcuts = await ourShortcuts();
  if (shortcuts.length === 0) return; // a dev run or a portable copy: no shortcut drives the button
  const dir = path.join(app.getPath('userData'), ICON_DIR_NAME);
  let icon = process.execPath; // the app's own icon, embedded in the .exe
  if (icoFile) {
    const bytes = await fs.promises.readFile(icoFile);
    await fs.promises.mkdir(dir, { recursive: true });
    icon = path.join(dir, taskbarIconName(bytes));
    await fs.promises.writeFile(icon, bytes, { flag: 'wx' }).catch(() => {}); // 'wx': already there → keep it
  }
  let changed = false;
  for (const { file } of shortcuts) {
    const current = shell.readShortcutLink(file);
    if (current.icon && path.normalize(current.icon).toLowerCase() === path.normalize(icon).toLowerCase()) continue;
    // 'update' keeps everything else on the shortcut, including the AppUserModelID that ties it to the app.
    if (shell.writeShortcutLink(file, 'update', { ...current, icon, iconIndex: 0 })) changed = true;
  }
  // Only the current picture is kept, so theme flips don't pile up icon files.
  try {
    for (const f of await fs.promises.readdir(dir)) {
      if (path.join(dir, f) !== icon) await fs.promises.rm(path.join(dir, f), { force: true });
    }
  } catch { /* no folder yet */ }
  if (!changed || shortcuts.some((s) => s.pinned) || win.isDestroyed()) return;
  win.setAppDetails({ appId: `${AUMID}.refresh` });
  await new Promise((r) => setTimeout(r, 400));
  if (!win.isDestroyed()) win.setAppDetails({ appId: AUMID });
}
