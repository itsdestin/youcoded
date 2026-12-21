import { isOverflowWording, isCerebrasBodylessOverflow } from './overflow-patterns';
// Card #176 (Destin, overnight deck C-7, 2026-11-13: keep the 250k guess, but "handle the potential failure cases"):
// providers that refuse a too-long chat in their own WORDS rather than with the standard code. Each shape is anchored to the whole
// sentence and needs a 400, so no other invalid request can trigger a summary. Where each came from (tests/context-overflow-shapes.test.ts
// pins every one):
//  - OpenAI-style "This model's / endpoint's maximum context length is N tokens. However, you requested ..." — the wording DeepSeek,
//    OpenAI's older models, Groq, vLLM and OpenRouter's upstream passthrough use. DOCUMENTATION / COMMUNITY REPORT only (a DeepSeek reply
//    quoted in an n8n forum thread, 65536 / 73149 tokens); not captured from a real reply of ours.
//  - Mistral "Prompt contains N tokens ..., too large for model with M maximum context length" (code 3051). Community report only.
// Confirmed from real replies: only the openai-compatible `context_length_exceeded` code (captured 2026-10-21). OpenRouter's
// `metadata.error_type: context_length_exceeded` is in OpenRouter's own error table (documentation), as is Anthropic's message.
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

/** Overflow by status first, wording second (plan §4; pi's overflow-module caveat). The structured shapes below stay
 *  the precise path; this adds pi's provider wording table for everything they do not name, excluding rate-limit text. */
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
  // Anthropic (a user's own API key; its provider id is user-chosen, so match
  // the envelope, not the id). Its overflow has no code — only this documented
  // 400 message, "prompt is too long: <n> tokens > <max> maximum". Anchored to
  // that exact form so no other invalid_request_error can trigger a summary.
  // Not yet confirmed against a captured live response (a paid call).
  if (body.type === 'error' && body.error?.type === 'invalid_request_error'
      && (e.statusCode ?? e.status) === 400
      && /^prompt is too long: \d+ tokens > \d+ maximum$/.test(String(body.error?.message ?? ''))) return true;
  // The worded refusals: only for OpenRouter and custom OpenAI-compatible endpoints (where DeepSeek, Groq, Mistral and the like live).
  const worded = isWordedContextOverflow(e.statusCode ?? e.status ?? (typeof body.error?.code === 'number' ? body.error.code : undefined), body.error?.message);
  if (worded && (providerId === 'openrouter' || providerType === 'openai-compatible')) return true;
  if (providerId === 'openrouter') return body.error?.metadata?.error_type === 'context_length_exceeded';
  if (providerId === 'local') return body.error?.type === 'exceed_context_size_error';
  // ChatGPT ordinary /responses only: do not accept a bare code without the
  // structured response error and endpoint evidence.
  if (providerId === 'chatgpt') return body.error?.code === 'context_length_exceeded'
    && typeof e.url === 'string' && /\/responses(?:\?|$)/.test(e.url);
  // A custom endpoint (OpenAI-compatible, user-chosen id): the standard OpenAI envelope only — a 400
  // whose body is { error: { code: 'context_length_exceeded' } }. Captured 2026-10-21 through
  // @ai-sdk/openai-compatible: an unwrapped APICallError with statusCode 400 and that JSON in
  // responseBody. WHY gated on the TYPE: the id is random; WHY the exact code: this branch must never
  // turn another 400 into a summary.
  if (providerType === 'openai-compatible') return (e.statusCode ?? e.status) === 400 && body.error?.code === 'context_length_exceeded';
  return false;
}

/** The harness's own pre-send refusal ("the conversation cannot fit this model's window").
 *  WHY (fault 5, 2026-11-08): it was a plain Error, so the user got an unclassified failure card
 *  while the engine's identical refusal got "too long" + Summarise. `failureKind` is read by
 *  classifyFailure (provider-failure.ts) so both reach the user as the same kind and code. */
export class ContextCannotFitError extends Error {
  readonly failureKind = 'too-long' as const;
  constructor() { super('The conversation cannot fit this model’s context window.'); this.name = 'ContextCannotFitError'; }
}
