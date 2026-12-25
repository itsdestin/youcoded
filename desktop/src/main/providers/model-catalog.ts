// Merged, disk-cached model catalog: OpenRouter /models, models.dev (direct keys and custom endpoints
// matched by address), else the endpoint's own /models. External schemas: docs/provider-dependencies.md.
// Parse DEFENSIVELY: absent fields are omitted, never guessed.
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { isDirectProvider, isLocalEndpoint, type DirectProviderType, type CatalogModel, type ModelBinding, type ProviderModelInfo, type ProviderStatus, type ServiceEntry } from '../../shared/provider-types';
import { DEFAULT_CONTEXT_PREFERENCES, type ContextMode, type ContextPreferences } from '../../shared/context-preferences';
import { cloudContextLength } from './cloud-context';
import { normalizeEndpoint } from '../../shared/endpoint-address';
import { factsFromOpenRouter, factsFromModelsDev, factsForLocalModel } from '../harness/reasoning/facts';
import type { ReasoningFacts } from '../../shared/reasoning-types';

const CACHE_FILE = 'provider-catalog-cache.json';
const TTL_MS = 24 * 60 * 60 * 1000;
// A slow fetch must not hang the picker.
const FETCH_TIMEOUT_MS = 15_000;
// A custom endpoint's own /models: one server, a short list.
const ENDPOINT_TIMEOUT_MS = 8_000;
const ENDPOINT_RETRY_MS = 30_000;
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const MODELSDEV_URL = 'https://models.dev/api.json';

type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; json: () => Promise<any> }>;
interface CacheShape { fetchedAt: number; openrouter: any | null; modelsdev: any | null; }

const EMPTY_CACHE: CacheShape = { fetchedAt: 0, openrouter: null, modelsdev: null };

/** Upstream rows can be null / strings / arrays: gate every field access on this. */
function isObj(x: unknown): x is Record<string, any> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** Whether any of these providers can use the internet catalogs (OpenRouter / models.dev). */
function needsNetwork(providers: ProviderStatus[]): boolean {
  return providers.some((p) => p.enabled && (
    p.type === 'openrouter' || isDirectProvider(p.type)
    // An endpoint elsewhere can match models.dev by address; one on THIS computer never does,
    // so a purely local user pays nothing (see get()).
    || (p.type === 'openai-compatible' && !!p.baseUrl && !isLocalEndpoint(p.baseUrl))));
}

/** False for a models.dev row every chat message would fail on: embeddings (which list 'text' out), and models
 *  that take no text or answer with sound, pictures or video. Modalities not listed = kept. */
function canChat(id: string, row: Record<string, any>): boolean {
  if (id.includes('embed')) return false;
  const { input, output } = isObj(row.modalities) ? row.modalities : {} as Record<string, unknown>;
  if (Array.isArray(input) && !input.includes('text')) return false;
  if (!Array.isArray(output)) return true;
  return output.includes('text') && !output.some((m) => m === 'audio' || m === 'video' || m === 'image');
}

/** One OpenRouter-shaped row → CatalogModel, or null. Also reads a custom endpoint's /models.
 *  Exported so harness/eval/reasoning-live.ts reads a row exactly as the app does. */
