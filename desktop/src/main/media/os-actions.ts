// The real file actions for made media, apart from wiring.ts so media code and tests never import electron.
import { BrowserWindow, dialog, shell } from 'electron';
import { openPathSafely } from '../safe-open';

export const mediaOsActions = {
  // Security: openPathSafely shows programs and scripts in their folder instead of running them.
  open: (file: string) => openPathSafely(file),
  reveal: (file: string) => { shell.showItemInFolder(file); },
  async pickSavePath(defaultName: string, parent?: unknown): Promise<string | undefined> {
    const win = parent ? BrowserWindow.fromWebContents(parent as Electron.WebContents) : null;
    const opts = { defaultPath: defaultName };
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    return r.canceled || !r.filePath ? undefined : r.filePath;
  },
};
