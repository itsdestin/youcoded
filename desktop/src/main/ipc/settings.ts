// Claude Code's settings.json, one dot-path field at a time, through claude-settings.ts.
// A paired phone reaches this: unsafe paths are refused in getJsonPath/setJsonPath, not here,
// so no door can skip the check.
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { getField, requireReadableSettings, setField, settingsPath } from '../claude-settings';
import { takeSetAsideFile } from '../store-file';
import { defineChannel, type MainChannelDef } from './channel-def';

export const settingsChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.SETTINGS_GET, kind: 'handle',
    handler: async (payload) => {
      await requireReadableSettings();
      // An unsafe or missing path reads as "not set", never as an error.
      try { return await getField(payload?.field ?? ''); } catch { return undefined; }
    },
  }),
  defineChannel({
    name: IPC.SETTINGS_SET, kind: 'handle',
    // setField answers false (never throws) for an unsafe path or a locked file.
    handler: (payload) => setField(payload?.field ?? '', payload?.value),
  }),
  // Asked repeatedly until null. Open to phones: the answer is only where the kept copy is.
  defineChannel({
    name: IPC.SETTINGS_REPAIR_NOTICE, kind: 'handle',
    handler: (_p, ctx) => {
      const next = takeSetAsideFile(ctx.remote ? 'remote' : 'window');
      if (!next) return null;
      // Not `backupPath` for other files: an older phone app reads that as "your Claude Code settings were reset".
      return next.file === settingsPath() ? { backupPath: next.copy } : { file: path.basename(next.file), copyPath: next.copy };
    },
  }),
];
