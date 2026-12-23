// Model-provider channels (Settings → Providers, catalog, finding Ollama / LM Studio), served to the
// computer's windows and to a phone. A key is never in any answer: set-key answers true, list has hasKey.
import { IPC } from '../../shared/backend-contract';
import { detectEndpoints } from '../models/endpoint-detectors';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';
import type { NativeRuntime } from '../create-runtime';
import { checksKey, type CatalogModel, type ProviderStatus } from '../../shared/provider-types';
import { agyCatalogRows, type AgyCatalogRow } from '../agy/catalog-rows';

/** An agy that cannot answer adds a stand-in row and never breaks the catalog. `shown`: only a screen
 *  that offers Antigravity may start agy; this list is also read at launch. */
async function agyRows(runtime: Pick<NativeRuntime, 'agy'>, shown: boolean): Promise<AgyCatalogRow[]> {
  const { data, probing } = await (shown ? runtime.agy.modelsNow() : runtime.agy.savedModels()).catch(() => ({ data: null, probing: false }));
  return agyCatalogRows(data, runtime.agy.status(), probing);
}

/** Spaces background warms: a failed fetch is not memoized, so offline every screen open would
 *  restart the upstream requests. */
const WARM_SPACING_MS = 5 * 60_000;
let lastWarmAt = -Infinity;
/** Test-only. */
export function resetCountWarmingForTests(): void { lastWarmAt = -Infinity; }

/** The Providers list with model counts from memory, warming the catalog unawaited. Not in
 *  ProviderRegistry.list(): every session start calls that and would wait on the network. */
export async function providerListWithCounts(rt: Pick<NativeRuntime, 'providerRegistry' | 'modelCatalog'>): Promise<ProviderStatus[]> {
  const list = await rt.providerRegistry.list();
  try {
    const counts = rt.modelCatalog.cachedCounts(list);
    if (list.some((p) => p.enabled && checksKey(p.type) && !counts.has(p.id)) && Date.now() - lastWarmAt >= WARM_SPACING_MS) {
      lastWarmAt = Date.now();
      void rt.modelCatalog.get(list.filter((p) => checksKey(p.type))).catch(() => { /* get() never throws */ });
    }
    return list.map((p) => { const c = counts.get(p.id); return c ? { ...p, models: c } : p; });
  } catch { return list; }
}

/** The registry, or a plain "not ready" for a call that would otherwise claim a save it never made. */
function registryOrThrow(ctx: MainChannelCtx) {
  if (!ctx.runtime) throw new Error('Providers are not ready yet. Try again.');
  return ctx.runtime.providerRegistry;
}

export const providerChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.PROVIDER_LIST, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? providerListWithCounts(ctx.runtime) : [] }),
  // The payload IS the config (no wrapper).
  defineChannel({
    name: IPC.PROVIDER_UPSERT, kind: 'handle',
    handler: async (config, ctx) => {
      if (!ctx.runtime) return null;
      const id = await ctx.runtime.providerRegistry.upsert(config);
      ctx.runtime.modelCatalog.retryEndpoint(id);
      return id;
    },
  }),
  defineChannel({
    name: IPC.PROVIDER_REMOVE, kind: 'handle',
    handler: async ({ id }, ctx) => { if (ctx.runtime) await ctx.runtime.providerRegistry.remove(id); return true as const; },
  }),
  // `key`: a candidate checked before it can replace a working one. A throw reaches a phone
  // as {ok,message}.
  defineChannel({
    name: IPC.PROVIDER_TEST, kind: 'handle',
    handler: async ({ id, key }, ctx) => {
      if (!ctx.runtime) return { ok: false, message: 'Native runtime not available.' };
      const result = await ctx.runtime.providerRegistry.testConnection(id, typeof key === 'string' ? key : undefined);
      if (result.ok) ctx.runtime.modelCatalog.retryEndpoint(id);
      return result;
    },
    remoteOnError: (error) => ({ ok: false, message: error instanceof Error ? error.message : String(error) }),
  }),
  defineChannel({
    name: IPC.PROVIDER_SET_KEY, kind: 'handle',
    handler: async ({ id, key }, ctx) => { await registryOrThrow(ctx).setKey(id, key); return true as const; },
  }),
  defineChannel({
    name: IPC.PROVIDER_CATALOG, kind: 'handle',
    handler: async (opts, ctx) => {
      if (!ctx.runtime) return [];
      const rows: Array<CatalogModel | AgyCatalogRow> = await ctx.runtime.modelCatalog.get(await ctx.runtime.providerRegistry.list());
      // Not in ModelCatalog.get(): that also feeds the assistant's model search, which cannot run agy.
      // Copy: the catalog's array is cached and shared.
      return [...rows, ...await agyRows(ctx.runtime, opts?.antigravity === true)];
    },
  }),
  // Reads a state file only; never starts agy or an import.
  // desktopOnly: it describes THIS computer's Antigravity.
  defineChannel({
    name: IPC.PROVIDER_AGY_SKILLS_STATUS, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: null },
    handler: (_p, ctx) => ctx.runtime ? ctx.runtime.agy.skillsStatus() : null,
  }),
  // Open to a phone: a read, and usage.ts asks Antigravity at most once a minute whoever asks.
  // A phone does not wait out the minute: it gets the last numbers, newer ones follow in its status feed.
  defineChannel({
    name: IPC.PROVIDER_AGY_REFRESH_USAGE, kind: 'handle',
    handler: (_p, ctx) => ctx.runtime ? ctx.runtime.agy.refreshUsage({ waitForMinute: ctx.door !== 'remote' }) : null,
  }),
  // Empty before the runtime exists.
  defineChannel({ name: IPC.PROVIDER_SERVICES, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.modelCatalog.services() : [] }),
  // Re-downloads every model list. Throws with no runtime: answering "0 new" would claim
  // a check that never happened.
  defineChannel({
    name: IPC.PROVIDER_REFRESH_CATALOG, kind: 'handle',
    handler: async (_p, ctx) => {
      if (!ctx.runtime) throw new Error('Providers are not ready yet. Try again.');
      return ctx.runtime.modelCatalog.refresh(await ctx.runtime.providerRegistry.list());
    },
  }),
  defineChannel({
    name: IPC.ENDPOINTS_DETECT, kind: 'handle',
    handler: async (_p, ctx) => ctx.runtime ? detectEndpoints(fetch, await ctx.runtime.providerRegistry.list()) : [],
  }),
];
