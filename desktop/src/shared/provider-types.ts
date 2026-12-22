// Provider-layer shapes — Phase 1 Plan A (spec 2026-07-10-phase1-engine-providers-design.md §2.2).
// Shared between main and renderer; keep free of Node/Electron imports.

export type ProviderType =
  | 'local-engine'        // supervised llama-server (registered in Plan B; entry exists from day one)
  | 'openai-compatible'   // Ollama, LM Studio, custom endpoints
  | 'openrouter'
  | 'anthropic' | 'openai' | 'google'   // direct-key providers
  // Sign in with ChatGPT: the user's own plan, reached through OpenAI's sign-in
  // rather than a key. Keyless like 'local-engine' — `ready` means signed in.
  // shared/chatgpt-types.ts carries the account state.
  | 'chatgpt';

interface ProviderFacts {
  /** A saved key can be checked: the last answer is remembered and the card counts its models. */
  checksKey: boolean;
  /** The company's name where a person picks whose key they have. */
  keyLabel?: string;
  /** A direct-key provider: the company's address. Its models.dev list and `keyLabel` go by this type. */
  host?: string;
}

/** One row per provider type, so a new type cannot skip a question. Order is the order direct providers are offered. */
export const PROVIDERS = {
  'local-engine': { checksKey: false },
  'openai-compatible': { checksKey: true },
  openrouter: { checksKey: true, keyLabel: 'OpenRouter' },
  anthropic: { checksKey: true, keyLabel: 'Anthropic', host: 'api.anthropic.com' },
  openai: { checksKey: true, keyLabel: 'OpenAI', host: 'api.openai.com' },
  google: { checksKey: true, keyLabel: 'Google', host: 'generativelanguage.googleapis.com' },
  chatgpt: { checksKey: false },
} as const satisfies Record<ProviderType, ProviderFacts>;

export type DirectProviderType = {
  [K in ProviderType]: (typeof PROVIDERS)[K] extends { host: string } ? K : never
}[ProviderType];

// WHY `?.`: providers.json is a file on disk, so a row's type can be a word this build does not know.
export const checksKey = (type: ProviderType): boolean => PROVIDERS[type]?.checksKey === true;
export const isDirectProvider = (type: ProviderType | string | undefined): type is DirectProviderType =>
  'host' in (PROVIDERS[type as ProviderType] ?? {});
export const DIRECT_PROVIDERS = (Object.keys(PROVIDERS) as ProviderType[]).filter(isDirectProvider)
  .map((type) => ({ type, label: PROVIDERS[type].keyLabel, host: PROVIDERS[type].host }));

/** OpenRouter's add-credit page. One constant because the Settings card's My
 *  Account button and the chat's "Add credit" button must land in the same
 *  place — there is no purchase API, so adding credit is always this link. */
export const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/settings/credits';

/** What the app last learned about a stored key by asking the provider
 *  (connection-trust design 2026-08-31, re-based 2026-09-18, §3.1). WHY it
 *  exists: "a key is saved" is not "the key works" — a dead key used to read
 *  Connected. Only OpenRouter reports one today. */
export interface ProviderHealth {
  /** verified: the provider accepted the key. rejected: it refused it (see
   *  reason). unchecked: the provider could not be reached, so nothing is known. */
  verdict: 'verified' | 'rejected' | 'unchecked';
  reason?: 'openrouter-key-rejected' | 'openrouter-key-expired' | 'openrouter-forbidden' | 'openrouter-wrong-key-type';
  /** ISO date the key stops working, when the provider reported one. */
  expiresAt?: string;
  /** Epoch ms of the check this verdict came from. */
  checkedAt: number;
}

/** Sign in with OpenRouter (connection-trust design §3.5): a browser
 *  round-trip that ends with OpenRouter handing the app a key. What the card
 *  polls while the browser is open. The key itself never crosses to the screen.
 *  WHY `failed` carries a message: the card says what went wrong in plain
 *  words, then offers the button again. */
export interface OpenRouterSignInStatus {
  state: 'idle' | 'waiting' | 'failed';
  message?: string;
}

export interface ProviderConfig {
  id: string;             // 'local' | 'openrouter' | ulid for user-created entries
  type: ProviderType;
  label: string;
  baseUrl?: string;       // openai-compatible + overrides
  secretRef?: string;     // pointer into the userData secrets store; never the key itself
  enabled: boolean;
  /** How the key got here (card #236): 'key' = pasted in the key window, 'browser' = "Sign in with
   *  OpenRouter". Lets the sign-in card offer only the way the person used. Absent on connections
   *  made before the app recorded it (both ways are then offered). */
  connectedVia?: 'key' | 'browser';
}

/** True when a custom endpoint's address points at this computer — Ollama,
 *  LM Studio and the like. The only signal the app has to file a custom
 *  endpoint under Local Models rather than Cloud Models (Destin, 2026-09-05:
 *  "wouldn't that be local?"); a server elsewhere keeps its cloud placement. */
