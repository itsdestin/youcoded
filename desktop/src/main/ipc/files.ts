// files.ts — three single file channels: fs:read-head, file:upload and get-home-path.
//
// fs:read-head: cap and deny list live in main/fs-read-head.ts + shared/read-head.ts.
// file:upload: a phone's attachment, written to the computer's own temp folder, never a project.
// Phone only: the computer's windows must not gain a write-to-disk channel.
import { IPC } from '../../shared/backend-contract';
import { readFileHead } from '../fs-read-head';
import { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE_SENTENCE, storeUpload } from '../upload-store';
import { defineChannel, type MainChannelDef } from './channel-def';
import { refuseHeadOutsideKnownFolders } from './file-gates';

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
      // Destin, watching deck W-13, 2026-12-07: full parity. The write, the folder ceiling and the file mode are one shared function (upload-store.ts storeUpload), also used by a watching device's upload.
      return storeUpload(payload.name, Buffer.from(payload.data, 'base64'));
    },
  }),
];
