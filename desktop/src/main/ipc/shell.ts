// shell.ts — opening things on the computer and its pickers: shell:open-changelog / open-external / show-item-in-folder /
// open-path, dialog:open-file / open-sound / open-folder, and clipboard:save-image. The computer's own windows only.
//
// WHY (2026-10-01 one-core R3-8): each was an ipcMain handler in ipc-handlers.ts. None was ever bridged to a phone (a
// phone cannot open a window, a picker or the clipboard on the computer), so the table refuses them for a phone with the
// "not available over remote access" answer the old default gave. The bodies are moved as they were.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { clipboard, dialog, nativeImage, shell, type BrowserWindow } from 'electron';
import { safeOpenExternal, openPathSafely } from '../safe-open';
import { IPC } from '../../shared/backend-contract';
import { runPictureAction, sniffPictureType } from '../picture-actions';
import { privateTempDirOrFresh } from '../private-temp-dir';
import { imageToPng } from '../png-encode';
import { defineChannel, type MainChannelDef, type MainChannelCtx } from './channel-def';
import { pickLiveWindow } from '../live-window';

/** The picker dialogs sit on the main window, which main builds. */
let getMainWindow: () => BrowserWindow | null = () => null;
export function bindShell(deps: { getMainWindow: () => BrowserWindow | null }): void { getMainWindow = deps.getMainWindow; }
// Electron's typings want a window; the old handlers passed the (possibly absent) main window straight through.
// WHY the asking window, not getMainWindow(): window 1 may be closed (a dead object that makes the dialog throw), and a
// picker should open over the window the person clicked in.
const parent = (ctx?: MainChannelCtx) => pickLiveWindow(ctx?.sender, getMainWindow()) as BrowserWindow;

// Pasted images are written here and swept by an hourly timer once a paste has happened.
const CLIPBOARD_MAX_AGE_MS = 60 * 60 * 1000;
const clipboardTmpDir = path.join(os.tmpdir(), 'claude-desktop-attachments');
let clipboardCleanupScheduled = false;
// WHY: when the usual folder is taken by someone else, pastes go to a fresh folder. Remember it so the hourly
// sweep cleans it too and later pastes reuse it instead of making a new folder every time.
let clipboardActiveDir = clipboardTmpDir;

export async function cleanupClipboardTemp(): Promise<void> {
  try {
    const dir = clipboardActiveDir;
    const files = await fs.promises.readdir(dir);
    const now = Date.now();
    for (const file of files) {
      if (!file.startsWith('paste-')) continue;
      try {
        const stat = await fs.promises.stat(path.join(dir, file));
        if (now - stat.mtimeMs > CLIPBOARD_MAX_AGE_MS) await fs.promises.unlink(path.join(dir, file));
      } catch { /* a file that vanished is fine */ }
    }
  } catch { /* no folder yet */ }
}

