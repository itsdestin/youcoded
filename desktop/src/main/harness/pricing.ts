// The one place tokens become dollars (in main, where the price is known). Rates are USD per 1M.

// A rate card for a request whose whole prompt (fresh + cached) exceeds `aboveTokens`.
type PricingTier = { aboveTokens: number; in: number; out: number; cacheRead?: number; cacheWrite?: number };
export type ModelPricing = { in: number; out: number; cacheRead?: number; cacheWrite?: number; tiers?: PricingTier[] };

// The highest matched tier (strictly above), else base. A tier without a cache rate takes none,
// never the base card's.
export function ratesForPrompt(pricing: ModelPricing, promptTokens: number): Omit<ModelPricing, 'tiers'> {
  let best: PricingTier | undefined;
  for (const tier of pricing.tiers ?? []) {
    if (promptTokens > tier.aboveTokens && (!best || tier.aboveTokens > best.aboveTokens)) best = tier;
  }
  return best ?? pricing;
}

export interface PricedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/** Free = all four rates zero. Without this a `:free` model (price "0") would show $0.00, a false
 * zero. All four, since a non-zero cache rate still costs. No rate card is not free but unpriced. */
export function isFreePricing(pricing: ModelPricing | null | undefined): boolean {
  if (!pricing) return false;
  // A charging tier makes it not free.
  if (pricing.tiers?.some(t => t.in !== 0 || t.out !== 0 || (t.cacheRead ?? 0) !== 0 || (t.cacheWrite ?? 0) !== 0)) return false;
  return pricing.in === 0 && pricing.out === 0
    && (pricing.cacheRead ?? 0) === 0 && (pricing.cacheWrite ?? 0) === 0;
}

/** USD for one turn, or null (never 0: "$0.00" claims free) when unpriced or free.
 * inputTokens is the WHOLE prompt, cache reads and writes included (Anthropic and OpenRouter), so
 * both are subtracted and billed at their own rate; with no published cache rate they stay at input
 * price. Clamped so a malformed report cannot go negative or bill more than the prompt. */
export function costForUsage(usage: PricedUsage, pricing: ModelPricing | null | undefined): number | null {
  if (!pricing) return null;
  if (isFreePricing(pricing)) return null;   // free to run — not a $0.00 bill
  // ONE request's usage picks its tier (see costForSteps).
  pricing = ratesForPrompt(pricing, usage.inputTokens) as ModelPricing;
  const cachedRead = pricing.cacheRead != null ? Math.min(usage.cacheReadTokens, usage.inputTokens) : 0;
  const cachedWrite = pricing.cacheWrite != null
    ? Math.min(usage.cacheCreationTokens, usage.inputTokens - cachedRead)
    : 0;
  const uncachedIn = Math.max(0, usage.inputTokens - cachedRead - cachedWrite);
  const cost =
    (uncachedIn / 1e6) * pricing.in
    + (cachedRead / 1e6) * (pricing.cacheRead ?? pricing.in)
    + (usage.outputTokens / 1e6) * pricing.out
    // The clamped quantity, matching what was subtracted.
    + (cachedWrite / 1e6) * (pricing.cacheWrite ?? 0);
  return Math.max(0, cost);
}

// Tiers are chosen PER REQUEST (a summed prompt would wrongly cross the threshold), so tiered
// cards are priced step by step.
export function costForSteps(steps: readonly PricedUsage[], turnTotal: PricedUsage, pricing: ModelPricing | null | undefined): number | null {
  if (!pricing?.tiers?.length) return costForUsage(turnTotal, pricing);
  let sum = 0;
  for (const step of steps) {
    const c = costForUsage(step, pricing);
    if (c === null) return null;
    sum += c;
  }
  return sum;
}

// What the provider says it charged (it sees peak pricing and routing) beats our estimate; a
// reported zero is authoritative. A free model stays null.
export function preferredCostUsd(a: { free: boolean | undefined; providerCostUsd: number | undefined; estimatedCostUsd: number | null }): number | null {
  if (a.free) return null;
  return a.providerCostUsd !== undefined ? a.providerCostUsd : a.estimatedCostUsd;
}

// Checking our arithmetic against the provider's own bill (only OpenRouter reports one). A
// provider that reports nothing must never read as zero or as agreement.

// Must match the name passed to createOpenAICompatible.
const OPENROUTER_METADATA_KEY = 'openrouter';

// undefined, never 0, when absent: a `:free` model genuinely reports 0.
function readCost(parsed: unknown): number | undefined {
  const cost = (parsed as any)?.usage?.cost;
  return typeof cost === 'number' && Number.isFinite(cost) ? cost : undefined;
}

/** `usage.cost` is a raw wire field the SDK's stream parts drop; metadataExtractor is the supported
 * way to reach it. processChunk also sees OpenRouter's final usage-only chunk. */
