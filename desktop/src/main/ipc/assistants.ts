// assistants.ts — the person's own assistants. A phone may read the list (to pick one for a new chat); changing
// them is the computer's job.
import { shell } from 'electron';
import { IPC } from '../../shared/backend-contract';
import { builtinAssistants } from '../harness/preset-store';
import { defineChannel, type MainChannelDef } from './channel-def';

const NOT_CONNECTED = { ok: false as const, error: 'The assistant runtime isn’t connected.' };

export const assistantsChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.ASSISTANTS_LIST, kind: 'handle',
    handler: async (_p, ctx) => ctx.runtime?.nativeHost.assistants?.list() ?? { assistants: builtinAssistants(), skipped: [] },
  }),
  defineChannel({
    name: IPC.ASSISTANTS_SAVE, kind: 'handle', desktopOnly: true,
    handler: async (draft, ctx) => ctx.runtime?.nativeHost.assistants?.save(draft) ?? NOT_CONNECTED,
  }),
  defineChannel({
    name: IPC.ASSISTANTS_REMOVE, kind: 'handle', desktopOnly: true,
    handler: async ({ id }, ctx) => ctx.runtime?.nativeHost.assistants?.remove(id, (file) => shell.trashItem(file)) ?? NOT_CONNECTED,
  }),
];
