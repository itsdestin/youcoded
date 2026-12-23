// The session defaults (skipPermissions, model, projectFolder, permission overrides); the one read/write
// is prefs-service.ts. The sink handing a saved override block to main.ts's enforcement cache is
// registered once, in registerIpcHandlers.
import { IPC } from '../../shared/backend-contract';
import { readDefaults, writeDefaults } from '../prefs-service';
import { defineChannel, type MainChannelDef } from './channel-def';

export const defaultsChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.DEFAULTS_GET, kind: 'handle', handler: () => readDefaults() as any }),
  defineChannel({
    name: IPC.DEFAULTS_SET, kind: 'handle',
    // A non-object payload saves nothing rather than throwing (both doors always did this).
    handler: (payload) => writeDefaults(payload && typeof payload === 'object' ? payload : {}) as any,
  }),
];
