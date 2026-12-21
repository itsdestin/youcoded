// The ONE answer to "what kind of failure was this, and what may we do about it?"
// for a native turn's provider error (2026-10-21). Before this, three places
// decided independently: withRetry retried any 429/5xx and one network code,
// describeProviderError worded it, classifyProviderError named two sign-in
// cases. A spend cap was retried as if it were a rate limit, "Cannot connect
// to API" (a DNS or connect failure) was never retried at all, and every
// unrecognised error ended the turn with no way forward but a new message.
//
// WHY rules on documented shapes only (never on prose that merely mentions a
// word): a wrong "temporary" verdict retries something that can only fail
// again, and a wrong "account" verdict hides a retryable error behind a
// settings button. Anything unrecognised is 'unknown' — shown in the
// provider's own words, offered a Retry — which is never worse than today.
//
// Sources (each rule cites its own): Anthropic errors + rate limits
// (platform.claude.com/docs/en/api/errors, /api/rate-limits), OpenAI error
// codes (developers.openai.com/api/docs/guides/error-codes), OpenRouter errors
// (openrouter.ai/docs/api_reference/errors-and-debugging), Gemini API errors
// (ai.google.dev/gemini-api/docs/api-errors), and the AI SDK's own wrappers
// (@ai-sdk/provider-utils handleFetchError: "Cannot connect to API: …",
// "Failed to process successful response").

import { isWordedContextOverflow } from './context-overflow';
import { isOverflowWording } from './overflow-patterns';
import { log } from '../logger';

type FailureKind =
  /** Overload, rate limit, server error, network. Retried with backoff. */
  | 'temporary'
  /** Key, sign-in, credits, quota, spend cap, permission. Never retried. */
  | 'account'
  /** The request is too big for the model (context window / request bytes). */
  | 'too-long'
  /** Provider policy refused the request. Never retried unchanged. */
  | 'blocked'
  /** The local engine could not LOAD the model (card #333 round 3; verdicts come from engine/load-failure.ts, which
   *  read the engine's own words). Never retried by the ladder: a file the engine cannot read does not become
   *  readable by asking again. The code says which (newer-engine, file-missing, drive-away, damaged, ...). */
  | 'model-load'
  /** Not recognised. Not retried automatically; the user may Retry. */
  | 'unknown';

export interface ProviderFailure {
  kind: FailureKind;
  /** Stable machine code for the chat card (renderer picks wording/buttons). */
  code: string;
  /** Seconds the provider asked us to wait, when it said (retry-after). */
  retryAfterSec?: number;
}

/** Step-level retry waits for a temporary failure, when the provider names none:
 *  1, 2, 4, 8, 15, 30 s — about a minute in all. WHY this long (was 1/2/4 s): an
 *  Anthropic overload or a network blip routinely outlasts seven seconds, and
 *  ending the turn there threw away a turn a short wait would have finished. */
export const TEMPORARY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** The longest provider-requested wait we honour inside a turn. Longer, and the
 *  turn ends with the provider's words and a Retry instead of hanging silently. */
export const MAX_RETRY_AFTER_MS = 60_000;
/** A passing local-engine condition (not ready, busy) is retried only this many times - a short, bounded wait,
 *  not the minute-long ladder a cloud outage gets (round 3). */
const MAX_LOAD_BUSY_RETRIES = 2;

/** How long to wait before retry number `attempt`, or null to give up: only a
 *  TEMPORARY failure is retried (an account, too-long or blocked one can only
 *  fail again), at most delays.length times, honouring the provider's
 *  retry-after up to MAX_RETRY_AFTER_MS. */
export function retryWaitMs(error: unknown, attempt: number, delays: readonly number[]): number | null {
  const failure = classifyFailure(error);
  // A confirmed-offline failure is never retried by the ladder (card #236): the person presses Try again.
  if (failure.kind !== 'temporary' || failure.code === 'no-internet' || attempt >= delays.length) return null;
  if (failure.code === 'load-busy' && attempt >= MAX_LOAD_BUSY_RETRIES) return null;
  return failure.retryAfterSec !== undefined ? Math.min(failure.retryAfterSec * 1000, MAX_RETRY_AFTER_MS) : delays[attempt];
}

/** setTimeout that ends early (without throwing) when `signal` aborts — so Stop
 *  during a retry wait takes effect at once rather than after the wait. */
export function abortableDelay(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}

const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE',
  'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

function parseBody(e: any): any {
  // WHY the raw body is read for a model-load verdict (card #333 round 3): the AI SDK's parsed `data` keeps only the
  // fields its error schema knows, so it dropped our `metadata.loadFailure` and every permanent failure fell to
  // "unknown". The raw text still has it.
  if (typeof e?.responseBody === 'string' && e.responseBody.includes('model_load_failed')) {
    try { return JSON.parse(e.responseBody); } catch { /* fall through to the parsed data */ } // benign: falls back to e.data
  }
  if (e?.data && typeof e.data === 'object') return e.data;
  if (typeof e?.responseBody === 'string') { try { return JSON.parse(e.responseBody); } catch { /* not JSON */ } }
  return undefined;
}

