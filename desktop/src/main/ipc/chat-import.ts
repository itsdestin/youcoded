// Importing ChatGPT or Claude chats (main/chat-import). The computer's own window only: it reads a file the person
// picks there and writes a folder there.
import { dialog } from 'electron';
import { IPC } from '../../shared/backend-contract';
import { cancelImport, importProgress, startImport } from '../chat-import/service';
import { defineChannel, type MainChannelDef } from './channel-def';
import { parent } from './shell';

export const chatImportChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.CHAT_IMPORT_PICK, kind: 'handle', desktopOnly: true,
    handler: async (_p, ctx) => {
      const options = { properties: ['openFile' as const], filters: [{ name: 'Chat export (.zip)', extensions: ['zip', 'json'] }] };
      const result = await dialog.showOpenDialog(parent(ctx), options);
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
  }),
  defineChannel({
    name: IPC.CHAT_IMPORT_RUN, kind: 'handle', desktopOnly: true,
    handler: (p) => startImport(String(p?.filePath ?? ''), p?.dryRun !== false),
  }),
  defineChannel({ name: IPC.CHAT_IMPORT_PROGRESS, kind: 'handle', desktopOnly: true, handler: () => importProgress() }),
  defineChannel({ name: IPC.CHAT_IMPORT_CANCEL, kind: 'handle', desktopOnly: true, handler: () => cancelImport() }),
];
