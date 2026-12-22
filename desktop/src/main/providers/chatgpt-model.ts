// A middleware giving every ChatGPT-plan request what the Codex endpoint insists on, so the harness never
// learns the provider is special. No network or credentials here (see ChatGptAuth.fetch()).
import type { LanguageModelMiddleware } from 'ai';
import { bindChatGptRequest, type ChatGptRequestDiagnostics, type RequestPurpose } from './chatgpt-request-diagnostics';
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FinishReason,
  LanguageModelV4GenerateResult,
  LanguageModelV4Prompt,
  LanguageModelV4ResponseMetadata,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
  LanguageModelV4Usage,
  SharedV4ProviderMetadata,
  SharedV4Warning,
} from '@ai-sdk/provider';

/** Sent when there is no system text: the endpoint refuses empty `instructions`. */
export const CHATGPT_DEFAULT_INSTRUCTIONS = "You are YouCoded's assistant.";

/** Lets later steps carry encrypted reasoning. The SDK adds it only for models it knows are reasoning
 *  models, so it matters for new ids. */
const ENCRYPTED_REASONING = 'reasoning.encrypted_content';

/** The `providerOptions.openai` fields set here; loose because the SDK validates them itself. */
type OpenAIResponsesOptions = Record<string, unknown> & { include?: unknown };

/** `cacheKey` is the harness session id: the endpoint caches a conversation's prefix under it. */
export function chatGptMiddleware(cacheKey?: string, diagnostics?: ChatGptRequestDiagnostics): LanguageModelMiddleware {
  // Raw SDK parts keep missing-vs-zero usage; a demand-driven reader observes them without teeing
  // or buffering.
  const observedStream = async (doStream: () => PromiseLike<LanguageModelV4StreamResult>, signal?: AbortSignal, purpose: RequestPurpose = 'unknown') => {
    if (!diagnostics) return doStream();
    return bindChatGptRequest(diagnostics, cacheKey ?? 'unscoped', async context => {
      try {
        const result = await doStream();
        const reader = result.stream.getReader();
        const stream = new ReadableStream<LanguageModelV4StreamPart>({
          async pull(controller) {
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) { diagnostics.finish(context.attemptId, signal?.aborted ? 'aborted' : 'failed'); controller.close(); reader.releaseLock(); return; }
                if (value.type === 'raw') { diagnostics.observeRaw(context.attemptId, value.rawValue); continue; }
                controller.enqueue(value);
                return;
              }
            } catch (error) {
              diagnostics.finish(context.attemptId, signal?.aborted ? 'aborted' : 'failed');
              // Erroring the outer stream does not release the reader; keep the original error.
              try { await reader.cancel(); } catch { /* cleanup only */ }
              finally { reader.releaseLock(); }
              controller.error(error);
            }
          },
          async cancel(reason) {
            diagnostics.finish(context.attemptId, 'aborted');
            try { await reader.cancel(reason); } finally { reader.releaseLock(); }
          },
        }, { highWaterMark: 0 });
        return { ...result, stream };
      } catch (error) { diagnostics.finish(context.attemptId, signal?.aborted ? 'aborted' : 'failed'); throw error; }
    }, purpose);
  };
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => ({ ...transformParams(params, cacheKey), ...(diagnostics ? { includeRawChunks: true } : {}) }),
    wrapStream: ({ doStream, params }) => observedStream(doStream, params.abortSignal),
    // The endpoint refuses non-streaming calls, but titling uses `generateText`: stream and fold back.
    wrapGenerate: async ({ doStream, params }) => foldStream(await observedStream(doStream, params.abortSignal, 'title')),
  };
}

