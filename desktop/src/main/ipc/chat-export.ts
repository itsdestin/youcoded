// "Save as document" (session:export-document). The computer's window gets a save box and the file is written
// here; a phone or browser gets the words back and saves them itself. Reading is main/chat-export.ts.
import { BrowserWindow, app, dialog } from 'electron';
import fs from 'fs';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { chatMarkdown, documentFileName, readWholeChat } from '../chat-export';
import { readConversation } from '../chatsearch-index/refs-service';
import { sessionOpsWhenReady } from './session';
import type { ChatExportResult } from '../../shared/session-channel-types';
import { defineChannel, type MainChannelDef } from './channel-def';

export const chatExportChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.SESSION_EXPORT_DOCUMENT, kind: 'handle',
    handler: async (req, ctx): Promise<ChatExportResult> => {
      if (typeof req?.sessionId !== 'string' || !req.sessionId) return { ok: false, error: 'No conversation was named.' };
      const ops = await sessionOpsWhenReady(ctx);
      const title = typeof req.title === 'string' ? req.title : '';
      let markdown: string | null;
      try {
        const events = await readWholeChat({
          nativeHistory: (id) => ops.nativeHost.getHistoryAsync(id),
          page: ops.transcriptPage,
          past: readConversation,
        }, req);
        if (!events) return { ok: false, error: "This conversation's saved history couldn't be read." };
        markdown = chatMarkdown(events, title);
      } catch (e) {
        return { ok: false, error: `This conversation couldn't be read: ${e instanceof Error ? e.message : String(e)}` };
      }
      if (!markdown) return { ok: false, error: "There's nothing in this chat to save yet." };

      const fileName = documentFileName(title);
      if (ctx.door !== 'desktop') return { ok: true, saved: false, fileName, markdown };

      try {
        const options = {
          title: 'Save as document',
          defaultPath: path.join(app.getPath('documents'), fileName),
          filters: [{ name: 'Markdown', extensions: ['md'] }],
        };
        const window = ctx.sender ? BrowserWindow.fromWebContents(ctx.sender as Electron.WebContents) : null;
        const chosen = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
        if (chosen.canceled || !chosen.filePath) return { ok: false, canceled: true };
        await fs.promises.writeFile(chosen.filePath, markdown, 'utf8');
        return { ok: true, saved: true, fileName: path.basename(chosen.filePath) };
      } catch (e) {
        return { ok: false, error: `Couldn't save the file: ${e instanceof Error ? e.message : String(e)}` };
      }
    },
  }),
];
