// provider.ts — the model providers (Settings → Providers): list, add or edit, remove, test, save a key, and
// the model catalog; plus finding Ollama / LM Studio on this computer. One table entry each, served to the
// computer's windows and to a phone.
//
// WHY (2026-09-30 one-core R3-6): these were written twice (ipcMain.handle in ipc-handlers.ts, `case`s in
// remote-server.ts). Both doors reach the SAME ProviderRegistry through the runtime (ctx.runtime), so each
// body is one line. WHAT A PHONE SEES, before -> now:
//   - Everything a phone could do it still can, with the same answers. A phone that arrives before the
//     runtime exists gets the same empty / null answers as before.
//   - A failed add/remove/save/catalog used to answer {ok:false,error} (no rejection) and now also carries the
//     table's failure marker, so the phone's page shows an error. provider:test keeps its {ok:false,message}.
//   - provider:set-key with no runtime yet used to answer "saved" for a key that was never saved; it now says
//     the providers are not ready. (A key is never in any answer: set-key answers `true`, list says only hasKey.)
//   - The bare-id form (`payload.id ?? payload`) the phone's old cases tolerated is gone: the phone's page
//     always sends {id}, as the computer does.
import { IPC } from '../../shared/backend-contract';
import { detectEndpoints } from '../models/endpoint-detectors';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';
import type { NativeRuntime } from '../create-runtime';
import type { CatalogModel, ProviderStatus } from '../../shared/provider-types';
import { agyCatalogRows, type AgyCatalogRow } from '../agy/catalog-rows';

/** Antigravity's rows (see agy/catalog-rows.ts). An agy that cannot answer adds the stand-in row and never breaks the catalog.
 *  WHY `shown`: this list is also read at launch and by screens that never offer Antigravity; only one that does may start agy to ask it. */
async function agyRows(runtime: Pick<NativeRuntime, 'agy'>, shown: boolean): Promise<AgyCatalogRow[]> {
  const { data, probing } = await (shown ? runtime.agy.modelsNow() : runtime.agy.savedModels()).catch(() => ({ data: null, probing: false }));
  return agyCatalogRows(data, runtime.agy.status(), probing);
}

/** Types whose cards show a model count (ChatGPT and the local engine have their own cards). */
const COUNTED = new Set(['openrouter', 'anthropic', 'openai', 'google', 'openai-compatible']);
/** At most one background warm per this long. WHY (branch review 2026-10-21): a failed fetch is not memoized, so
 *  while offline every Providers-screen open would otherwise start two 15 s upstream requests (and an endpoint ask)
 *  again. A user who wants it now has "Check for new models". */
const WARM_SPACING_MS = 5 * 60_000;
let lastWarmAt = -Infinity;
/** Test-only: forget the last warm. */
export function resetCountWarmingForTests(): void { lastWarmAt = -Infinity; }

/** The Providers screen's list: each row plus how many models it brings, from IN-MEMORY catalog data
 *  only. WHY not in ProviderRegistry.list(): that has many callers, including every session start, and
 *  a catalog read there would put network fetches in front of all of them. When a counted provider
 *  has no number yet, the catalog is warmed in the background (never awaited, at most once per
 *  WARM_SPACING_MS), so a later read of this list carries it. Never throws. */
export async function providerListWithCounts(rt: Pick<NativeRuntime, 'providerRegistry' | 'modelCatalog'>): Promise<ProviderStatus[]> {
  const list = await rt.providerRegistry.list();
  try {
    const counts = rt.modelCatalog.cachedCounts(list);
    if (list.some((p) => p.enabled && COUNTED.has(p.type) && !counts.has(p.id)) && Date.now() - lastWarmAt >= WARM_SPACING_MS) {
      lastWarmAt = Date.now();
      void rt.modelCatalog.get(list.filter((p) => COUNTED.has(p.type))).catch(() => { /* get() never throws */ });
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
  // With model counts for the cards, from in-memory catalog data (providerListWithCounts).
  defineChannel({ name: IPC.PROVIDER_LIST, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? providerListWithCounts(ctx.runtime) : [] }),
  // The payload IS the config (no wrapper), as both doors always sent it.
  defineChannel({ name: IPC.PROVIDER_UPSERT, kind: 'handle', handler: (config, ctx) => ctx.runtime ? ctx.runtime.providerRegistry.upsert(config) : null }),
  defineChannel({
    name: IPC.PROVIDER_REMOVE, kind: 'handle',
    handler: async ({ id }, ctx) => { if (ctx.runtime) await ctx.runtime.providerRegistry.remove(id); return true as const; },
  }),
  // `key`: an optional candidate checked instead of the saved key (the Connect dialog refuses a bad key before it
  // can replace a working one). A throw reaches a phone as the {ok,message} it always got.
  defineChannel({
    name: IPC.PROVIDER_TEST, kind: 'handle',
    handler: ({ id, key }, ctx) => ctx.runtime
      ? ctx.runtime.providerRegistry.testConnection(id, typeof key === 'string' ? key : undefined)
      : { ok: false, message: 'Native runtime not available.' },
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
      // WHY appended here and not in ModelCatalog.get(): that list also feeds the native assistant's model search, which cannot run an agy model.
      // WHY a copy: the catalog's own array is cached and shared; never push into it.
      return [...rows, ...await agyRows(ctx.runtime, opts?.antigravity === true)];
    },
  }),
  // What the last Antigravity skills import brought across and could not convert (state file only; never starts agy or an import).
  // desktopOnly: the state describes THIS computer's Antigravity, like the engine and sign-in rows a phone does not own.
  defineChannel({
    name: IPC.PROVIDER_AGY_SKILLS_STATUS, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: null },
    handler: (_p, ctx) => ctx.runtime ? ctx.runtime.agy.skillsStatus() : null,
  }),
  // The usage card opened in an Antigravity chat. Answers when the reading is in (null: none came); the card is already on screen by then.
  // Open to a phone (Destin, Antigravity after-walkthrough Q-phone-status 2026-12-18, "both"): it reads, and the reader asks Antigravity at most
  // once a minute whoever asks (usage.ts), so a phone's card shows the same limits as the computer's. WHY a phone does not wait out the minute:
  // it is answered with the last numbers at once, like its status feed, and the newer ones follow through that feed (manager.ts refreshUsage).
  defineChannel({
    name: IPC.PROVIDER_AGY_REFRESH_USAGE, kind: 'handle',
    handler: (_p, ctx) => ctx.runtime ? ctx.runtime.agy.refreshUsage({ waitForMinute: ctx.door !== 'remote' }) : null,
  }),
  // The providers Add provider can search (models.dev, cached). Empty before the runtime exists.
  defineChannel({ name: IPC.PROVIDER_SERVICES, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.modelCatalog.services() : [] }),
  // "Check for new models": re-download every model list now, skipping the daily cache. Before the runtime
  // exists this THROWS (a phone then sees an error, the computer's picker its error box) — an answer of
  // "0 new" would claim a check that never happened.
  defineChannel({
    name: IPC.PROVIDER_REFRESH_CATALOG, kind: 'handle',
    handler: async (_p, ctx) => {
      if (!ctx.runtime) throw new Error('Providers are not ready yet. Try again.');
      return ctx.runtime.modelCatalog.refresh(await ctx.runtime.providerRegistry.list());
    },
  }),
  // Looks for Ollama / LM Studio on THIS computer (the only place they can be).
  defineChannel({
    name: IPC.ENDPOINTS_DETECT, kind: 'handle',
    handler: async (_p, ctx) => ctx.runtime ? detectEndpoints(fetch, await ctx.runtime.providerRegistry.list()) : [],
  }),
];