export function openrouterRow(row: unknown, providerId: string): CatalogModel | null {
  if (!isObj(row) || typeof row.id !== 'string') return null;
  const m: CatalogModel = {
    id: row.id,
    providerId,
    label: typeof row.name === 'string' ? row.name : row.id,
  };
  if (typeof row.context_length === 'number') m.contextLength = row.context_length;
  const maxOut = isObj(row.top_provider) ? row.top_provider.max_completion_tokens : undefined;
  if (typeof maxOut === 'number' && maxOut > 0) m.maxOutputTokens = maxOut;
  if (Array.isArray(row.supported_parameters)) m.supportsTools = row.supported_parameters.includes('tools');
  const reasoning = factsFromOpenRouter(row.reasoning, row.id);
  if (reasoning) { m.supportsReasoning = true; m.reasoning = reasoning; }
  // One endpoint serves vision and text-only models, so only the row's data can say. Missing or
  // malformed leaves supportsVision unset ("don't know"), never a guessed false.
  const architecture = isObj(row.architecture) ? row.architecture : null;
  if (architecture && Array.isArray(architecture.input_modalities)) {
    m.supportsVision = architecture.input_modalities.includes('image');
  } else if (architecture && typeof architecture.modality === 'string' && architecture.modality.includes('->')) {
    // Older single-string shape, "text+image->text". Without the '->' the input side
    // cannot be isolated, so it stays unknown.
    const inputSide = architecture.modality.split('->')[0];
    m.supportsVision = inputSide.includes('image');
  }
  // USD-per-token strings. Require non-whitespace before Number(): null, '' and '  ' all become 0,
  // which would bill a padded or absent rate as free. Matches harness/eval/estimate.ts.
  const pricing = isObj(row.pricing) ? row.pricing : null;
  if (pricing
      && typeof pricing.prompt === 'string' && pricing.prompt.trim() !== ''
      && typeof pricing.completion === 'string' && pricing.completion.trim() !== '') {
    const prompt = Number(pricing.prompt);
    const completion = Number(pricing.completion);
    if (Number.isFinite(prompt) && Number.isFinite(completion)) {
      m.pricing = { in: prompt * 1e6, out: completion * 1e6 };
      // An unpublished cache rate stays unset so cost uses the full input rate, not $0.
      const cr = typeof pricing.input_cache_read === 'string' && pricing.input_cache_read.trim() !== ''
        ? Number(pricing.input_cache_read) : NaN;
      const cw = typeof pricing.input_cache_write === 'string' && pricing.input_cache_write.trim() !== ''
        ? Number(pricing.input_cache_write) : NaN;
      if (Number.isFinite(cr)) m.pricing.cacheRead = cr * 1e6;
      if (Number.isFinite(cw)) m.pricing.cacheWrite = cw * 1e6;
    }
  }
  return m;
}

export class ModelCatalog {
  private readonly ttlMs: number;
  private readonly cachePath: string;
  // create-runtime.ts injects () => engineManager.catalogModels().
  private readonly localModels: (() => Promise<CatalogModel[]>) | null;
  // () => chatgptAuth.models(): must be cache-first and never wait on the network, since get()
  // runs in front of every provider's sessions. null = kill switch or tests.
  private readonly chatgptModels: (() => Promise<CatalogModel[]>) | null;
  private readonly contextPreferences: () => ContextPreferences;
  // ProviderRegistry.endpointKey, for a custom endpoint's own /models ask.
  private readonly endpointKey: ((id: string) => Promise<string | undefined>) | null;
  // Custom endpoints' /models answers, in memory only.
  private endpointCache = new Map<string, { at: number; rows: CatalogModel[] }>();
  private endpointInflight = new Map<string, Promise<{ rows: CatalogModel[]; ok: boolean }>>();
  // When an ask last failed, so a dead server does not cost its timeout on every picker open.
  private endpointFailedAt = new Map<string, number>();
  // Served only while its own fetchedAt is inside the TTL: partial or failed refreshes keep an old
  // stamp so the next call retries. Deleting the cache file alone forces no refetch, since this
  // is consulted before disk.
  private memo: CacheShape | null = null;
  // The upstream fetch in flight, shared by every caller.
  private fetching: Promise<{ shape: CacheShape; failed: string[] }> | null = null;
  // The refresh in flight; a second press joins it.
  private refreshing: Promise<{ added: number; failed: string[] }> | null = null;
  // Keyed on the models.dev payload object, which is replaced, never mutated.
  private servicesMemo = new WeakMap<object, ServiceEntry[]>();
  private readonly refreshChatgpt: (() => Promise<void>) | null;
  constructor(cacheDir: string, private fetchImpl: FetchLike = fetch as any,
              // opts.ttlMs is TEST-ONLY: lets stale-fallback tests force expiry.
              opts?: {
                ttlMs?: number;
                localModels?: () => Promise<CatalogModel[]>;
                chatgptModels?: () => Promise<CatalogModel[]>;
                contextPreferences?: () => ContextPreferences;
                endpointKey?: (providerId: string) => Promise<string | undefined>;
                refreshChatgpt?: () => Promise<void>;
              }) {
    this.cachePath = path.join(cacheDir, CACHE_FILE);
    this.ttlMs = opts?.ttlMs ?? TTL_MS;
    this.localModels = opts?.localModels ?? null;
    this.chatgptModels = opts?.chatgptModels ?? null;
    this.contextPreferences = opts?.contextPreferences ?? (() => DEFAULT_CONTEXT_PREFERENCES);
    this.endpointKey = opts?.endpointKey ?? null;
    this.refreshChatgpt = opts?.refreshChatgpt ?? null;
  }

