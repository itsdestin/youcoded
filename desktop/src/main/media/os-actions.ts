// The computer's own file actions for made media (card 267 G3): the real ones behind MediaSupportDeps.os. Kept apart from wiring.ts so the
// media code and its tests never import electron.
import { BrowserWindow, dialog, shell } from 'electron';
import { openPathSafely } from '../safe-open';

export const mediaOsActions = {
  // WHY openPathSafely: a program or script type is shown in its folder instead of being run (the 2026-10-30 audit rule); a picture just opens.
  open: (file: string) => openPathSafely(file),
  reveal: (file: string) => { shell.showItemInFolder(file); },
  async pickSavePath(defaultName: string, parent?: unknown): Promise<string | undefined> {
    const win = parent ? BrowserWindow.fromWebContents(parent as Electron.WebContents) : null;
    const opts = { defaultPath: defaultName };
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    return r.canceled || !r.filePath ? undefined : r.filePath;
  },
};
