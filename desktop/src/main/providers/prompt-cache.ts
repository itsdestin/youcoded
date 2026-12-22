// Prompt-cache shaping. Anthropic caches only marked requests; OpenRouter's `session_id` pins the upstream
// holding the cache (openrouter.ai/docs/guides/best-practices/prompt-caching).
// A compaction summary changes tool_choice, which voids the MESSAGES cache: a tail marker there would pay to
// write history nothing reads. One TTL (1h) everywhere: mixed TTLs must be ordered longer-first.
import type { LanguageModelMiddleware } from 'ai';
import type { LanguageModelV4CallOptions } from '@ai-sdk/provider';
import { currentChatGptRequest } from './chatgpt-request-diagnostics';
import { ENV_OPEN } from '../harness/prompt-assembly';

const MARKER = { type: 'ephemeral', ttl: '1h' } as const;

export type PromptCacheProvider = 'anthropic' | 'openrouter' | 'openai';

/** Pure: the params rewrite, exported so tests can pin it without a model. */
export function applyPromptCache(
  params: LanguageModelV4CallOptions,
  o: { provider: PromptCacheProvider; modelId: string; cacheKey: string; purpose?: string },
): LanguageModelV4CallOptions {
  const tail = o.purpose !== 'summary';
  if (o.provider === 'anthropic') {
    // A mark on the last system block (covers tools too) plus the automatic tail marker. Both are needed: after a
    // compaction the tail's 20-position lookback finds nothing earlier.
    let lastSystem = -1;
    params.prompt.forEach((m, i) => { if (m.role === 'system') lastSystem = i; });
    const mark = <M extends LanguageModelV4CallOptions['prompt'][number]>(m: M): M =>
      ({ ...m, providerOptions: { ...m.providerOptions, anthropic: { ...m.providerOptions?.anthropic, cacheControl: MARKER } } });
    const prompt = params.prompt.flatMap((m, i) => {
      if (i !== lastSystem || m.role !== 'system') return [m];
      // Cache entries are reused only at marked boundaries. Splitting before <env> (changes every session) lets the
      // next conversation reuse the text above it. 3 markers of 4.
      const at = m.content.lastIndexOf(`\n\n${ENV_OPEN}`);
      if (at <= 0) return [mark(m)];
      return [mark({ ...m, content: m.content.slice(0, at) }), mark({ ...m, content: m.content.slice(at + 2) })];
    });
    const providerOptions = tail
      ? { ...params.providerOptions, anthropic: { ...params.providerOptions?.anthropic, cacheControl: MARKER } }
      : params.providerOptions;
    return { ...params, prompt, providerOptions };
  }
  // OpenAI caches automatically; `prompt_cache_key` routes to the machine holding the prefix. Sent on
  // summaries too: nothing is written at a premium.
  if (o.provider === 'openai') {
    return {
      ...params,
      providerOptions: { ...params.providerOptions, openai: { ...params.providerOptions?.openai, promptCacheKey: o.cacheKey } },
    };
  }
  // OpenRouter: these go verbatim into the body. Top-level `cache_control` works for Anthropic models only.
  const claude = o.modelId.startsWith('anthropic/');
  return {
    ...params,
    providerOptions: {
      ...params.providerOptions,
      openrouter: {
        ...params.providerOptions?.openrouter,
        session_id: o.cacheKey,
        ...(tail && claude ? { cache_control: MARKER } : {}),
      },
    },
  };
}

export function promptCacheMiddleware(o: { provider: PromptCacheProvider; modelId: string; cacheKey: string }): LanguageModelMiddleware {
  return {
    // The purpose comes from `withChatGptRequest`'s async context.
    transformParams: async ({ params }) => applyPromptCache(params, { ...o, purpose: currentChatGptRequest()?.purpose }),
  };
}
