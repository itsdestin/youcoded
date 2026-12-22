// files.ts — single file channels: fs:read-head, file:upload, fs:find-files and fs:save-pasted-text.
//
// fs:read-head: cap and deny list live in main/fs-read-head.ts + shared/read-head.ts.
// file:upload: a phone's attachment, written to the app's own folder on the computer, never a project.
// Phone only: the computer's windows must not gain a write-to-disk channel.
import fs from 'fs';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { readFileHead } from '../fs-read-head';
import { uploadDir, MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE_SENTENCE, sanitizeUploadName, sweepOldUploads, uploadFolderBytes, MAX_UPLOAD_FOLDER_BYTES, UPLOAD_FOLDER_FULL_SENTENCE } from '../upload-store';
import { ensurePrivateTempDir } from '../private-temp-dir';
import { defineChannel, type MainChannelDef } from './channel-def';
import { refuseHeadOutsideKnownFolders } from './file-gates';
import { findFiles } from '../artifacts/find-files';
import { savePastedText } from '../pasted-text';

export const filesChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.FS_READ_HEAD, kind: 'handle',
    // A phone is held to known folders and the upload folder; the computer is ungated because
    // the composer attaches whatever was picked in the OS dialog.
    handler: async (p, ctx) => (ctx.door === 'remote' ? await refuseHeadOutsideKnownFolders(p?.filePath) : null) ?? readFileHead(p?.filePath, p?.maxBytes),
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
        // Folder ceiling, after sweeping old files.
        const incoming = Math.floor((payload.data.length * 3) / 4);
        if ((await uploadFolderBytes(dir)) + incoming > MAX_UPLOAD_FOLDER_BYTES) {
          // Out of room: give up files over an hour old rather than refuse the one being attached now.
          await sweepOldUploads(dir, 3600_000);
          if ((await uploadFolderBytes(dir)) + incoming > MAX_UPLOAD_FOLDER_BYTES) return { error: UPLOAD_FOLDER_FULL_SENTENCE };
        }
        const filePath = path.join(dir, `${Date.now()}-${sanitizeUploadName(payload.name)}`);
        const buffer = Buffer.from(payload.data, 'base64');
        if (buffer.length > MAX_UPLOAD_BYTES) return { error: UPLOAD_TOO_LARGE_SENTENCE };
        await fs.promises.writeFile(filePath, buffer, { mode: 0o600 });
        return { path: filePath };
      } catch {
        return { error: 'Upload failed' };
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
