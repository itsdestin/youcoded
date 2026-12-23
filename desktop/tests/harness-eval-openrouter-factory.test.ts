import { describe, it, expect } from 'vitest';
import { makeOpenRouterFactory } from '../src/main/harness/eval/openrouter-factory';
import { openRouterCostExtractor } from '../src/main/harness/pricing';

// The evaluator builds its own OpenRouter handle (never provider-registry.ts), so its cost extractor needs its
// own pin, or every cell lacks `metrics.providerCostUsd`.
describe('makeOpenRouterFactory', () => {
  it('asks the SDK to read OpenRouter’s own per-request cost off the wire', async () => {
    const model = await makeOpenRouterFactory('sk-or-test', 'openai/gpt-4o')({} as any);
    expect((model as any).config.metadataExtractor).toBe(openRouterCostExtractor);
  });

  it('refuses to build a handle with no key, before any request', () => {
    expect(() => makeOpenRouterFactory('', 'openai/gpt-4o')).toThrow(/OpenRouter key/);
  });
});