export const shellChannels: MainChannelDef[] = [
  // File picker dialog (attachment paperclip).
  defineChannel({
    name: IPC.DIALOG_OPEN_FILE, kind: 'handle', desktopOnly: true,
    handler: async (_p, ctx) => {
      // NO `filters` on purpose — do NOT re-add a filter list here. Destin's ask is "default to all files, on all
      // platforms", and Electron's dialog API cannot deliver an All-Files DEFAULT alongside a category dropdown:
      //   - Linux: a live D-Bus capture of org.freedesktop.portal.FileChooser.OpenFile (KDE Plasma, 2026-08-12) showed
      //     Electron strips the wildcard filter (file_dialog_linux.cc GetFilterInfo() keeps only include_all_files,
      //     hardcodes file_type_index=0), Chromium re-appends "*.*" LAST and emits no current_filter key — so the portal
      //     selects the first listed filter (Images), and app-side ordering can never win. electron#43491, closed
      //     not-planned. A lone All-Files filter is no fix either: '*' serializes as the glob '*.*', which excludes
      //     extensionless files like Makefile.
      //   - Windows: same rule by design — the dialog "picks the first filter as default, except the All Files one".
      //     electron#19492, closed not-planned.
      //   - macOS: filters are a selection allowlist, not a dropdown default, so a list adds nothing once All Files is present.
      // If a category dropdown is ever wanted, that means an upstream Electron patch or an in-app picker — not a filters
      // array. Pinned by tests/ipc-handlers.test.ts → "dialog:open-file attachment picker filters".
      const result = await dialog.showOpenDialog(parent(ctx), { properties: ['openFile', 'multiSelections'] });
      return result.canceled ? [] : result.filePaths;
    },
  }),

  // Sound file picker dialog — for custom notification sounds.
  defineChannel({
    name: IPC.DIALOG_OPEN_SOUND, kind: 'handle', desktopOnly: true,
    handler: async (_p, ctx) => {
      const result = await dialog.showOpenDialog(parent(ctx), {
        properties: ['openFile'],
        filters: [
          // AIFF/AIF/AIFC covers Apple system sounds in /System/Library/Sounds/. Chromium can't decode AIFF natively;
          // sounds.ts has a JS AIFF parser for it.
          { name: 'Audio Files', extensions: ['mp3', 'wav', 'ogg', 'opus', 'aac', 'm4a', 'flac', 'webm', 'aiff', 'aif', 'aifc'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
  }),

  // Folder picker dialog.
  defineChannel({
    name: IPC.DIALOG_OPEN_FOLDER, kind: 'handle', desktopOnly: true,
    handler: async (_p, ctx) => {
      const result = await dialog.showOpenDialog(parent(ctx), { properties: ['openDirectory'] });
      return result.canceled ? null : result.filePaths[0];
    },
  }),

  // Save the clipboard image to a temp file (async I/O, cleanup on a timer).
  defineChannel({
    name: IPC.CLIPBOARD_SAVE_IMAGE, kind: 'handle', desktopOnly: true,
    handler: async () => {
      // WHY: Electron 44 removed the synchronous clipboard.readImage(); clipboard.read() is now an
      // async W3C-style call that returns items keyed by MIME type. Take the first image/* entry
      // (PNG preferred) and let nativeImage normalise whatever format the source app used to PNG,
      // so the file we hand back is still the same paste-<ts>.png as before.
      const items = await clipboard.read();
      const types = items.flatMap((item) => item.types.map((type) => ({ item, type })));
      const hit = types.find((t) => t.type === 'image/png') ?? types.find((t) => t.type.startsWith('image/'));
      if (!hit) return null;
      // getType's declared result also covers the non-image "bookmark" shape; an image/* type is always a Blob.
      const blob = (await hit.item.getType(hit.type)) as Blob;
      const bytes = Buffer.from(await blob.arrayBuffer());
      // WHY a PNG is saved exactly as it came (card #378): almost every paste already is one, and unpacking and re-compressing it
      // froze every window for ~0.6 s on a full-screen picture. Any other format is still turned into PNG, in the background.
      let png: Buffer = bytes;
      if (sniffPictureType(bytes)?.type !== 'image/png') {
        const img = nativeImage.createFromBuffer(bytes);
        if (img.isEmpty()) return null;
        png = await imageToPng(img);
      }
      // Owner-only folder; if someone else already owns the usual name, a fresh unpredictable one is used.
      const pasteDir = await privateTempDirOrFresh(clipboardActiveDir);
      clipboardActiveDir = pasteDir;
      if (!clipboardCleanupScheduled) {
        clipboardCleanupScheduled = true;
        setInterval(cleanupClipboardTemp, 3600_000);
      }
      const filePath = path.join(pasteDir, `paste-${Date.now()}.png`);
      await fs.promises.writeFile(filePath, png, { mode: 0o600 });
      return filePath;
    },
  }),

  // Open the YouCoded CHANGELOG on GitHub in the default browser.
  defineChannel({
    name: IPC.OPEN_CHANGELOG, kind: 'handle', desktopOnly: true,
    handler: async () => { await safeOpenExternal('https://github.com/itsdestin/youcoded/blob/master/CHANGELOG.md'); },
  }),

  // Open any URL in the default browser (allowlisted to http/https — the scheme is the boundary; any HOST is fine, because
  // the model legitimately hands the user localhost/LAN dev-server links via SendUserLink and the user clicks them
  // explicitly. Never file:, javascript:, etc.
  defineChannel({
    name: IPC.OPEN_EXTERNAL, kind: 'handle', desktopOnly: true,
    handler: async ({ url }) => { if (typeof url === 'string' && /^https?:\/\//i.test(url)) await safeOpenExternal(url, { mailto: false }); },
  }),

  // Reveal a local file in the OS file manager (the artifact panel's "Reveal in folder"). No-op for empty / non-string paths.
  defineChannel({
    name: IPC.SHOW_ITEM_IN_FOLDER, kind: 'handle', desktopOnly: true,
    handler: async ({ filePath }) => { if (typeof filePath === 'string' && filePath.length > 0) shell.showItemInFolder(filePath); },
  }),

  // Copy or save a picture from a chat (card #143 a). desktopOnly: it uses the computer's clipboard and save window.
  defineChannel({
    name: IPC.PICTURE_ACTION, kind: 'handle', desktopOnly: true,
    handler: async (payload, ctx) => runPictureAction(payload?.action, payload?.src, parent(ctx)),
  }),

  // Open a local file with the OS default app (HTML to browser, .docx to Word, ...). Resolves with '' on success or an
  // error string on failure. WHY openPathSafely (audit F2): a program or script type is shown in its folder instead of being
  // run — one click on a file chip must never start a program. Same '' result, so no error appears.
  defineChannel({
    name: IPC.OPEN_PATH, kind: 'handle', desktopOnly: true,
    handler: async ({ filePath }) => (typeof filePath !== 'string' || filePath.length === 0 ? 'no path' : openPathSafely(filePath)),
  }),
];