function header(e: any, name: string): string | undefined {
  const h = e?.responseHeaders;
  if (!h || typeof h !== 'object') return undefined;
  const hit = Object.keys(h).find((k) => k.toLowerCase() === name);
  return hit && typeof h[hit] === 'string' ? h[hit] : undefined;
}

/** retry-after in seconds, or undefined. Accepts both the delta-seconds and
 *  the HTTP-date forms (RFC 9110); a past or absurd value is ignored. */
export function retryAfterSeconds(e: any, now = Date.now()): number | undefined {
  // WHY retry-after-ms first (2026-12-18; pi's provider-retry module, the OpenAI SDKs send it): it is the same ask in
  // milliseconds, finer than whole seconds, and a provider that sends both means the milliseconds.
  const ms = Number(header(e?.lastError ?? e, 'retry-after-ms'));
  if (Number.isFinite(ms) && ms > 0 && ms < 86_400_000) return ms / 1000;
  const raw = header(e?.lastError ?? e, 'retry-after');
  if (!raw) return undefined;
  const n = Number(raw);
  if (Number.isFinite(n)) return n > 0 && n < 86_400 ? n : undefined;
  const at = Date.parse(raw);
  const s = Number.isFinite(at) ? (at - now) / 1000 : NaN;
  return s > 0 && s < 86_400 ? s : undefined;
}

function networkCodeOf(e: any): string | undefined {
  for (let x = e, depth = 0; x && depth < 4; x = x.cause, depth++) {
    if (typeof x.code === 'string' && NETWORK_CODES.has(x.code)) return x.code;
  }
  return undefined;
}

/** True when the failed request went to THIS machine or the local network (the local engine, Ollama,
 *  LM Studio, a LAN server). WHY (card #236 review F3): such a failure is the local server being down, not the
 *  internet — blaming the connection there would invent a cause, and local models are meant to work offline.
 *  Reads the request address the AI SDK puts on its error (`url`), never the message. */
