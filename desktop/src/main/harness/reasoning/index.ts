// The reasoning layer's public surface. See wire.ts for the effective-effort contract.
import type { ProfileProviderType } from '../capability-profile';
import type { ReasoningFacts } from '../../../shared/reasoning-types';
import { lowestEffort } from './effort';
import { resolveRequestReasoning, type ReasoningProviderOptions } from './wire';

export * from './effort';
export * from './facts';
export * from './wire';

// For helper requests (titles, summaries): the lowest thinking, so it cannot empty a short answer.
// Unknown model = send nothing. Specialists keep the chat's level.
export function helperReasoning(o: {
  facts: ReasoningFacts | undefined; provider: ProfileProviderType; modelId: string; maxOutputTokens?: number; optionsKey?: string;
}): ReasoningProviderOptions {
  const effort = lowestEffort(o.facts);
  // Nobody reads a helper's thinking. undefined = no way to lower it.
  if (!effort) return {};
  return resolveRequestReasoning({ ...o, effort });
}
