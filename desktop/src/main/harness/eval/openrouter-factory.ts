// ModelFactory for the review runner. Not provider-registry.ts: that reads the
// app's saved keys and ~/.youcoded, which this tool must never touch.
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { ModelFactory } from '../harness-session';
import { openRouterCostExtractor } from '../pricing';

const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

export function makeOpenRouterFactory(apiKey: string, modelId: string): ModelFactory {
  if (!apiKey) {
    throw new Error('No OpenRouter key. Set OPENROUTER_API_KEY in your environment before running the review battery.');
  }
  // No `includeUsage`: OpenRouter returns usage without it and calls the parameter deprecated.
  const provider = createOpenAICompatible({
    name: 'openrouter',
    baseURL: OPENROUTER_BASE_URL,
    apiKey,
    // Reads OpenRouter's billed `usage.cost` off the wire, into metrics.providerCostUsd.
    metadataExtractor: openRouterCostExtractor,
  });
  // The binding is ignored: one pinned model, so a roster typo cannot run another.
  return async () => provider(modelId);
}
