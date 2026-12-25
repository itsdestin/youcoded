import { isOverflowWording, isCerebrasBodylessOverflow } from './overflow-patterns';
// Providers that refuse a too-long chat in WORDS rather than with a code. Each pattern is anchored and needs a 400,
// so no other invalid request triggers a summary. These wordings (and OpenRouter's, Anthropic's) come from docs and
// community reports; only the openai-compatible code was captured from a real reply.
const OPENAI_STYLE = /^This (?:model's|endpoint's) maximum context length is \d+ tokens\./;
const MISTRAL_STYLE = /^Prompt contains \d+ tokens\b.*\btoo large for model with \d+ maximum context length/;
/** True for a 400 whose message is one of the worded refusals above. */
export function isWordedContextOverflow(status: unknown, message: unknown): boolean {
  if (status !== 400) return false;
  const m = String(message ?? '').trim();
  return OPENAI_STYLE.test(m) || MISTRAL_STYLE.test(m);
}

/** The harness's own verdict that a request that SUCCEEDED was really an overflow (z.ai: accepted an over-long
 *  request; MiMo: trimmed the prompt and left no room to answer). See overflow-patterns.ts silentOverflowKind. */
export class SilentContextOverflow extends Error {
  readonly failureKind = 'too-long' as const;
  constructor(readonly kind: 'accepted-over-window' | 'filled-window-no-room') { super('The provider accepted the request but the conversation fills the window.'); this.name = 'SilentContextOverflow'; }
}

/** The structured shapes are the precise path; then status, then pi's wording table (rate-limit text excluded). */
export function isContextOverflow(error: unknown, providerId: string, providerType?: string): boolean {
  const e = (error as any)?.lastError ?? error as any;
  if (e instanceof SilentContextOverflow) return true;
  if (structuredContextOverflow(e, providerId, providerType)) return true;
  if (!e || typeof e !== 'object') return false;
  const status: number | undefined = e.statusCode ?? e.status;
  if (status === 413) return true;   // HTTP 413 is a request-size overflow whatever the body says (pi, classifyFailure agrees)
  let parsed: any;
  try { parsed = typeof e.responseBody === 'string' ? JSON.parse(e.responseBody) : e.data; } catch { parsed = undefined; }
  const message = parsed?.error?.message ?? parsed?.message ?? e.message;
  return isOverflowWording(message, status) || isCerebrasBodylessOverflow(e.message, e.url);
}

// Intentionally narrow: the structured shapes each provider documents. Wording-only matches live in
// overflow-patterns.ts and are applied by isContextOverflow above.
function structuredContextOverflow(e: any, providerId: string, providerType?: string): boolean {
  if (!e || typeof e !== 'object') return false;
  if ([401, 402, 403, 429].includes(e.statusCode ?? e.status)) return false;
  let body: any;
  try { body = typeof e.responseBody === 'string' ? JSON.parse(e.responseBody) : e.data; }
  catch { return false; }
  if (!body || typeof body !== 'object') return false;
  // Anthropic: the provider id is user-chosen, so match the envelope. No code, only this documented
  // message, anchored (not confirmed against a live reply).
  if (body.type === 'error' && body.error?.type === 'invalid_request_error'
      && (e.statusCode ?? e.status) === 400
      && /^prompt is too long: \d+ tokens > \d+ maximum$/.test(String(body.error?.message ?? ''))) return true;
  // Worded refusals: only OpenRouter and custom OpenAI-compatible endpoints.
  const worded = isWordedContextOverflow(e.statusCode ?? e.status ?? (typeof body.error?.code === 'number' ? body.error.code : undefined), body.error?.message);
  if (worded && (providerId === 'openrouter' || providerType === 'openai-compatible')) return true;
  if (providerId === 'openrouter') return body.error?.metadata?.error_type === 'context_length_exceeded';
  if (providerId === 'local') return body.error?.type === 'exceed_context_size_error';
  // ChatGPT: require the /responses endpoint too, not a bare code.
  if (providerId === 'chatgpt') return body.error?.code === 'context_length_exceeded'
    && typeof e.url === 'string' && /\/responses(?:\?|$)/.test(e.url);
  // Custom endpoint: gated on TYPE (the id is random) and the exact code, so no other 400
  // becomes a summary.
  if (providerType === 'openai-compatible') return (e.statusCode ?? e.status) === 400 && body.error?.code === 'context_length_exceeded';
  return false;
}

/** The harness's pre-send refusal. `failureKind` makes classifyFailure show it like the engine's
 *  identical refusal ("too long" + Summarise). */
export class ContextCannotFitError extends Error {
  readonly failureKind = 'too-long' as const;
  /** `failureCode` when there is nothing older to summarise, so the card must not offer it. */
  constructor(readonly failureCode?: 'model-too-small' | 'message-too-long') { super('The conversation cannot fit this model’s context window.'); this.name = 'ContextCannotFitError'; }
}