/** Pure: the params rewrite, exported so a test can pin it without a model. */
export function transformParams(
  params: LanguageModelV4CallOptions,
  cacheKey?: string,
): LanguageModelV4CallOptions {
  // The endpoint takes no system-role item; system text goes in `instructions`.
  const systemTexts = params.prompt
    .filter((m): m is Extract<LanguageModelV4Prompt[number], { role: 'system' }> => m.role === 'system')
    .map((m) => m.content.trim())
    .filter((t) => t.length > 0);
  const instructions = systemTexts.length > 0 ? systemTexts.join('\n\n') : CHATGPT_DEFAULT_INSTRUCTIONS;
  // Drop them ourselves too: the SDK's `remove` mode alone warns on every call.
  const prompt = params.prompt.filter((m) => m.role !== 'system');

  const existing = (params.providerOptions?.openai ?? {}) as OpenAIResponsesOptions;
  // Keep anything the caller already asked for in `include` and add ours once.
  const include = Array.isArray(existing.include) ? [...(existing.include as unknown[])] : [];
  if (!include.includes(ENCRYPTED_REASONING)) include.push(ENCRYPTED_REASONING);

  const openai: OpenAIResponsesOptions = {
    ...existing,
    // The endpoint refuses `store: true`; the app keeps its own transcript.
    store: false,
    instructions,
    systemMessageMode: 'remove',
    include,
    ...(cacheKey ? { promptCacheKey: cacheKey } : {}),
  };
  return {
    ...params,
    prompt,
    // The endpoint refuses `max_output_tokens` (HTTP 400). Explicit `undefined` overrides the spread.
    maxOutputTokens: undefined,
    // Cache affinity comes from the `session-id` header, not prompt_cache_key (as Codex does it).
    ...(cacheKey ? { headers: { ...params.headers, 'session-id': cacheKey, 'x-client-request-id': cacheKey } } : {}),
    providerOptions: { ...params.providerOptions, openai: openai as never },
  };
}

/** Drains a stream into a non-streaming result, joining text/reasoning deltas. An `error` part throws. */
export async function foldStream(result: {
  stream: ReadableStream<LanguageModelV4StreamPart>;
  request?: { body?: unknown };
  response?: { headers?: Record<string, string> };
}): Promise<LanguageModelV4GenerateResult> {
  const content: LanguageModelV4Content[] = [];
  // Open text/reasoning parts by stream id → the content entry being filled.
  const open = new Map<string, { type: 'text' | 'reasoning'; text: string; providerMetadata?: SharedV4ProviderMetadata }>();
  let finishReason: LanguageModelV4FinishReason = { unified: 'other', raw: undefined };
  let usage: LanguageModelV4Usage = {
    inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  };
  let providerMetadata: SharedV4ProviderMetadata | undefined;
  let warnings: SharedV4Warning[] = [];
  let response: LanguageModelV4ResponseMetadata | undefined;

  const reader = result.stream.getReader();
  // If we leave early, cancel: merely releasing the reader holds the socket until GC.
  let drained = false;
  try {
    while (true) {
      const { done, value: part } = await reader.read();
      if (done) { drained = true; break; }
      switch (part.type) {
        case 'stream-start':
          warnings = part.warnings;
          break;
        case 'response-metadata': {
          const { type: _t, ...meta } = part;
          response = { ...response, ...meta };
          break;
        }
        case 'text-start':
        case 'reasoning-start': {
          const entry = {
            type: part.type === 'text-start' ? 'text' as const : 'reasoning' as const,
            text: '',
            ...(part.providerMetadata ? { providerMetadata: part.providerMetadata } : {}),
          };
          open.set(part.id, entry);
          // Push now so the part keeps its place in the order it started.
          content.push(entry);
          break;
        }
        case 'text-delta':
        case 'reasoning-delta': {
          const entry = open.get(part.id);
          if (entry) {
            entry.text += part.delta;
            if (part.providerMetadata) entry.providerMetadata = { ...entry.providerMetadata, ...part.providerMetadata };
          }
          break;
        }
        case 'text-end':
        case 'reasoning-end': {
          const entry = open.get(part.id);
          if (entry && part.providerMetadata) entry.providerMetadata = { ...entry.providerMetadata, ...part.providerMetadata };
          open.delete(part.id);
          break;
        }
        case 'tool-input-start':
        case 'tool-input-delta':
        case 'tool-input-end':
          // Streaming-only progress for a tool call; the whole call follows as
          // a `tool-call` part, which is the one a generate result carries.
          break;
        case 'finish':
          finishReason = part.finishReason;
          usage = part.usage;
          if (part.providerMetadata) providerMetadata = part.providerMetadata;
          break;
        case 'raw':
          break;
        case 'error':
          throw part.error instanceof Error ? part.error : new Error(String(part.error));
        default:
          // tool-call, tool-result, tool-approval-request, file, source,
          // reasoning-file, custom — already complete parts, kept in order.
          content.push(part as LanguageModelV4Content);
      }
    }
  } finally {
    // cancel() also releases the lock. Its failure is ignored so it cannot replace the real error.
    if (drained) reader.releaseLock();
    else await reader.cancel().catch(() => { /* already gone */ });
  }

  return {
    content,
    finishReason,
    usage,
    warnings,
    ...(providerMetadata ? { providerMetadata } : {}),
    ...(result.request ? { request: result.request } : {}),
    ...(response || result.response?.headers
      ? { response: { ...response, ...(result.response?.headers ? { headers: result.response.headers } : {}) } }
      : {}),
  };
}
