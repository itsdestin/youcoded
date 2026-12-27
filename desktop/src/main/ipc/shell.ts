// Opening things on the computer, its pickers and the clipboard. The computer's own windows only.
import fs from 'fs';
import path from 'path';
import { clipboard, dialog, nativeImage, shell, type BrowserWindow } from 'electron';
import { safeOpenExternal, openPathSafely } from '../safe-open';
import { IPC } from '../../shared/backend-contract';
import { runPictureAction } from '../picture-actions';
import { isWatchedOrigin } from './session';
import { privateTempDirOrFresh } from '../private-temp-dir';
import { pasteDir, ATTACHMENT_MAX_AGE_MS } from '../upload-store';
import { imageToPng } from '../png-encode';
import { defineChannel, type MainChannelDef, type MainChannelCtx } from './channel-def';
import { pickLiveWindow } from '../live-window';

let getMainWindow: () => BrowserWindow | null = () => null;
export function bindShell(deps: { getMainWindow: () => BrowserWindow | null }): void { getMainWindow = deps.getMainWindow; }
// The asking window, not getMainWindow(): window 1 may be closed, which makes the dialog throw.
export const parent = (ctx?: MainChannelCtx) => pickLiveWindow(ctx?.sender, getMainWindow()) as BrowserWindow;

let clipboardCleanupScheduled = false;
// The folder actually in use, so the hourly sweep cleans it and later pastes reuse it.
let clipboardActiveDir = pasteDir();

export async function cleanupClipboardTemp(): Promise<void> {
  try {
    const dir = clipboardActiveDir;
    const files = await fs.promises.readdir(dir);
    const now = Date.now();
    for (const file of files) {
      if (!file.startsWith('paste-')) continue;
      try {
        const stat = await fs.promises.stat(path.join(dir, file));
        if (now - stat.mtimeMs > ATTACHMENT_MAX_AGE_MS) await fs.promises.unlink(path.join(dir, file));
      } catch { /* a file that vanished is fine */ }
    }
  } catch { /* no folder yet */ }
}

export const shellChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.DIALOG_OPEN_FILE, kind: 'handle', desktopOnly: true,
    handler: async (_p, ctx) => {
      // NO `filters`, ever: Electron cannot default to All Files beside a category list (electron#43491, #19492).
      // Pinned by tests/window-requests.test.ts → "dialog:open-file attachment picker filters".
      const result = await dialog.showOpenDialog(parent(ctx), { properties: ['openFile', 'multiSelections'] });
      return result.canceled ? [] : result.filePaths;
    },
  }),

  // Custom notification sounds.
  defineChannel({
    name: IPC.DIALOG_OPEN_SOUND, kind: 'handle', desktopOnly: true,
    handler: async (_p, ctx) => {
      const result = await dialog.showOpenDialog(parent(ctx), {
        properties: ['openFile'],
        filters: [
          // AIFF is for Apple's system sounds; Chromium can't decode it, so sounds.ts parses it.
          { name: 'Audio Files', extensions: ['mp3', 'wav', 'ogg', 'opus', 'aac', 'm4a', 'flac', 'webm', 'aiff', 'aif', 'aifc'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
  }),

  defineChannel({
    name: IPC.DIALOG_OPEN_FOLDER, kind: 'handle', desktopOnly: true,
    handler: async (_p, ctx) => {
      const result = await dialog.showOpenDialog(parent(ctx), { properties: ['openDirectory'] });
      return result.canceled ? null : result.filePaths[0];
    },
  }),

  defineChannel({
    name: IPC.CLIPBOARD_SAVE_IMAGE, kind: 'handle', desktopOnly: true,
    handler: async () => {
      // clipboard.read() returns items by MIME type; PNG preferred.
      const items = await clipboard.read();
      const types = items.flatMap((item) => item.types.map((type) => ({ item, type })));
      const hit = types.find((t) => t.type === 'image/png') ?? types.find((t) => t.type.startsWith('image/'));
      if (!hit) return null;
      // getType's declared result also covers the non-image "bookmark" shape; an image/* type is always a Blob.
      const blob = (await hit.item.getType(hit.type)) as Blob;
      const bytes = Buffer.from(await blob.arrayBuffer());
      const img = nativeImage.createFromBuffer(bytes);
      if (img.isEmpty()) return null;
      // Not toPNG(), which freezes every window on a big picture. Redrawing a PNG refuses a damaged one and drops
      // hidden extras such as location.
      const png = await imageToPng(img);
      // Owner-only folder.
      const dir = await privateTempDirOrFresh(clipboardActiveDir);
      clipboardActiveDir = dir;
      if (!clipboardCleanupScheduled) {
        clipboardCleanupScheduled = true;
        void cleanupClipboardTemp(); // the folder outlives restarts, so last week's pictures go now
        setInterval(cleanupClipboardTemp, 3600_000);
      }
      const filePath = path.join(dir, `paste-${Date.now()}.png`);
      await fs.promises.writeFile(filePath, png, { mode: 0o600 });
      return filePath;
    },
  }),

  defineChannel({
    name: IPC.OPEN_CHANGELOG, kind: 'handle', desktopOnly: true,
    handler: async () => { await safeOpenExternal('https://github.com/itsdestin/youcoded/blob/master/CHANGELOG.md'); },
  }),

  // http/https only; any host, since the assistant hands out localhost dev-server links.
  defineChannel({
    name: IPC.OPEN_EXTERNAL, kind: 'handle', desktopOnly: true,
    handler: async ({ url }) => { if (typeof url === 'string' && /^https?:\/\//i.test(url)) await safeOpenExternal(url, { mailto: false }); },
  }),

  defineChannel({
    name: IPC.SHOW_ITEM_IN_FOLDER, kind: 'handle', desktopOnly: true,
    // WHY by ORIGIN, not by the window's selected tab: only a path a watched chat produced names a file on the other device. A
    // reveal from Settings, a project or a download, in the same window, is this device's own and must work.
    handler: async ({ filePath, originSessionId }) => { if (isWatchedOrigin(originSessionId)) return; if (typeof filePath === 'string' && filePath.length > 0) shell.showItemInFolder(filePath); },
  }),

  defineChannel({
    name: IPC.PICTURE_ACTION, kind: 'handle', desktopOnly: true,
    handler: async (payload, ctx) => runPictureAction(payload?.action, payload?.src, parent(ctx)),
  }),

  // '' on success. openPathSafely shows a program or script in its folder: a click on a file chip never runs one.
  defineChannel({
    name: IPC.OPEN_PATH, kind: 'handle', desktopOnly: true,
    handler: async ({ filePath, originSessionId }) => (isWatchedOrigin(originSessionId) ? 'That file is on another device.' : typeof filePath !== 'string' || filePath.length === 0 ? 'no path' : openPathSafely(filePath)),
  }),
];
