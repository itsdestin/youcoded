// files.ts — fs:read-head, the picker's fs:places / fs:list / fs:search (main/computer-files.ts), file:upload,
// fs:find-files and fs:save-pasted-text.
//
// fs:read-head: cap and deny list live in main/fs-read-head.ts + shared/read-head.ts.
// file:upload: a phone's attachment, written to the app's own folder on the computer, never a project.
// Phone only: the computer's windows must not gain a write-to-disk channel.
import fs from 'fs';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { readFileHead } from '../fs-read-head';
import { uploadDir, MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE_SENTENCE, sanitizeUploadName, makeUploadRoom, UPLOAD_FOLDER_FULL_SENTENCE } from '../upload-store';
import { ensurePrivateTempDir } from '../private-temp-dir';
import { defineChannel, type MainChannelDef } from './channel-def';
import { findFiles } from '../artifacts/find-files';
import { savePastedText } from '../pasted-text';
import { listComputerFolder, listComputerPlaces, searchComputerFiles } from '../computer-files';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from '../phone-read-deny';
import { isVisitor } from './file-gates';

export const filesChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.FS_READ_HEAD, kind: 'handle',
    // A visiting screen may preview any file it can attach: everything but the private list.
    handler: async (p, ctx) => (isVisitor(ctx) && await isPhoneDeniedFile(p?.filePath) ? { ok: false as const, error: KEPT_ON_COMPUTER } : readFileHead(p?.filePath, p?.maxBytes)),
  }),
  defineChannel({
    name: IPC.FS_PLACES, kind: 'handle',
    handler: (p, ctx) => listComputerPlaces({ foldersOnly: p?.foldersOnly === true, refusePrivate: isVisitor(ctx) }),
  }),
  defineChannel({
    name: IPC.FS_LIST, kind: 'handle',
    handler: (p, ctx) => listComputerFolder(p?.dir, { foldersOnly: p?.foldersOnly === true, refusePrivate: isVisitor(ctx) }),
  }),
  defineChannel({
    name: IPC.FS_SEARCH, kind: 'handle',
    handler: (p, ctx) => searchComputerFiles(p?.dir, p?.query, { foldersOnly: p?.foldersOnly === true, refusePrivate: isVisitor(ctx) }),
  }),
  defineChannel({
    name: IPC.FILE_UPLOAD, kind: 'handle', remoteOnly: true,
    handler: async (payload) => {
      // Size cap checked BEFORE decoding, so an oversized upload never allocates a buffer.
      if (typeof payload?.data !== 'string') return { error: 'Upload failed' };
      if (Math.floor((payload.data.length * 3) / 4) > MAX_UPLOAD_BYTES) return { error: UPLOAD_TOO_LARGE_SENTENCE };
      const dir = uploadDir();
      try {
        await ensurePrivateTempDir(dir);
        // Folder ceiling: give up the oldest files rather than refuse the one being attached now.
        if (!(await makeUploadRoom(Math.floor((payload.data.length * 3) / 4), dir))) return { error: UPLOAD_FOLDER_FULL_SENTENCE };
        const filePath = path.join(dir, `${Date.now()}-${sanitizeUploadName(payload.name)}`);
        const buffer = Buffer.from(payload.data, 'base64');
        if (buffer.length > MAX_UPLOAD_BYTES) return { error: UPLOAD_TOO_LARGE_SENTENCE };
        await fs.promises.writeFile(filePath, buffer, { mode: 0o600 });
        return { path: filePath };
      } catch (err) {
        console.warn('[upload] could not save an attachment:', err);
        const why = (err as NodeJS.ErrnoException).code === 'ENOSPC' ? ' The computer is out of space.' : '';
        return { error: `Couldn’t attach ${sanitizeUploadName(payload.name)}.${why}` };
      }
    },
  }),
  // The message box's "@" list and long-paste card. The computer's windows only: a phone lists the folder through
  // artifacts:list-all-files (which it may already call) and saves a paste through file:upload.
  defineChannel({
    name: IPC.FS_FIND_FILES, kind: 'handle', desktopOnly: true,
    handler: ({ folder, query }) => findFiles(folder, query),
  }),
  defineChannel({
    name: IPC.FS_SAVE_PASTED_TEXT, kind: 'handle', desktopOnly: true,
    handler: ({ text }) => savePastedText(text),
  }),
];