export function isLocalEndpoint(baseUrl: string | undefined | null): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1'
      || host.endsWith('.localhost');
  } catch {
    return false;
  }
}

/** What a native session is bound to: one model on one provider. */
export interface ModelBinding { providerId: string; modelId: string; }

export interface CatalogModel {
  id: string;             // provider-native model id (what the API expects)
  providerId: string;
  label: string;
  contextLength?: number;
  /** ChatGPT's advertised opt-in maximum, distinct from its default window.
   *  WHY separate: merely listing a model must not opt a plan into long context. */
  maxContextLength?: number;
  /** The most output tokens ONE reply may carry, as the catalog publishes it
   *  (models.dev `limit.output`, OpenRouter `top_provider.max_completion_tokens`).
   *  Absent = not published; the session then keeps its conservative default. */
  maxOutputTokens?: number;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
  /** What the catalog says about HOW the model thinks: which levels it accepts, its default, whether
   *  thinking can be switched off (harness/reasoning/facts.ts). Absent = the source did not say;
   *  the harness then sends nothing about thinking. Kept from data already downloaded, where it used
   *  to be reduced to the yes/no flag above. */
  reasoning?: import('./reasoning-types').ReasoningFacts;
  // Whether this catalog row's model accepts image input, per the SOURCE's own
  // modality data. Two sources publish it, both under the same name
  // `architecture.input_modalities`: OpenRouter's /models (see
  // model-catalog.ts's openrouterModels()) and llama-server's own /models for a
  // LOCAL model (see EngineManager.catalogModels — `["text","image"]` exactly
  // when the engine paired a vision projector beside the weights).
  // `undefined` means "this source does not know" (models.dev rows, a local row
  // read off the disk scan because the engine is stopped, or a malformed row)
  // — a caller must NOT read that as `false`. Only an actual `false` means the
  // source affirmatively says the model can't see images.
  supportsVision?: boolean;
  // USD per 1M tokens — terse to mirror per-1M-token convention; `in` is a JS
  // keyword — destructure as `{ in: input }`.
  /** USD per 1,000,000 tokens. `cacheRead`/`cacheWrite` are optional because
   *  not every provider publishes them; absent means "not published", never
   *  "free" (see the catalog's never-guess rule). Modelling them is what keeps
   *  the session-cost chip from over-reporting a cached session (spec §5). */
  pricing?: { in: number; out: number; cacheRead?: number; cacheWrite?: number;
    /** Long-prompt rates (models.dev `context_over_200k`): apply when one request's whole prompt exceeds aboveTokens. */
    tiers?: { aboveTokens: number; in: number; out: number; cacheRead?: number; cacheWrite?: number }[] };
  // Local-engine models only (Plan B/C). fit is Plan C's estimator; Plan B
  // fills sizeBytes/quant('unknown')/installed(true) from the cache scan.
  local?: { sizeBytes: number; quant: string; installed: boolean; fit?: 'fits' | 'tight' | 'too-large';
            state?: import('./engine-types').EngineModelState };
}

/** provider:list row — config + derived status, never the key.
 *  Do NOT pass a status row back into provider:upsert — handlers must pick
 *  ProviderConfig keys only, or the derived fields (builtIn/hasKey/ready)
 *  get persisted. */
export interface ProviderStatus extends ProviderConfig {
  builtIn: boolean;       // 'local' and 'openrouter' cannot be removed
  hasKey: boolean;        // a secret exists for secretRef
  ready: boolean;         // enabled AND (keyless type OR hasKey); 'local' stays false until Plan B
  /** Read-only: the last check of this profile's key (§3.1). Absent until a
   *  check has run. Never sent back to provider:upsert. */
  health?: ProviderHealth;
  /** Read-only: how many models this provider offers and where that list came
   *  from (custom-providers U5). Absent when nothing is known. */
  models?: ProviderModelInfo;
}

/** One AI service the app can connect to through a custom endpoint, from
 *  models.dev's provider list (custom-providers spec, 2026-10-20). Only rows
 *  that publish an API address are offered, so picking one fills it in. */
export interface ServiceEntry {
  id: string;          // models.dev provider key ('inception')
  label: string;       // 'Inception'
  baseUrl: string;     // 'https://api.inceptionlabs.ai/v1'
  modelCount: number;
  /** The service's models as the catalog lists them, for the Models fold under a
   *  picked service (custom-providers-review-1#R-3). Absent fields are unknown —
   *  never shown as zero. */
  models?: { id: string; label: string; contextLength?: number; priceIn?: number; priceOut?: number; tools?: boolean }[];
}

/** What a provider row can say about its model list (U5). Absent = unknown. */
export interface ProviderModelInfo {
  count: number;
  /** Where the list came from: the public catalog, or the endpoint itself. */
  source: 'catalog' | 'endpoint';
}
