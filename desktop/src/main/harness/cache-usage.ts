// Cache reads/writes for a step. The SDK maps only some providers' fields, so providerMetadata
// (pricing.ts extractors: OpenRouter writes, llama.cpp cache_n, DeepSeek-style hits) is the fallback;
// a non-zero SDK number wins.
import type { LanguageModelUsage } from 'ai';

export interface StepCacheTokens { cacheReadTokens: number; cacheCreationTokens: number }

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

export function cacheTokensForStep(
  usage: LanguageModelUsage | undefined,
  meta: Record<string, Record<string, unknown>> | undefined | null,
): StepCacheTokens {
  const sdkRead = count(usage?.inputTokenDetails?.cacheReadTokens);
  const sdkWrite = count(usage?.inputTokenDetails?.cacheWriteTokens);
  return {
    cacheReadTokens: sdkRead || count(meta?.local?.cacheReadTokens) || count(meta?.compatible?.cacheReadTokens),
    cacheCreationTokens: sdkWrite || count(meta?.openrouter?.cacheWriteTokens),
  };
}
