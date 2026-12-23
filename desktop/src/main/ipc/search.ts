// WebSearch keys (Settings → Providers → Search), served to windows and phones.
// A key goes in (set-key, test) and is NEVER in an answer.
import { IPC } from '../../shared/backend-contract';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';

function storeOrThrow(ctx: MainChannelCtx) {
  if (!ctx.runtime) throw new Error('Web search is not ready yet. Try again.');
  return ctx.runtime.searchKeyStore;
}

export const searchChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.SEARCH_LIST, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.searchKeyStore.list() : [] }),
  defineChannel({ name: IPC.SEARCH_SET_KEY, kind: 'handle', handler: async ({ backend, key }, ctx) => { await storeOrThrow(ctx).setKey(backend, key); return true as const; } }),
  defineChannel({ name: IPC.SEARCH_REMOVE_KEY, kind: 'handle', handler: async ({ backend }, ctx) => { await storeOrThrow(ctx).removeKey(backend); return true as const; } }),
  // Never throws: { ok, message } is the result.
  defineChannel({
    name: IPC.SEARCH_TEST, kind: 'handle',
    handler: ({ backend, key }, ctx) => ctx.runtime ? ctx.runtime.searchService.testBackend(backend, key) : { ok: false, message: 'Native runtime not available.' },
  }),
];
