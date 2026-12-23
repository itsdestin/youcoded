// The ONE answer to "what kind of provider failure was this, and what may we do?" Rules match documented
// shapes only: a wrong 'temporary' retries a hopeless request, a wrong 'account' hides a retryable one.
// Anything else is 'unknown'. Shapes come from the providers' error docs and @ai-sdk/provider-utils' wrappers.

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
  /** The local engine could not load the model (verdicts from engine/load-failure.ts). Never retried. */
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

/** Waits when the provider names none, about a minute in all: overloads and network blips routinely outlast a
 *  few seconds. */
export const TEMPORARY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** Longest provider-requested wait honoured inside a turn; beyond it, end with Retry rather than hang. */
export const MAX_RETRY_AFTER_MS = 60_000;
/** A busy or unready local engine gets a short wait, not the cloud-outage ladder. So does a reply with no finish
 *  signal: a server that never sends one would be re-run every time. */
const SHORT_RETRY_CODES = new Set(['load-busy', 'unfinished']);
const MAX_SHORT_RETRIES = 2;

/** A model app on this computer or network with nothing listening: the connection is refused at once, so waiting
 *  a minute cannot help. Not the built-in engine, which refuses briefly while it restarts. */
function refusedByLocalApp(error: unknown, providerType?: string): boolean {
  const e: any = (error as any)?.lastError ?? error;
  return providerType === 'openai-compatible' && networkCodeOf(e) === 'ECONNREFUSED' && failedAgainstLocalServer(e);
}

/** The card's line for that, naming the app when its own address says which, else the service as added; null otherwise. */
export function closedLocalAppLine(error: unknown, providerType?: string, serviceName?: string): string | null {
  if (!refusedByLocalApp(error, providerType)) return null;
  const e: any = (error as any)?.lastError ?? error;
  const url = new URL(String(e.url));
  // Default ports on this computer only (endpoint-detectors.ts); elsewhere the port says nothing.
  const here = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (here && url.port === '1234') return "LM Studio isn't running, or its server is off. Open it, then Try again.";
  if (here && url.port === '11434') return "Ollama isn't running. Open it, then Try again.";
  return serviceName
    ? `Couldn't reach ${serviceName}. Check that it is running, then Try again.`
    : "The model server isn't running. Start it, then Try again.";
}

/** Wait before retry `attempt`, or null to give up. Only 'temporary' failures are retried. */
export function retryWaitMs(error: unknown, attempt: number, delays: readonly number[], providerType?: string): number | null {
  const failure = classifyFailure(error);
  // Confirmed offline: the person presses Try again.
  if (failure.kind !== 'temporary' || failure.code === 'no-internet' || failure.code === 'long-wait' || attempt >= delays.length) return null;
  if ((SHORT_RETRY_CODES.has(failure.code) || refusedByLocalApp(error, providerType)) && attempt >= MAX_SHORT_RETRIES) return null;
  return failure.retryAfterSec !== undefined ? failure.retryAfterSec * 1000 : delays[attempt];
}