  /** null on missing or corrupt. The cache is rebuildable, so every read error is absorbed
   *  (unlike providers.json, which is user data). */
  private readCache(): CacheShape | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
      if (!isObj(parsed) || typeof parsed.fetchedAt !== 'number') return null;
      return {
        fetchedAt: parsed.fetchedAt,
        openrouter: parsed.openrouter ?? null,
        modelsdev: parsed.modelsdev ?? null,
      };
    } catch {
      return null;
    }
  }

  /** The cache plus the sources that failed on this call; never throws. An expired copy holding both
   *  sources is returned at once and refetched behind it; with less than that the caller waits. `force`
   *  always waits for a new one. Single-flight, so a refresh click and a picker read share one fetch.
   *  The cache-file write stays in this function: the main-blocking allowlist names it. */
  private async ensureFresh(opts?: { force?: boolean }): Promise<{ shape: CacheShape; failed: string[] }> {
    if (!opts?.force && this.memo && Date.now() - this.memo.fetchedAt < this.ttlMs) return { shape: this.memo, failed: [] };
    // A forced refresh's memo is the newest copy, and a running fetch started from it: skip the disk read.
    const stale = this.memo && (opts?.force || this.fetching) ? this.memo : (this.readCache() ?? this.memo);
    if (!opts?.force && stale && Date.now() - stale.fetchedAt < this.ttlMs) { this.memo = stale; return { shape: stale, failed: [] }; }
    const run: Promise<{ shape: CacheShape; failed: string[] }> = this.fetching ?? this.fetchBoth(stale).then((r) => {
      if (r.write) {
        // No tmp+rename: a torn file reads as corrupt and is refetched.
        // Write failures (read-only disk) are absorbed.
        try {
          fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
          fs.writeFileSync(this.cachePath, JSON.stringify(r.shape));
        } catch { /* cache write is best-effort */ }
        // The serve-path TTL check decides reuse; a cold partial refresh carries an expired stamp.
        this.memo = r.shape;
      }
      return { shape: r.shape, failed: r.failed };
    }).finally(() => { if (this.fetching === run) this.fetching = null; });
    this.fetching = run;
    if (!opts?.force && stale?.openrouter && stale.modelsdev) { this.memo ??= stale; return { shape: stale, failed: [] }; }
    return run;
  }

  /** A failed source keeps its stale half and the OLD stamp, so it retries next call (a cold-start
   *  failure must not leave that picker empty for a full TTL). Both failing: stale or empty, not
   *  re-stamped, not written. */
  private async fetchBoth(stale: CacheShape | null): Promise<{ shape: CacheShape; write: boolean; failed: string[] }> {
    let openrouter: any | null = stale?.openrouter ?? null;
    let modelsdev: any | null = stale?.modelsdev ?? null;
    let orSuccess = false;
    let mdSuccess = false;
    const [orRes, mdRes] = await Promise.allSettled([
      this.fetchImpl(OPENROUTER_MODELS_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
      this.fetchImpl(MODELSDEV_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
    ]);
    if (orRes.status === 'fulfilled' && orRes.value.ok) {
      // json() can reject (truncated body): treat like a failed fetch.
      try { openrouter = await orRes.value.json(); orSuccess = true; } catch { /* keep stale */ }
    }
    if (mdRes.status === 'fulfilled' && mdRes.value.ok) {
      try { modelsdev = await mdRes.value.json(); mdSuccess = true; } catch { /* keep stale */ }
    }
    const failed = [...(orSuccess ? [] : ['OpenRouter']), ...(mdSuccess ? [] : ['models.dev'])];
    if (!orSuccess && !mdSuccess) return { shape: stale ?? EMPTY_CACHE, write: false, failed };
    const fetchedAt = orSuccess && mdSuccess ? Date.now() : stale?.fetchedAt ?? 0;
    return { shape: { fetchedAt, openrouter, modelsdev }, write: true, failed };
  }

  private openrouterModels(payload: any, providerId: string): CatalogModel[] {
    const rows = isObj(payload) && Array.isArray(payload.data) ? payload.data : [];
    const out: CatalogModel[] = [];
    for (const row of rows) {
      const m = openrouterRow(row, providerId);
      if (m) out.push(m);
    }
    return out;
  }


  private modelsdevModels(payload: any, key: string, providerId: string, kind: DirectProviderType | 'openai-compatible'): CatalogModel[] {
    const models = isObj(payload) && isObj(payload[key]) && isObj(payload[key].models)
      ? payload[key].models : null;
    if (!models) return [];
    const out: CatalogModel[] = [];
    for (const [id, row] of Object.entries(models)) {
      if (!isObj(row) || !canChat(id, row)) continue;
      const m: CatalogModel = {
        id,
        providerId,
        label: typeof row.name === 'string' ? row.name : id,
      };
      if (isObj(row.limit) && typeof row.limit.context === 'number') m.contextLength = row.limit.context;
      if (isObj(row.limit) && typeof row.limit.output === 'number' && row.limit.output > 0) m.maxOutputTokens = row.limit.output;
      if (typeof row.tool_call === 'boolean') m.supportsTools = row.tool_call;
      if (typeof row.reasoning === 'boolean') m.supportsReasoning = row.reasoning;
      const input = isObj(row.modalities) ? row.modalities.input : undefined;
      if (Array.isArray(input)) m.supportsVision = input.includes('image');
      const reasoning = factsFromModelsDev(row, kind, id);
      if (reasoning) m.reasoning = reasoning;
      // models.dev cost is already USD per 1M tokens.
      if (isObj(row.cost) && typeof row.cost.input === 'number' && typeof row.cost.output === 'number') {
        m.pricing = { in: row.cost.input, out: row.cost.output };
        // Only rates the source published.
        if (typeof row.cost.cache_read === 'number') m.pricing.cacheRead = row.cost.cache_read;
        if (typeof row.cost.cache_write === 'number') m.pricing.cacheWrite = row.cost.cache_write;
        // Long-prompt rate, published as context_over_200k (opencode
        // https://github.com/sst/opencode/blob/dev/packages/schema/src/config/provider.ts).
        const long = row.cost.context_over_200k;
        if (isObj(long) && typeof long.input === 'number' && typeof long.output === 'number') {
          const tier: NonNullable<NonNullable<CatalogModel['pricing']>['tiers']>[number] = { aboveTokens: 200_000, in: long.input, out: long.output };
          if (typeof long.cache_read === 'number') tier.cacheRead = long.cache_read;
          if (typeof long.cache_write === 'number') tier.cacheWrite = long.cache_write;
          m.pricing.tiers = [tier];
        }
      }
      out.push(m);
    }
    return out;
  }

  /** The models.dev key publishing this endpoint's address, OpenAI-compatible entries only. Some
   *  addresses appear twice, so pick by model count then key name, never JSON key order. */
  private modelsdevKeyForAddress(payload: any, baseUrl: string | undefined): string | null {
    const want = baseUrl ? normalizeEndpoint(baseUrl) : null;
    if (!want || !isObj(payload)) return null;
    let best: { key: string; count: number } | null = null;
    for (const [key, entry] of Object.entries(payload)) {
      if (!isObj(entry) || entry.npm !== '@ai-sdk/openai-compatible' || typeof entry.api !== 'string') continue;
      if (normalizeEndpoint(entry.api) !== want) continue;
      const count = isObj(entry.models) ? Object.keys(entry.models).length : 0;
      if (!best || count > best.count || (count === best.count && key < best.key)) best = { key, count };
    }
    return best?.key ?? null;
  }

  /** An endpoint's own /models. `ok` false = the ask failed and `rows` is the previous answer or [].
   *  `cacheOnly` never asks; an expired answer is returned at once and re-asked behind it. Keyed by address and key fingerprint so an edit never serves another
   *  list. Memory only: a file write would block the main process. Never throws. */
  private async endpointModels(p: ProviderStatus, opts?: { force?: boolean; cacheOnly?: boolean }): Promise<{ rows: CatalogModel[]; ok: boolean }> {
    const base = p.baseUrl ? normalizeEndpoint(p.baseUrl) : null;
    if (!base || !p.baseUrl) return { rows: [], ok: true };
    let key: string | undefined;
    try { key = (await this.endpointKey?.(p.id)) || undefined; } catch { key = undefined; }
    const fp = key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : 'none';
    const cacheKey = `${p.id}\0${base}\0${fp}`;
    const hit = this.endpointCache.get(cacheKey);
    if (opts?.cacheOnly) return { rows: hit?.rows ?? [], ok: true };
    if (hit && !opts?.force && Date.now() - hit.at < this.ttlMs) return { rows: hit.rows, ok: true };
    const failedJustNow = Date.now() - (this.endpointFailedAt.get(cacheKey) ?? -Infinity) < ENDPOINT_RETRY_MS;
    if (!opts?.force && failedJustNow) return { rows: hit?.rows ?? [], ok: false };
    // Shared even when forced: an ask already in flight is at least as new as the click.
    const running = this.endpointInflight.get(cacheKey) ?? this.askEndpoint(p, cacheKey, key);
    return hit && !opts?.force ? { rows: hit.rows, ok: true } : running;
  }

  /** The person just tested or saved this provider: ask it again now rather than sit out the wait. */
  retryEndpoint(providerId: string): void {
    for (const k of this.endpointFailedAt.keys()) if (k.startsWith(`${providerId}\0`)) this.endpointFailedAt.delete(k);
  }

  private askEndpoint(p: ProviderStatus, cacheKey: string, key: string | undefined): Promise<{ rows: CatalogModel[]; ok: boolean }> {
    const hit = this.endpointCache.get(cacheKey);
    const url = `${p.baseUrl!.replace(/\/+$/, '')}/models`;
    const ask = (async () => {
      try {
        const res = await this.fetchImpl(url, {
          headers: key ? { Authorization: `Bearer ${key}` } : undefined,
          signal: AbortSignal.timeout(ENDPOINT_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error('not ok');
        const body = await res.json();
        const list = Array.isArray(body) ? body : isObj(body) && Array.isArray(body.data) ? body.data : null;
        if (!list) throw new Error('no list');
        const rows = list.map((r: unknown) => openrouterRow(r, p.id)).filter((r: CatalogModel | null): r is CatalogModel => r !== null);
        this.endpointCache.set(cacheKey, { at: Date.now(), rows });
        this.endpointFailedAt.delete(cacheKey);
        return { rows, ok: true };
      } catch {
        this.endpointFailedAt.set(cacheKey, Date.now());
        return { rows: hit?.rows ?? [], ok: false };
      } finally {
        this.endpointInflight.delete(cacheKey);
      }
    })();
    this.endpointInflight.set(cacheKey, ask);
    return ask;
  }

  /** Rows for the ENABLED providers passed in; never throws. `cacheOnly` never reads disk or fetches:
   *  create-runtime's session-start closures use it so a chat is not behind two 15 s fetches. */
  async get(providers: ProviderStatus[], opts?: { cacheOnly?: boolean }): Promise<CatalogModel[]> {
    // Gate the network: ensureFresh() does not memoize a total failure, so an offline local-only user
    // would otherwise stall on two doomed fetches at every session create, resume and model swap.
    const cache = !needsNetwork(providers) ? EMPTY_CACHE : opts?.cacheOnly ? (this.memo ?? EMPTY_CACHE) : (await this.ensureFresh()).shape;
    // Side by side, so one slow custom service does not hold up the next.
    const lists = await Promise.all(providers.filter((p) => p.enabled).map(async (p): Promise<CatalogModel[]> => {
      const out: CatalogModel[] = [];
      if (p.type === 'openrouter') {
        out.push(...this.openrouterModels(cache.openrouter, p.id));
      } else if (isDirectProvider(p.type)) {
        out.push(...this.modelsdevModels(cache.modelsdev, p.type, p.id, p.type));
      } else if (p.type === 'local-engine' && this.localModels) {
        // Failure degrades to no local rows: get() never throws.
        try { out.push(...await this.localModels()); } catch { /* engine unavailable */ }
      } else if (p.type === 'chatgpt' && p.ready && this.chatgptModels) {
        // `ready`, not just `enabled`: a blocked account keeps its cached list, and ModelSearch would
        // offer models it cannot use. Rows carry no pricing: an absent price must not read as $0.
        try { out.push(...await this.chatgptModels()); } catch { /* account unavailable */ }
      } else if (p.type === 'openai-compatible') {
        const key = this.modelsdevKeyForAddress(cache.modelsdev, p.baseUrl);
        if (key) out.push(...this.modelsdevModels(cache.modelsdev, key, p.id, 'openai-compatible'));
        // Else the endpoint's own list. A local address is asked too: it is the user's
        // own computer, not the internet.
        else out.push(...(await this.endpointModels(p, { cacheOnly: opts?.cacheOnly })).rows);
      }
      return out;
    }));
    return lists.flat();
  }

  /** The loaded model lists, waiting only briefly for them: a usage screen must not sit behind two slow fetches. */
  private async listsSoon(): Promise<CacheShape> {
    // A saved copy of any age will do for naming and pricing past work.
    this.memo ??= this.readCache();
    if (this.memo) return this.memo;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<CacheShape>((r) => { timer = setTimeout(() => r(EMPTY_CACHE), 2000); });
    try { return await Promise.race([this.ensureFresh().then((r) => r.shape), late]); }
    finally { clearTimeout(timer); }
  }

  /** A model's name and pay-per-use price as its maker publishes it, whatever account actually ran it: how a
   *  monthly plan's work gets its dollar estimate. Null when the model is not listed. */
  async listPrice(vendor: DirectProviderType, modelId: string): Promise<{ label: string; pricing?: CatalogModel['pricing'] } | null> {
    const rows = this.modelsdevModels((await this.listsSoon()).modelsdev, vendor, vendor, vendor);
    // Transcripts carry dated and context-tagged ids (`claude-…-20250929`, `…[1m]`) the list may not.
    const plain = modelId.replace(/\[.*\]$/, '');
    const hit = [modelId, plain, plain.replace(/-\d{8}$/, '')].map((id) => rows.find((m) => m.id === id)).find(Boolean);
    return hit ? { label: hit.label, ...(hit.pricing ? { pricing: hit.pricing } : {}) } : null;
  }

  /** What Add provider can search: models.dev OpenAI-compatible providers with models, not on this
   *  computer, one per address. Offline with nothing cached → []. Never throws. */
  async services(): Promise<ServiceEntry[]> {
    const payload = (await this.ensureFresh()).shape.modelsdev;
    if (!isObj(payload)) return [];
    const memo = this.servicesMemo.get(payload);
    if (memo) return memo;
    const out: ServiceEntry[] = [];
    for (const [key, entry] of Object.entries(payload)) {
      if (!isObj(entry) || entry.npm !== '@ai-sdk/openai-compatible' || typeof entry.api !== 'string') continue;
      if (!normalizeEndpoint(entry.api) || isLocalEndpoint(entry.api)) continue;
      // Only the entry get() would match, else the picker would not show a listed service's models.
      if (this.modelsdevKeyForAddress(payload, entry.api) !== key) continue;
      const models = isObj(entry.models) ? Object.entries(entry.models).filter(([id, r]) => isObj(r) && canChat(id, r)) as [string, Record<string, any>][] : [];
      if (models.length === 0) continue;
      const rows = models.map(([id, r]) => {
        const m: NonNullable<ServiceEntry['models']>[number] = { id, label: typeof r.name === 'string' && r.name ? r.name : id };
        if (isObj(r.limit) && typeof r.limit.context === 'number') m.contextLength = r.limit.context;
        if (isObj(r.cost) && typeof r.cost.input === 'number' && typeof r.cost.output === 'number') { m.priceIn = r.cost.input; m.priceOut = r.cost.output; }
        if (typeof r.tool_call === 'boolean') m.tools = r.tool_call;
        return m;
      });
      rows.sort((a, b) => (b.contextLength ?? -1) - (a.contextLength ?? -1));
      out.push({
        id: key,
        label: typeof entry.name === 'string' && entry.name.trim() ? entry.name : key,
        baseUrl: entry.api.replace(/\/+$/, ''),
        modelCount: models.length,
        // Capped: ~190 services with hundreds of models each would send megabytes to a phone.
        models: rows.slice(0, 50),
      });
    }
    out.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
    this.servicesMemo.set(payload, out);
    return out;
  }

  /** Re-downloads every model list. `added` = models new since before; `failed` = unreachable sources
   *  and endpoints (old lists kept). A second press joins the first. Never throws. */
  refresh(providers: ProviderStatus[]): Promise<{ added: number; failed: string[] }> {
    if (this.refreshing) return this.refreshing;
    const keys = (rows: CatalogModel[]) => new Set(rows.map((m) => `${m.providerId}\0${m.id}`));
    const run = (async () => {
      try {
        // Memory only, so measuring "before" never starts a fetch.
        const before = keys(await this.get(providers, { cacheOnly: true }));
        const failed: string[] = [];
        let modelsdev: any = this.memo?.modelsdev ?? null;
        if (needsNetwork(providers)) {
          const r = await this.ensureFresh({ force: true });
          failed.push(...r.failed);
          modelsdev = r.shape.modelsdev;
        }
        const asked = providers.filter((p) => p.enabled && p.type === 'openai-compatible'
          && !this.modelsdevKeyForAddress(modelsdev, p.baseUrl));
        const answers = await Promise.all(asked.map((p) => this.endpointModels(p, { force: true })));
        asked.forEach((p, i) => { if (!answers[i].ok) failed.push(p.label); });
        try { await this.refreshChatgpt?.(); } catch { /* reported nowhere: the plan keeps its list */ }
        const after = keys(await this.get(providers, { cacheOnly: true }));
        let added = 0;
        for (const k of after) if (!before.has(k)) added++;
        return { added, failed: [...new Set(failed)] };
      } catch {
        return { added: 0, failed: [] };
      }
    })().finally(() => { if (this.refreshing === run) this.refreshing = null; });
    this.refreshing = run;
    return run;
  }

  /** Per-provider model counts for the Providers cards, from memory only: it runs on every screen open
   *  and a disk read would block main. Nothing cached = left out, not "0 models". ChatGPT and the
   *  local engine have their own cards. */
  cachedCounts(providers: ProviderStatus[]): Map<string, ProviderModelInfo> {
    const out = new Map<string, ProviderModelInfo>();
    const cache = this.memo;
    for (const p of providers) {
      if (!p.enabled) continue;
      let rows: CatalogModel[] = [];
      let source: ProviderModelInfo['source'] = 'catalog';
      if (p.type === 'openrouter') { if (cache) rows = this.openrouterModels(cache.openrouter, p.id); }
      else if (isDirectProvider(p.type)) { if (cache) rows = this.modelsdevModels(cache.modelsdev, p.type, p.id, p.type); }
      else if (p.type === 'openai-compatible') {
        const key = cache ? this.modelsdevKeyForAddress(cache.modelsdev, p.baseUrl) : null;
        if (key && cache) rows = this.modelsdevModels(cache.modelsdev, key, p.id, 'openai-compatible');
        else {
          const base = p.baseUrl ? normalizeEndpoint(p.baseUrl) : null;
          // Whichever key fingerprint it was asked with: a count is not secret, newest wins.
          const hit = base ? [...this.endpointCache.entries()].filter(([k]) => k.startsWith(`${p.id}\0${base}\0`))
            .sort((a, b) => b[1].at - a[1].at)[0]?.[1] : undefined;
          if (hit) { rows = hit.rows; source = 'endpoint'; }
        }
      }
      if (rows.length > 0) out.set(p.id, { count: rows.length, source });
    }
    return out;
  }

  /** How this model thinks, or null if unknown. A local model has no catalog row for it, so its
   *  family name answers (harness/reasoning/facts.ts). `cacheOnly` never waits on the network. */
  async reasoningFactsFor(binding: ModelBinding, providers: ProviderStatus[], opts?: { cacheOnly?: boolean }): Promise<ReasoningFacts | null> {
    const p = providers.find((x) => x.id === binding.providerId);
    if (p?.type === 'local-engine') return factsForLocalModel(binding.modelId) ?? null;
    const hit = (await this.get(p ? [p] : providers, opts)).find((m) => m.providerId === binding.providerId && m.id === binding.modelId);
    return hit?.reasoning ?? null;
  }

  /** The published per-reply output maximum, or null. providers/output-cap.ts decides the cap. */
  async maxOutputTokensFor(binding: ModelBinding, providers: ProviderStatus[], opts?: { cacheOnly?: boolean }): Promise<number | null> {
    const hit = (await this.get(providers, opts)).find((m) => m.providerId === binding.providerId && m.id === binding.modelId);
    return hit?.maxOutputTokens ?? null;
  }

  /** For context-window sizing. null when the model is not in the catalog; the caller decides. */
  async contextLengthFor(binding: ModelBinding, providers: ProviderStatus[], opts?: { cacheOnly?: boolean; mode?: ContextMode }): Promise<number | null> {
    const models = await this.get(providers, opts);
    const hit = models.find((m) => m.providerId === binding.providerId && m.id === binding.modelId);
    // Resolved here, not in get(): the catalog describes capability, the preference only limits the
    // session's budget, and reading it each time needs no cache invalidation.
    const type = providers.find((p) => p.id === binding.providerId)?.type;
    // A chat's own saved size wins, so changing the default never moves a started chat.
    const prefs = opts?.mode ? { openrouter: opts.mode, chatgpt: opts.mode } : this.contextPreferences();
    return cloudContextLength(type, hit, prefs);
  }
}
