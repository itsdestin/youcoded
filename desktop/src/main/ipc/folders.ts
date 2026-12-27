// folders.ts — the new-session folder picker's five channels, one body for both doors.
//
// The operations live in folders-service.ts. A phone gets a soft fallback on error (`remoteOnError`);
// the desktop lets a throw reject.
import os from 'os';
import { IPC } from '../../shared/backend-contract';
import { listPickerFolders, addFolder, removeListedFolder, renameFolder, setFolderDescription } from '../folders-service';
import { syncSpacesFolderRemoved, syncSpacesFolderRenamed } from '../sync-spaces/service';
import { isMeshRoot } from '../mesh/files/mesh-roots';
import { loadFolderUsage } from '../folder-usage';
import { defineChannel, type MainChannelDef } from './channel-def';

export const foldersChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.FOLDERS_LIST, kind: 'handle',
    // The usage stamps are loaded (async, once) before the sync list reads them from memory (folder-usage.ts).
    handler: async () => { await loadFolderUsage(); return listPickerFolders(); },
    // A phone whose folder read failed still shows Home rather than an empty picker.
    remoteOnError: () => [{ path: os.homedir(), nickname: 'Home', addedAt: Date.now(), exists: true }],
  }),
  defineChannel({
    name: IPC.FOLDERS_ADD, kind: 'handle',
    handler: (payload) => addFolder(payload.folderPath, payload.nickname),
    remoteOnError: () => null,
  }),
  defineChannel({
    name: IPC.FOLDERS_REMOVE, kind: 'handle',
    handler: (payload) => removeListedFolder(payload.folderPath, { stop: syncSpacesFolderRemoved, shared: isMeshRoot }),
    remoteOnError: () => false,
  }),
  defineChannel({
    name: IPC.FOLDERS_RENAME, kind: 'handle',
    handler: (payload) => {
      const renamed = renameFolder(payload.folderPath, payload.nickname);
      if (renamed) void syncSpacesFolderRenamed(payload.folderPath, payload.nickname);
      return renamed;
    },
    remoteOnError: () => false,
  }),
  defineChannel({
    name: IPC.FOLDERS_SET_DESCRIPTION, kind: 'handle',
    handler: (payload) => setFolderDescription(payload.folderPath, payload.description),
    remoteOnError: () => false,
  }),
];