export function failedAgainstLocalServer(error: unknown, providerType?: string): boolean {
  if (providerType === 'local-engine') return true;
  const e: any = (error as any)?.lastError ?? error;
  let host = '';
  try { host = new URL(String(e?.url ?? '')).hostname.replace(/^\[|\]$/g, ''); } catch { return false; }
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  const m = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const a = Number(m[1]); const b = Number(m[2]);
  return a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** A network failure the app's own connection check confirmed (card #236): the computer is offline.
 *  Thrown by the harness's retry layer so the turn ends at once instead of waiting out the ladder. */
export class NoInternetError extends Error {
  readonly noInternet = true;
  constructor(readonly cause: unknown) { super('No internet connection.'); this.name = 'NoInternetError'; }
}

export function classifyFailure(error: unknown): ProviderFailure {
  const e: any = (error as any)?.lastError ?? error;
  if (!e || typeof e !== 'object') return { kind: 'unknown', code: 'unknown' };
  // Still a TEMPORARY failure (Try again is right) but with its own code, which the chat draws as the red No internet card.
  if (e.noInternet === true) return { kind: 'temporary', code: 'no-internet' };
  // Codes an earlier layer already decided (OpenRouter's ProviderAccountError,
  // ChatGPT sign-in) — those layers read the provider's real answer.
  // The harness's own pre-send "cannot fit" refusal (context-overflow.ts) is the same kind and code as the
  // engine's refusal below, so both show one card with Summarise (fault 5).
  if (e.failureKind === 'too-long') return { kind: 'too-long', code: 'context-too-long' };
  if (typeof e.errorCode === 'string') return { kind: 'account', code: e.errorCode };

  const status: number | undefined = e.statusCode ?? e.status;
  const body = parseBody(e);
  const err = body?.error ?? body;
  // The local engine's own verdict on a failed LOAD (engine-manager swaps it into the router's bare 500). Read
  // before the generic 5xx rule below, which would call it a passing server error and retry it.
  if (err?.type === 'model_load_failed') {
    const v = err?.metadata?.loadFailure;
    if (v?.kind === 'temporary') return { kind: 'temporary', code: 'load-busy' };
    return { kind: 'model-load', code: typeof v?.code === 'string' ? v.code : 'unknown-load-failure' };
  }
  const type = typeof err?.type === 'string' ? err.type : undefined;
  const codeField = typeof err?.code === 'string' ? err.code : typeof err?.status === 'string' ? err.status : undefined;
  const message = String(err?.message ?? body?.message ?? e.message ?? '');
  const orType = typeof err?.metadata?.error_type === 'string' ? err.metadata.error_type : undefined;
  const retryAfterSec = retryAfterSeconds(e);
  const temporary = (code: string): ProviderFailure => ({ kind: 'temporary', code, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) });

  // ── Too long ──────────────────────────────────────────────────────────
  // Anthropic 400 "prompt is too long", 413 request_too_large; OpenAI/OpenRouter
  // context_length_exceeded; llama.cpp exceed_context_size_error.
  if (status === 413 || type === 'request_too_large') return { kind: 'too-long', code: 'request-too-large' };
  if (codeField === 'context_length_exceeded' || orType === 'context_length_exceeded'
    || type === 'exceed_context_size_error' || /^prompt is too long: \d+ tokens > \d+ maximum$/.test(message)
    // Card #176: the worded refusals (DeepSeek, Mistral, ...) get the same card and Summarise button.
    || isWordedContextOverflow(status, message)
    // Plan §4 (2026-12-18): pi's provider wording table, second to the status/structured checks above; rate-limit
    // wording is excluded inside isOverflowWording, so a throttle never becomes a summary.
    || isOverflowWording(message, status)) {
    return { kind: 'too-long', code: 'context-too-long' };
  }

  // ── Account ───────────────────────────────────────────────────────────
  // Anthropic spend cap: 429 rate_limit_error WITHOUT retry-after, details code
  // enforced_spend_limit_reached; a user-set limit is a 400 "You have reached
  // your specified … API usage limits". OpenAI insufficient_quota (also a 429).
  if (err?.details?.error_code === 'enforced_spend_limit_reached') return { kind: 'account', code: 'spend-limit' };
  if (/^You have reached your specified (workspace )?API usage limits/.test(message)) return { kind: 'account', code: 'spend-limit' };
  if (codeField === 'insufficient_quota' || type === 'insufficient_quota') return { kind: 'account', code: 'quota-exhausted' };
  if (status === 402 || type === 'billing_error') return { kind: 'account', code: 'out-of-credits' };
  if (status === 401 || type === 'authentication_error' || codeField === 'invalid_api_key') return { kind: 'account', code: 'key-rejected' };
  // OpenRouter 403 is also its moderation block — told apart by metadata.reasons.
  if (status === 403 && Array.isArray(err?.metadata?.reasons)) return { kind: 'blocked', code: 'moderation' };
  if (status === 403 || type === 'permission_error' || codeField === 'PERMISSION_DENIED') return { kind: 'account', code: 'no-access' };
  if (status === 404 || type === 'not_found_error' || codeField === 'model_not_found') return { kind: 'account', code: 'model-unavailable' };

  // ── Blocked ───────────────────────────────────────────────────────────
  if (codeField === 'content_filter' || codeField === 'content_policy_violation' || orType === 'moderation') {
    return { kind: 'blocked', code: 'policy' };
  }

  // ── Temporary ─────────────────────────────────────────────────────────
  if (status === 529 || type === 'overloaded_error') return temporary('overloaded');
  if (status === 429 || type === 'rate_limit_error' || codeField === 'RESOURCE_EXHAUSTED') return temporary('rate-limited');
  if (status === 408 || status === 409) return temporary('provider-timeout');
  if (status !== undefined && status >= 500 && status < 600) return temporary('server-error');
  // OpenRouter delivers a mid-stream upstream failure as an SSE error chunk on a
  // 200 response; its envelope carries error.code as a NUMBER (the upstream status).
  if (typeof err?.code === 'number' && (err.code === 429 || err.code === 408 || err.code === 529 || (err.code >= 500 && err.code < 600))) {
    return temporary('upstream-error');
  }
  // The AI SDK's own network wrapper, and raw network codes from fetch/undici.
  if (/^Cannot connect to API:/.test(String(e.message ?? '')) || networkCodeOf(e)) return temporary('network');
  // A 2xx whose body the SDK could not parse — a cut-off or garbled response.
  // Seen in the app log on background specialists (2026-10-20). Retrying the
  // same request is safe (nothing was accepted) and usually succeeds.
  if (e.message === 'Failed to process successful response') return temporary('garbled-response');

  return { kind: 'unknown', code: 'unknown' };
}

/** Sort a turn-ending failure and leave one line in ~/.claude/desktop.log.
 *  WHY (2026-10-21): `session-error` was display-only then (it is now saved with the
 *  transcript, 2026-12-21) — so a reported "stuck conversation" left no trace to diagnose; the
 *  session that fixed it found the conversation only by elimination. Kind, code
 *  and HTTP status only: never the message, which can quote the conversation. */
export function logTurnFailure(sessionId: string, error: unknown): ProviderFailure {
  const failure = classifyFailure(error);
  const e: any = (error as any)?.lastError ?? error;
  // WHY the NUMBERS of a too-long refusal (2026-11-09): a local turn ended "too long" with
  // ~22.6k of a 32k window used, and the log held only kind/code, so whether the engine
  // counted the prompt, the reply allowance or something else could not be told. Only the
  // digits are kept ("request (34100 tokens) exceeds … (32768 tokens)" → [34100, 32768]):
  // the trace stays content-free, as the test for this function requires.
  const tokenCounts = failure.kind === 'too-long'
    ? (String(e?.responseBody ?? e?.message ?? '').match(/\d{3,7}/g) ?? []).slice(0, 4).map(Number)
    : [];
  log('WARN', 'HarnessSession', 'turn ended with a provider error', { sessionId, kind: failure.kind, code: failure.code, status: e?.statusCode ?? e?.status, ...(tokenCounts.length ? { tokenCounts } : {}) });
  return failure;
}