/** The card's line for a wait too long to sit through. A clock time, because the card stays in the chat. */
export function longWaitLine(retryAfterSec: number, now = Date.now()): string {
  const at = new Date(now + retryAfterSec * 1000);
  const sameDay = at.toDateString() === new Date(now).toDateString();
  const when = at.toLocaleString('en-US', { ...(sameDay ? {} : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' });
  return `The provider asked to wait. Try again after ${when}.`;
}

/** Ends early (without throwing) on abort, so Stop takes effect during a retry wait. */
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
  // The AI SDK's parsed `data` drops fields outside its schema (our `metadata.loadFailure`); the raw text has them.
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

/** Seconds or HTTP-date (RFC 9110); past or absurd values are ignored. */
export function retryAfterSeconds(e: any, now = Date.now()): number | undefined {
  // retry-after-ms wins: a provider that sends both means the finer one.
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

/** Did the request go to this machine or the LAN? Then the server is down, not the internet. Reads the error's
 *  `url`, never its message. */
function failedAgainstLocalServer(error: unknown, providerType?: string): boolean {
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

/** The app's own check confirmed the computer is offline; thrown so the turn ends at once. */
export class NoInternetError extends Error {
  readonly noInternet = true;
  constructor(readonly cause: unknown) { super('No internet connection.'); this.name = 'NoInternetError'; }
}

// "This model cannot take tools", in the words of Ollama, OpenRouter, vLLM and llama.cpp without --jinja. The bare
// "tools are not supported" form must open its sentence: "Parallel tool calls ..." / "Built-in tools ..." refuse one
// feature, and matching them would take every tool away from a model that has them.
const TOOLS_REFUSED = /does not support tools|no endpoints found that support tool use|tool choice requires --enable-auto-tool-choice|tools param requires --jinja|(?:^|[.:;]\s+|function calling (?:and |or )?)tool(?:s| use| calling| calls?) (?:is|are) not supported/i;

/** Did the provider refuse the request only because it offered tools? The session then asks again without them. */
export function isToolsRefusal(error: unknown): boolean {
  const e: any = (error as any)?.lastError ?? error;
  if (!e || typeof e !== 'object') return false;
  const status: number | undefined = e.statusCode ?? e.status;
  if (status === 401 || status === 402 || status === 429) return false;
  const body = parseBody(e);
  return TOOLS_REFUSED.test(String(body?.error?.message ?? body?.error ?? body?.message ?? '')) || TOOLS_REFUSED.test(String(e.message ?? ''));
}

/** `providerType` settles "was that server on this computer?" for errors that carry no url. */
export function classifyFailure(error: unknown, providerType?: string): ProviderFailure {
  const e: any = (error as any)?.lastError ?? error;
  if (!e || typeof e !== 'object') return { kind: 'unknown', code: 'unknown' };
  // Temporary, with its own code for the No internet card.
  if (e.noInternet === true) return { kind: 'temporary', code: 'no-internet' };
  // Codes an earlier layer already decided. The pre-send "cannot fit" refusal shares one card with the engine's.
  if (e.failureKind === 'too-long') return { kind: 'too-long', code: e.failureCode ?? 'context-too-long' };
  if (typeof e.errorCode === 'string') return { kind: 'account', code: e.errorCode };
  // The app's own engine (engine-supervisor.ts): restarting it is the fix, not another try.
  if (e.engineFailure) return { kind: 'unknown', code: e.engineFailure === 'crashed' ? 'engine-stopped' : 'engine-start' };
  // The watchdog already waited twice: 'unknown' so the retry ladder leaves it, with its own code for the card.
  if (e.name === 'StreamStallError') return { kind: 'unknown', code: 'no-answer' };

  const status: number | undefined = e.statusCode ?? e.status;
  const body = parseBody(e);
  const err = body?.error ?? body;
  // The engine's load verdict: read before the 5xx rule, which would retry it.
  if (err?.type === 'model_load_failed') {
    const v = err?.metadata?.loadFailure;
    if (v?.kind === 'temporary') return { kind: 'temporary', code: 'load-busy' };
    return { kind: 'model-load', code: typeof v?.code === 'string' ? v.code : 'unknown-load-failure' };
  }
  const type = typeof err?.type === 'string' ? err.type : undefined;
  const codeField = typeof err?.code === 'string' ? err.code : typeof err?.status === 'string' ? err.status : undefined;
  const message = String(err?.message ?? body?.message ?? e.message ?? '');
  const orType = typeof err?.metadata?.error_type === 'string' ? err.metadata.error_type : undefined;
  const google = status === 429 ? googleQuota(e) : undefined;
  const retryAfterSec = retryAfterSeconds(e) ?? google?.retryAfterSec;
  const temporary = (code: string): ProviderFailure => ({
    // Longer than a turn should sit: not retried, and the card says when.
    kind: 'temporary', code: (retryAfterSec ?? 0) * 1000 > MAX_RETRY_AFTER_MS ? 'long-wait' : code,
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
  });

  // ── Too long ──────────────────────────────────────────────────────────
  // Anthropic 400 "prompt is too long", 413 request_too_large; OpenAI/OpenRouter
  // context_length_exceeded; llama.cpp exceed_context_size_error.
  if (status === 413 || type === 'request_too_large') return { kind: 'too-long', code: 'request-too-large' };
  if (codeField === 'context_length_exceeded' || orType === 'context_length_exceeded'
    || type === 'exceed_context_size_error' || /^prompt is too long: \d+ tokens > \d+ maximum$/.test(message)
    // Refusals only worded (DeepSeek, Mistral, ...). isOverflowWording excludes rate-limit wording.
    || isWordedContextOverflow(status, message)
    || isOverflowWording(message, status)) {
    return { kind: 'too-long', code: 'context-too-long' };
  }

  // Before the account rules (OpenRouter says it as a 404) and the 5xx rule (llama.cpp says it as a 500): retrying
  // the same request cannot help.
  if (isToolsRefusal(e)) return { kind: 'unknown', code: 'tools-unsupported' };

  // ── Account ───────────────────────────────────────────────────────────
  // Spend caps and empty quota arrive as 429 or 400, so they are read before the rate-limit rules.
  if (err?.details?.error_code === 'enforced_spend_limit_reached') return { kind: 'account', code: 'spend-limit' };
  if (/^You have reached your specified (workspace )?API usage limits/.test(message)) return { kind: 'account', code: 'spend-limit' };
  if (google?.usedUp) return { kind: 'account', code: 'quota-exhausted' };
  if (codeField === 'insufficient_quota' || type === 'insufficient_quota') return { kind: 'account', code: 'quota-exhausted' };
  if (status === 402 || type === 'billing_error') return { kind: 'account', code: 'out-of-credits' };
  // Anthropic answers an unfunded key with a plain 400 invalid_request_error: only its sentence tells it apart.
  if (status === 400 && message.startsWith('Your credit balance is too low')) return { kind: 'account', code: 'out-of-credits' };
  // The raw body: the AI SDK's parsed `data` drops Google's details.
  if (status === 400 && typeof e.responseBody === 'string' && e.responseBody.includes('API_KEY_INVALID')) {
    try { if (isGoogleBadKey(JSON.parse(e.responseBody))) return { kind: 'account', code: 'key-rejected' }; } catch { /* benign: not JSON, so not Google's shape */ }
  }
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
  // openRouterTurnFetch sends this 402 on as a 429 so it is retried; it is credit, not sending speed.
  if (status === 429 && err?.metadata?.limit_source === 'openrouter_in_flight_budget') return temporary('credit-held');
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
  if (/^Cannot connect to API:/.test(String(e.message ?? '')) || networkCodeOf(e)) {
    // Down here, not out there: the card must not send the person to check their internet.
    return temporary(failedAgainstLocalServer(e, providerType) ? 'local-unreachable' : 'network');
  }
  // A 2xx with a cut-off or garbled body: safe to retry, nothing was accepted.
  if (e.message === 'Failed to process successful response') return temporary('garbled-response');
  // The OpenAI-compatible library's words when the connection closes before the reply says it is done.
  if (e.message === 'Response stream ended without a finish reason.') return temporary('unfinished');

  return { kind: 'unknown', code: 'unknown' };
}

/** Google's 429 names the quota and the wait in error.details, read from the raw body (the SDK's parsed `data`
 *  drops them). A daily quota, or one of zero, will not come back by retrying. */
function googleQuota(e: any): { usedUp: boolean; retryAfterSec?: number } | undefined {
  if (typeof e?.responseBody !== 'string' || !e.responseBody.includes('google.rpc.')) return undefined;
  let details: any;
  try { details = JSON.parse(e.responseBody)?.error?.details; } catch { return undefined; } // benign: not Google's shape
  if (!Array.isArray(details)) return undefined;
  const usedUp = details.some((d) => Array.isArray(d?.violations)
    && d.violations.some((v: any) => String(v?.quotaId ?? '').includes('PerDay') || v?.quotaValue === '0'));
  const wait = parseFloat(details.find((d) => typeof d?.retryDelay === 'string')?.retryDelay ?? '');
  return { usedUp, ...(wait > 0 && wait < 86_400 ? { retryAfterSec: wait } : {}) };
}

/** Google answers a mistyped key with 400, not 401; only this reason code tells it apart. */
export function isGoogleBadKey(body: unknown): boolean {
  const details = (body as any)?.error?.details;
  return Array.isArray(details) && details.some((d) => d?.reason === 'API_KEY_INVALID');
}

/** Sorts a turn-ending failure and logs one line: kind, code and status only, never the message (it can quote
 *  the conversation). */
export function logTurnFailure(sessionId: string, error: unknown, providerType?: string): ProviderFailure {
  const failure = classifyFailure(error, providerType);
  const e: any = (error as any)?.lastError ?? error;
  // For too-long, keep only the digits, to tell what the engine counted.
  const tokenCounts = failure.kind === 'too-long'
    ? (String(e?.responseBody ?? e?.message ?? '').match(/\d{3,7}/g) ?? []).slice(0, 4).map(Number)
    : [];
  log('WARN', 'HarnessSession', 'turn ended with a provider error', { sessionId, kind: failure.kind, code: failure.code, status: e?.statusCode ?? e?.status, ...(tokenCounts.length ? { tokenCounts } : {}) });
  return failure;
}