export const openRouterCostExtractor = {
  async extractMetadata({ parsedBody }: { parsedBody: unknown }) {
    return openRouterMetadata(readCost(parsedBody), readCacheWrite(parsedBody), readServedBy(parsedBody));
  },
  createStreamExtractor() {
    let cost: number | undefined;
    let cacheWrite: number | undefined;
    let servedBy: string | undefined;
    return {
      processChunk(parsedChunk: unknown) {
        const c = readCost(parsedChunk);
        // A later chunk without the field must not erase it.
        if (c !== undefined) cost = c;
        const w = readCacheWrite(parsedChunk);
        if (w !== undefined) cacheWrite = w;
        const p = readServedBy(parsedChunk);
        if (p !== undefined) servedBy = p;
      },
      buildMetadata() {
        // undefined, not { costUsd: 0 }.
        return openRouterMetadata(cost, cacheWrite, servedBy);
      },
    };
  },
};

// The SDK maps only cache reads; OpenRouter reports writes separately. undefined when absent.
function readCacheWrite(parsed: unknown): number | undefined {
  const w = (parsed as any)?.usage?.prompt_tokens_details?.cache_write_tokens;
  return typeof w === 'number' && Number.isFinite(w) ? w : undefined;
}
// Which company OpenRouter routed to (diagnostic, for matching cache misses). Third-party text bound
// for the transcript, so bounded and stripped of control characters.
function readServedBy(parsed: unknown): string | undefined {
  const p = (parsed as any)?.provider;
  if (typeof p !== 'string') return undefined;
  const clean = p.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return clean ? clean : undefined;
}
function openRouterMetadata(cost: number | undefined, cacheWrite: number | undefined, servedBy?: string) {
  if (cost === undefined && cacheWrite === undefined && servedBy === undefined) return undefined;
  return {
    [OPENROUTER_METADATA_KEY]: {
      ...(cost === undefined ? {} : { costUsd: cost }),
      ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
      ...(servedBy === undefined ? {} : { servedBy }),
    },
  };
}

export function servedByFromMetadata(
  meta: Record<string, Record<string, unknown>> | undefined | null,
): string | undefined {
  // Both names (`provider` from the plugin, `servedBy` from the old extractor); third-party text.
  const v = meta?.[OPENROUTER_METADATA_KEY]?.servedBy ?? meta?.[OPENROUTER_METADATA_KEY]?.provider;
  if (typeof v !== 'string') return undefined;
  const clean = v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return clean ? clean : undefined;
}

// llama-server's `timings.cache_n` (reused prompt tokens), unseen by the SDK. Zero is a reading.
export const localTimingsExtractor = {
  async extractMetadata({ parsedBody }: { parsedBody: unknown }) {
    return localMetadata(readCacheN(parsedBody));
  },
  createStreamExtractor() {
    let cacheN: number | undefined;
    return {
      processChunk(parsedChunk: unknown) {
        const n = readCacheN(parsedChunk);
        if (n !== undefined) cacheN = n;
      },
      buildMetadata() { return localMetadata(cacheN); },
    };
  },
};
function readCacheN(parsed: unknown): number | undefined {
  const n = (parsed as any)?.timings?.cache_n;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
}
function localMetadata(cacheN: number | undefined) {
  return cacheN === undefined ? undefined : { local: { cacheReadTokens: cacheN } };
}

// DeepSeek-style endpoints report cache hits as top-level `usage.prompt_cache_hit_tokens`, which the
// SDK ignores. undefined when absent; the SDK's non-zero number still wins in cacheTokensForStep.
export const compatibleCacheExtractor = {
  async extractMetadata({ parsedBody }: { parsedBody: unknown }) {
    return compatibleMetadata(readCacheHit(parsedBody));
  },
  createStreamExtractor() {
    let hit: number | undefined;
    return {
      processChunk(parsedChunk: unknown) {
        const h = readCacheHit(parsedChunk);
        if (h !== undefined) hit = h;
      },
      buildMetadata() { return compatibleMetadata(hit); },
    };
  },
};
function readCacheHit(parsed: unknown): number | undefined {
  const h = (parsed as any)?.usage?.prompt_cache_hit_tokens;
  return typeof h === 'number' && Number.isFinite(h) && h >= 0 ? h : undefined;
}
function compatibleMetadata(hit: number | undefined) {
  return hit === undefined ? undefined : { compatible: { cacheReadTokens: hit } };
}

// Never coerces a missing figure to 0.
export function providerCostFromMetadata(
  meta: Record<string, Record<string, unknown>> | undefined | null,
): number | undefined {
  // Two shapes: the OpenRouter provider's `usage.cost`, the extractor's `costUsd`.
  const own = meta?.[OPENROUTER_METADATA_KEY] as Record<string, any> | undefined;
  const cost = own?.usage?.cost ?? own?.costUsd;
  return typeof cost === 'number' && Number.isFinite(cost) ? cost : undefined;
}
