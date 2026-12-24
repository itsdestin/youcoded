// Provider-layer shapes shared by main and renderer: keep free of Node/Electron imports.

export type ProviderType =
  | 'local-engine' // supervised llama-server
  | 'openai-compatible'   // Ollama, LM Studio, custom endpoints
  | 'openrouter'
  | 'anthropic' | 'openai' | 'google'   // direct-key providers
  // The user's own ChatGPT plan, via OpenAI sign-in: keyless, `ready` = signed in (chatgpt-types.ts).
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

/** One constant so Settings and the chat's "Add credit" button land on the same page. */
export const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/settings/credits';

/** What asking the provider last showed about a saved key: saved is not the same as working. */
export interface ProviderHealth {
  /** unchecked: the provider could not be reached, so nothing is known. */
  verdict: 'verified' | 'rejected' | 'unchecked';
  reason?: 'openrouter-key-rejected' | 'openrouter-key-expired' | 'openrouter-forbidden' | 'openrouter-wrong-key-type';
  expiresAt?: string;
  /** Epoch ms of the check. */
  checkedAt: number;
}

/** Browser sign-in that ends with OpenRouter handing the app a key, which never reaches the
 *  screen. `message` is the plain-words failure shown beside the retry button. */
export interface OpenRouterSignInStatus {
  state: 'idle' | 'waiting' | 'failed';
  message?: string;
  /** Idle because the last round was cancelled, not because it signed in. */
  cancelled?: boolean;
}

export interface ProviderConfig {
  id: string;             // 'local' | 'openrouter' | ulid for user-created entries
  type: ProviderType;
  label: string;
  baseUrl?: string;       // openai-compatible + overrides
  secretRef?: string;     // pointer into the userData secrets store; never the key itself
  enabled: boolean;
  /** Lets the sign-in card offer only the way the person used ('browser' = Sign in with
     *  OpenRouter). Absent = unrecorded, so both are offered. */
  connectedVia?: 'key' | 'browser';
}

/** An address on this computer files a custom endpoint under Local Models rather than Cloud. */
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

export interface ModelBinding { providerId: string; modelId: string; }

export interface CatalogModel {
  id: string;             // provider-native model id (what the API expects)
  providerId: string;
  label: string;
  contextLength?: number;
  /** ChatGPT's opt-in maximum, separate from the default window: listing a model must not opt a plan into long context. */
  maxContextLength?: number;
  /** Published maximum output of ONE reply (models.dev `limit.output`, OpenRouter
     *  `max_completion_tokens`). Absent = the session keeps its default. */
  maxOutputTokens?: number;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
  /** HOW the model thinks: levels, default, off-switch (harness/reasoning/facts.ts).
     *  Absent = the source did not say; nothing about thinking is then sent. */
  reasoning?: import('./reasoning-types').ReasoningFacts;
  // Image input, from the source's `architecture.input_modalities` (OpenRouter, llama-server).
    // undefined = the source does not know; only an actual false means the model can't see.
  supportsVision?: boolean;
  /** USD per 1,000,000 tokens. An absent cache rate means "not published", never free;
     *  without them a cached session's cost is over-reported. */
  pricing?: { in: number; out: number; cacheRead?: number; cacheWrite?: number;
    /** Long-prompt rates (models.dev `context_over_200k`): apply when one request's whole prompt exceeds aboveTokens. */
    tiers?: { aboveTokens: number; in: number; out: number; cacheRead?: number; cacheWrite?: number }[] };
  local?: { sizeBytes: number; quant: string; installed: boolean; fit?: 'fits' | 'tight' | 'too-large';
            state?: import('./engine-types').EngineModelState };
}

/** provider:list row, never the key. Do NOT pass it back into provider:upsert: the derived
 *  fields would be persisted. */
export interface ProviderStatus extends ProviderConfig {
  builtIn: boolean;       // 'local' and 'openrouter' cannot be removed
  hasKey: boolean;        // a secret exists for secretRef
  ready: boolean; // enabled AND (keyless OR hasKey); local engine: installed
  /** Last check of this key; absent until one has run. Never sent back to upsert. */
  health?: ProviderHealth;
  /** Model count and its source; absent when nothing is known. */
  models?: ProviderModelInfo;
}

/** A service reachable as a custom endpoint, from models.dev; only rows publishing an
 *  address, so picking one fills it in. */
export interface ServiceEntry {
  id: string;          // models.dev provider key ('inception')
  label: string;       // 'Inception'
  baseUrl: string;     // 'https://api.inceptionlabs.ai/v1'
  modelCount: number;
  /** For the Models fold. Absent fields are unknown, never shown as zero. */
  models?: { id: string; label: string; contextLength?: number; priceIn?: number; priceOut?: number; tools?: boolean }[];
}

/** A provider row's model list. Absent = unknown. */
export interface ProviderModelInfo {
  count: number;
  /** Where the list came from: the public catalog, or the endpoint itself. */
  source: 'catalog' | 'endpoint';
}
