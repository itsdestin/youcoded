// The reasoning layer's public surface. See wire.ts for the effective-effort contract.
import type { ProfileProviderType } from '../capability-profile';
import type { ReasoningFacts } from '../../../shared/reasoning-types';
import { lowestEffort } from './effort';
import { resolveRequestReasoning, type ReasoningProviderOptions } from './wire';

export * from './effort';
export * from './facts';
export * from './wire';

/**
 * Provider options for a HELPER request (chat titles, compaction summaries): the lowest thinking the
 * model allows (Destin, 2026-12-18), so thinking cannot use up a short answer's allowance.
 * Nothing known about the model = nothing sent. Specialists doing real work do NOT use this: they
 * keep the chat's level.
 */
export function helperReasoning(o: {
  facts: ReasoningFacts | undefined; provider: ProfileProviderType; modelId: string; maxOutputTokens?: number; optionsKey?: string;
}): ReasoningProviderOptions {
  const effort = lowestEffort(o.facts);
  // No summaries request for a helper: nobody reads its thinking. lowestEffort undefined = no way to lower it.
  if (!effort) return {};
  return resolveRequestReasoning({ ...o, effort });
}
