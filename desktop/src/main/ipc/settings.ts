// Claude Code's settings.json, one dot-path field at a time, through claude-settings.ts.
// A paired phone reaches this: unsafe paths are refused in getJsonPath/setJsonPath, not here,
// so no door can skip the check.
import { IPC } from '../../shared/backend-contract';
import { getField, setField, takeSettingsRepairNotice } from '../claude-settings';
import { defineChannel, type MainChannelDef } from './channel-def';

export const settingsChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.SETTINGS_GET, kind: 'handle',
    handler: async (payload) => {
      // An unsafe or missing path reads as "not set", never as an error.
      try { return await getField(payload?.field ?? ''); } catch { return undefined; }
    },
  }),
  defineChannel({
    name: IPC.SETTINGS_SET, kind: 'handle',
    // setField answers false (never throws) for an unsafe path or a locked file.
    handler: (payload) => setField(payload?.field ?? '', payload?.value),
  }),
  // Open to phones on purpose: Android does the same repair. The notice is handed out once in
  // total, to whoever asks first.
  defineChannel({
    name: IPC.SETTINGS_REPAIR_NOTICE, kind: 'handle',
    handler: (_p, ctx) => takeSettingsRepairNotice(ctx.remote ? 'remote' : 'window'),
  }),
];
