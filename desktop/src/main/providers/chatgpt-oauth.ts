/**
 * Sign in with ChatGPT: the pure helpers (no I/O, no state), used by `chatgpt-auth.ts`. Real reply
 * shapes are the fixtures in tests/fixtures/chatgpt/.
 *
 * Security: never put a token in an Error message or a log.
 */

import { createHash } from 'crypto';
import type { CatalogModel } from '../../shared/provider-types';
import { factsFromChatGpt } from '../harness/reasoning/facts';
import type { ChatGptUsageExtras } from '../../shared/usage-types';
import { CHATGPT_APP_LIMIT_MESSAGE, chatGptLimitMessage, type ChatGptRouteName, type ChatGptUsage } from '../../shared/chatgpt-types';

/** The Codex CLI's public OAuth client id. No secret (PKCE), so safe to ship. */
export const CHATGPT_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const CHATGPT_AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize';
export const CHATGPT_TOKEN_URL = 'https://auth.openai.com/oauth/token';
/** Registered on OpenAI's side, so the app must listen on exactly port 1455. */
export const CHATGPT_REDIRECT_URI = 'http://localhost:1455/auth/callback';
export const CHATGPT_SCOPE = 'openid profile email offline_access';

const CHATGPT_BACKEND = 'https://chatgpt.com/backend-api';
/** The `baseURL` handed to @ai-sdk/openai's Responses model. */
export const CHATGPT_CODEX_BASE_URL = `${CHATGPT_BACKEND}/codex`;
export const CHATGPT_USAGE_URL = `${CHATGPT_BACKEND}/wham/usage`;
export const CHATGPT_ACCOUNTS_CHECK_URL = `${CHATGPT_BACKEND}/wham/accounts/check`;
/** Rows are gated on `client_version`; the app's own version lists more than the Codex CLI's. */
export function chatGptModelsUrl(clientVersion: string): string {
  return `${CHATGPT_BACKEND}/codex/models?client_version=${encodeURIComponent(clientVersion)}`;
}

// The OFFICIAL route: OpenAI's "Sign in with ChatGPT". Built in but OFF; the Codex route above keeps free plans
// and usage bars but may be closed at any time. Copy nothing from their @siwc/local SDK (noncommercial licence).

export type ChatGptRoute = ChatGptRouteName;

export const CHATGPT_OFFICIAL_AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize';
export const CHATGPT_OFFICIAL_TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token';
export const CHATGPT_OFFICIAL_REVOKE_URL = 'https://auth.openai.com/api/accounts/oauth/revoke';
/** Both the token `resource` and the base of every plan request. */
export const CHATGPT_OFFICIAL_BASE_URL = 'https://api.openai.com/v1';
/** Same manifest row shape as `/codex/models` (measured), so `parseModelsManifest` reads it. */
export const CHATGPT_OFFICIAL_MODELS_URL = `${CHATGPT_OFFICIAL_BASE_URL}/models`;
/** `chatgpt.tokens.use.direct` is the plan-usage grant; the user can refuse it separately. */
const CHATGPT_OFFICIAL_SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
export const CHATGPT_PLAN_USAGE_SCOPE = 'chatgpt.tokens.use.direct';
/** A first sign-in registers the app on the fly: this placeholder id plus the app's name. */
const CHATGPT_DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
/** The name OpenAI's consent screen and ChatGPT Settings → Usage show. Never vary it. */
const CHATGPT_OFFICIAL_APP_NAME = 'YouCoded';

/** The URL the browser opens on the official route. `clientId` is the id an
 *  earlier sign-in was issued; without one the round registers anew. */
export function buildOfficialAuthorizeUrl(opts: {
  state: string; challenge: string; nonce: string; redirectUri: string; hostId: string; clientId?: string;
}): string {
  const url = new URL(CHATGPT_OFFICIAL_AUTHORIZE_URL);
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: opts.clientId ?? CHATGPT_DYNAMIC_CLIENT_ID,
    redirect_uri: opts.redirectUri,
    scope: CHATGPT_OFFICIAL_SCOPE,
    resource: CHATGPT_OFFICIAL_BASE_URL,
    state: opts.state,
    nonce: opts.nonce,
    code_challenge: opts.challenge,
    code_challenge_method: 'S256',
    ext_agent_host_id: opts.hostId,
  };
  if (!opts.clientId) params.agent_name_hint = CHATGPT_OFFICIAL_APP_NAME;
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

export function officialExchangeBody(opts: { code: string; verifier: string; clientId: string; redirectUri: string }): string {
  return new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: opts.clientId,
    code: opts.code,
    code_verifier: opts.verifier,
    redirect_uri: opts.redirectUri,
    resource: CHATGPT_OFFICIAL_BASE_URL,
  }).toString();
}

/** The refresh token ROTATES on this route (measured): the caller must store the new one. */
export function officialRefreshBody(opts: { refreshToken: string; clientId: string }): string {
  return new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: opts.clientId,
    refresh_token: opts.refreshToken,
    resource: CHATGPT_OFFICIAL_BASE_URL,
  }).toString();
}

export function officialRevokeBody(opts: { refreshToken: string; clientId: string }): string {
  return new URLSearchParams({ token: opts.refreshToken, token_type_hint: 'refresh_token', client_id: opts.clientId }).toString();
}

/** Official route: the account comes from the id token alone (the access token is opaque). Null when
 *  missing, for another client, or for another sign-in round (nonce). */
export function officialAccountFromIdToken(idToken: string | undefined, expected: { clientId: string; nonce?: string }): ChatGptAccountClaims | null {
  const id = decodeJwtClaims(idToken);
  const sub = asString(id?.sub);
  if (!id || !sub) return null;
  const aud = id.aud;
  const audOk = Array.isArray(aud) ? aud.includes(expected.clientId) : aud === expected.clientId;
  if (!audOk) return null;
  if (expected.nonce !== undefined && id.nonce !== expected.nonce) return null;
  return { accountId: sub, plan: '', email: asString(id.email) ?? '' };
}

/** What the registry throws when a ChatGPT model is picked while signed out. */
export const CHATGPT_SIGN_IN_REQUIRED_MESSAGE =
  'Sign in with ChatGPT in Assistant settings → Cloud providers to use this model.';
/** A saved sign-in made on the other route. */
export const CHATGPT_SIGN_IN_AGAIN_MESSAGE =
  'ChatGPT sign-in has changed — sign in again in Assistant settings → Cloud providers to keep using it.';
/** What a turn ends with when a refresh can no longer fix a 401. */
export const CHATGPT_SIGN_IN_EXPIRED_MESSAGE =
  'Your ChatGPT sign-in has expired — sign in again in Assistant settings → Cloud providers.';

// ---------------------------------------------------------------------------
// PKCE and the authorize URL
// ---------------------------------------------------------------------------

/** Injected source of randomness (`crypto.randomBytes` in production) so a
 *  test can make the verifier deterministic and still check the maths. */
export type RandomBytesFn = (size: number) => Uint8Array;

function base64url(bytes: Uint8Array | Buffer): string {
  return Buffer.from(bytes).toString('base64url');
}

/** PKCE pair. The S256 challenge hashes the verifier STRING, not the raw random bytes. */
export function generatePkce(randomBytes: RandomBytesFn): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/** The `state` that ties the browser's callback to this sign-in round. 16
 *  random bytes as hex; the listener rejects any callback whose state differs. */
export function generateState(randomBytes: RandomBytesFn): string {
  return Buffer.from(randomBytes(16)).toString('hex');
}

/** The two trailing flags are what the Codex CLI sends; keep them as tested. */
export function buildAuthorizeUrl(opts: { state: string; challenge: string }): string {
  const url = new URL(CHATGPT_AUTHORIZE_URL);
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: CHATGPT_CLIENT_ID,
    redirect_uri: CHATGPT_REDIRECT_URI,
    scope: CHATGPT_SCOPE,
    code_challenge: opts.challenge,
    code_challenge_method: 'S256',
    state: opts.state,
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
  };
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

// ---------------------------------------------------------------------------
// Token endpoint bodies (application/x-www-form-urlencoded)
// ---------------------------------------------------------------------------

/** Body of the `POST /oauth/token` that swaps the callback's code for tokens. */
export function exchangeBody(opts: { code: string; verifier: string }): string {
  return new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: CHATGPT_CLIENT_ID,
    code: opts.code,
    code_verifier: opts.verifier,
    redirect_uri: CHATGPT_REDIRECT_URI,
  }).toString();
}

/** Body of the `POST /oauth/token` that renews an expiring access token. */
export function refreshBody(opts: { refreshToken: string }): string {
  return new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: CHATGPT_CLIENT_ID,
    refresh_token: opts.refreshToken,
  }).toString();
}

/** Unusable `expires_in` yields `now` (already expired), so the account refreshes. */
export function tokenExpiresAt(expiresIn: unknown, now: number): number {
  const s = Number(expiresIn);
  return Number.isFinite(s) && s > 0 ? now + s * 1000 : now;
}

// ---------------------------------------------------------------------------
// JWT claims → the account
// ---------------------------------------------------------------------------

/** JWT payload, or null. Signature deliberately NOT checked: it is only read for account details
 *  received from OpenAI over TLS, never to authorise anything. */
export function decodeJwtClaims(token: string | null | undefined): Record<string, unknown> | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const claims: unknown = JSON.parse(json);
    return claims && typeof claims === 'object' && !Array.isArray(claims)
      ? (claims as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export interface ChatGptAccountClaims {
  /** Sent as the `chatgpt-account-id` header on every plan request. */
  accountId: string;
  /** OpenAI's own plan string ('free', 'plus', 'pro', …); '' when absent. */
  plan: string;
  /** Shown on the card; '' when neither token carries one. */
  email: string;
}

const AUTH_CLAIM = 'https://api.openai.com/auth';
const PROFILE_CLAIM = 'https://api.openai.com/profile';

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** The access token is enough; the id token is a fallback. Null without an account id (no plan
 *  request could be addressed), so the sign-in must not be recorded. */
export function accountFromTokens(tokens: { accessToken: string; idToken?: string | null }): ChatGptAccountClaims | null {
  const access = decodeJwtClaims(tokens.accessToken);
  const id = decodeJwtClaims(tokens.idToken);
  const auth = asRecord(access?.[AUTH_CLAIM]) ?? asRecord(id?.[AUTH_CLAIM]);
  const accountId = asString(auth?.chatgpt_account_id);
  if (!accountId) return null;
  const plan = asString(auth?.chatgpt_plan_type) ?? '';
  const email = asString(asRecord(access?.[PROFILE_CLAIM])?.email) ?? asString(id?.email) ?? '';
  return { accountId, plan, email };
}

// ---------------------------------------------------------------------------
// Usage — the plan's rolling windows
// ---------------------------------------------------------------------------

/** Identified by LENGTH: the free plan has one 30-day window, so "primary = 5 hours" is unreliable. */
interface ParsedUsageWindow {
  minutes: number;
  usedPercent: number;
  /** ISO timestamp. */
  resetsAt: string;
}

export interface ParsedUsage {
  plan?: string;
  windows: ParsedUsageWindow[];
  limitReached?: boolean;
  /** Extra credits and per-model limits. Set only by the usage body (headers carry neither), so a reply's
   *  headers never blank what the last poll found. */
  extras?: ChatGptUsageExtras;
}

/** Reset times arrive as seconds or milliseconds depending on the reply: decide by size (>1e11 = ms). */
export function epochToMs(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
  return n > 1e11 ? Math.round(n) : Math.round(n * 1000);
}

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

/** A reset as an ISO string from whichever of "at" (an epoch) or "after"
 *  (seconds from now) the reply carried; null when it carried neither. */
function resetIso(at: unknown, afterSeconds: unknown, now: number): string | null {
  const atMs = epochToMs(at);
  if (atMs !== null) return toIso(atMs);
  const after = Number(afterSeconds);
  if (typeof afterSeconds !== 'undefined' && afterSeconds !== null && afterSeconds !== '' && Number.isFinite(after) && after > 0) {
    return toIso(now + after * 1000);
  }
  return null;
}

function finiteNumber(v: unknown): number | null {
  if (v === '' || v === null || typeof v === 'undefined') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** A window with no reset time is dropped: the UI prunes by reset, so it would never expire. */
function windowFromBody(raw: unknown, now: number): ParsedUsageWindow | null {
  const w = asRecord(raw);
  if (!w) return null;
  const seconds = finiteNumber(w.limit_window_seconds);
  const used = finiteNumber(w.used_percent);
  if (seconds === null || seconds <= 0 || used === null) return null;
  const resetsAt = resetIso(w.reset_at, w.reset_after_seconds, now);
  if (!resetsAt) return null;
  return { minutes: Math.round(seconds / 60), usedPercent: used, resetsAt };
}

/** `GET /wham/usage` (tests/fixtures/chatgpt/usage.free.json). Null when not a usage body. */
export function parseUsageBody(json: unknown, now: number): ParsedUsage | null {
  const body = asRecord(json);
  const rateLimit = asRecord(body?.rate_limit);
  if (!body || !rateLimit) return null;
  const windows: ParsedUsageWindow[] = [];
  for (const key of ['primary_window', 'secondary_window'] as const) {
    const w = windowFromBody(rateLimit[key], now);
    if (w) windows.push(w);
  }
  const out: ParsedUsage = { windows };
  const plan = asString(body.plan_type);
  if (plan) out.plan = plan;
  if (typeof rateLimit.limit_reached === 'boolean') out.limitReached = rateLimit.limit_reached;
  out.extras = parseUsageExtras(body, now);
  return out;
}

/** OpenAI documents neither field, so each is kept only when it has the shape its own Codex client reads
 *  (`credits`, `additional_rate_limits`); anything else is simply not shown. */
function parseUsageExtras(body: Record<string, unknown>, now: number): ChatGptUsageExtras {
  const out: ChatGptUsageExtras = {};
  const credits = asRecord(body.credits);
  if (credits && (credits.has_credits === true || credits.unlimited === true)) {
    const balance = finiteNumber(credits.balance);
    if (credits.unlimited === true || balance !== null) out.credits = { balance: balance ?? 0, unlimited: credits.unlimited === true };
  }
  const limits = (Array.isArray(body.additional_rate_limits) ? body.additional_rate_limits : []).flatMap((raw) => {
    const row = asRecord(raw);
    const limit = asRecord(row?.rate_limit);
    const model = asString(row?.limit_name);
    if (!limit || !model) return [];
    // The fuller window is the one that will stop a reply.
    const fullest = [windowFromBody(limit.primary_window, now), windowFromBody(limit.secondary_window, now)]
      .filter((w): w is ParsedUsageWindow => w !== null)
      .sort((a, b) => b.usedPercent - a.usedPercent)[0];
    return fullest ? [{ model, utilization: fullest.usedPercent, resets_at: fullest.resetsAt }] : [];
  });
  if (limits.length) out.modelLimits = limits;
  return out;
}

/** Header reader — `(name) => value`; `Headers.prototype.get` fits directly. */
export type HeaderGetter = (name: string) => string | null | undefined;

/** One `x-codex-<group>-*` set; a 0 length or missing reset means no such window (free plan). */
function windowFromHeaders(get: HeaderGetter, group: 'primary' | 'secondary', now: number): ParsedUsageWindow | null {
  const minutes = finiteNumber(get(`x-codex-${group}-window-minutes`));
  const used = finiteNumber(get(`x-codex-${group}-used-percent`));
  if (minutes === null || minutes <= 0 || used === null) return null;
  const resetsAt = resetIso(get(`x-codex-${group}-reset-at`), get(`x-codex-${group}-reset-after-seconds`), now);
  if (!resetsAt) return null;
  return { minutes: Math.round(minutes), usedPercent: used, resetsAt };
}

/** `/codex/responses` usage headers, in the poll's shape. Null when there is no window. */
export function parseUsageHeaders(get: HeaderGetter, now: number): ParsedUsage | null {
  const windows: ParsedUsageWindow[] = [];
  for (const group of ['primary', 'secondary'] as const) {
    const w = windowFromHeaders(get, group, now);
    if (w) windows.push(w);
  }
  if (windows.length === 0) return null;
  const out: ParsedUsage = { windows };
  const plan = asString(get('x-codex-plan-type') ?? undefined);
  if (plan) out.plan = plan;
  return out;
}

export const FIVE_HOUR_MINUTES = 300;
export const SEVEN_DAY_MINUTES = 10080;

/** Filed by LENGTH: 300 min `five_hour`, 10080 `seven_day`, else `other`. */
export function toChatGptUsage(parsed: ParsedUsage): ChatGptUsage {
  const usage: ChatGptUsage = {};
  for (const w of parsed.windows) {
    const window = { utilization: w.usedPercent, resets_at: w.resetsAt };
    if (w.minutes === FIVE_HOUR_MINUTES) usage.five_hour = window;
    else if (w.minutes === SEVEN_DAY_MINUTES) usage.seven_day = window;
    else (usage.other ??= []).push({ ...window, minutes: w.minutes });
  }
  return usage;
}

/** The label in "You have reached ChatGPT's <label> session limit"; unknown lengths read in days or hours. */
export function windowLabel(minutes: number): string {
  if (minutes === FIVE_HOUR_MINUTES) return '5-hour';
  if (minutes === SEVEN_DAY_MINUTES) return 'weekly';
  if (minutes < 1440) return `${Math.max(1, Math.round(minutes / 60))}-hour`;
  return `${Math.round(minutes / 1440)}-day`;
}

// ---------------------------------------------------------------------------
// The model list
// ---------------------------------------------------------------------------

/** Fallback for a row with no `display_name`. */
function titleCaseSlug(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** Only `visibility: 'list'` rows, by `priority` (lower first). No `pricing` key: a 0 price would
 *  make the cost chip lie. */
export function parseModelsManifest(json: unknown): CatalogModel[] {
  const rows = asRecord(json)?.models;
  if (!Array.isArray(rows)) return [];
  const listed: Array<{ row: Record<string, unknown>; priority: number; index: number }> = [];
  rows.forEach((raw, index) => {
    const row = asRecord(raw);
    if (!row || row.visibility !== 'list' || !asString(row.slug)) return;
    const priority = finiteNumber(row.priority);
    listed.push({ row, priority: priority ?? Number.POSITIVE_INFINITY, index });
  });
  // Ties keep the manifest's order (the index), so the sort is deterministic.
  listed.sort((a, b) => a.priority - b.priority || a.index - b.index);
  return listed.map(({ row }) => {
    const slug = row.slug as string;
    const levels = row.supported_reasoning_levels;
    const modalities = row.input_modalities;
    const contextLength = finiteNumber(row.context_window);
    const model: CatalogModel = {
      id: slug,
      providerId: 'chatgpt',
      label: asString(row.display_name) ?? titleCaseSlug(slug),
      supportsTools: true,
      supportsReasoning: Array.isArray(levels) && levels.length > 0,
    };
    const reasoning = factsFromChatGpt(row);
    if (reasoning) model.reasoning = reasoning;
    if (contextLength !== null && contextLength > 0) model.contextLength = contextLength;
    // The default and the opt-in ceiling: only the long-context preference may use the latter.
    const maximum = row.max_context_window;
    if (typeof maximum === 'number' && Number.isSafeInteger(maximum) && maximum > 0) {
      model.maxContextLength = maximum;
    }
    // Left undefined when unsaid: that is not "cannot see images".
    if (Array.isArray(modalities)) model.supportsVision = modalities.includes('image');
    return model;
  });
}

// ---------------------------------------------------------------------------
// Error bodies → what the turn ends with
// ---------------------------------------------------------------------------

export type ClassifiedError =
  | {
      kind: 'limit';
      /** Exactly `chatGptLimitMessage(windowLabel, resetsAt)`. */
      message: string;
      windowLabel: string;
      /** ISO, or '' when nothing in the reply or the snapshot said when. */
      resetsAt: string;
      /** Matched window length, so the caller can set that bar to 100 %. */
      windowMinutes?: number;
    }
  | { kind: 'expired' }
  | { kind: 'blocked'; reason: string }
  | { kind: 'other' };

export interface ClassifyErrorInput {
  status: number;
  /** The reply body: parsed JSON, or the raw text when it did not parse. */
  body: unknown;
  headers?: HeaderGetter;
  /** The most recent usage snapshot, used to name the exhausted window. */
  lastUsage?: ParsedUsage | null;
  now: number;
}

const LIMIT_CODE = /usage_limit_reached|usage_not_included/i;
const OFFICIAL_LIMIT_CODE = 'subscription_sharing_usage_limit_exceeded';
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
/** How close a snapshot window's reset must be to the reply's to count as the
 *  same window. Two polls a few seconds apart report the same reset. */
const SAME_RESET_TOLERANCE_MS = 5 * 60 * 1000;

function parseBody(body: unknown): { json: Record<string, unknown> | null; text: string } {
  if (typeof body === 'string') {
    try {
      return { json: asRecord(JSON.parse(body)), text: body.trim() };
    } catch {
      return { json: null, text: body.trim() };
    }
  }
  return { json: asRecord(body), text: '' };
}

/** `retry-after` is either seconds or an HTTP date; both → an ISO reset. */
function retryAfterIso(get: HeaderGetter | undefined, now: number): string | null {
  const raw = get?.('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return toIso(now + seconds * 1000);
  const date = Date.parse(raw);
  return Number.isFinite(date) && date > now ? toIso(date) : null;
}

function longestWindow(usage: ParsedUsage | null | undefined): ParsedUsageWindow | null {
  return usage?.windows.reduce<ParsedUsageWindow | null>((best, w) => (!best || w.minutes > best.minutes ? w : best), null) ?? null;
}
/** The fullest window (ties: longer). Not simply the longest, which would call a full 5-hour bar
 *  "weekly". */
function mostUsedWindow(usage: ParsedUsage | null | undefined): ParsedUsageWindow | null {
  return usage?.windows.reduce<ParsedUsageWindow | null>((best, w) => {
    if (!best) return w;
    if (w.usedPercent !== best.usedPercent) return w.usedPercent > best.usedPercent ? w : best;
    return w.minutes > best.minutes ? w : best;
  }, null) ?? null;
}
function shortestWindow(usage: ParsedUsage | null | undefined): ParsedUsageWindow | null {
  return usage?.windows.reduce<ParsedUsageWindow | null>((best, w) => (!best || w.minutes < best.minutes ? w : best), null) ?? null;
}

/** Which window the 429 is about, best evidence first: matching reset time, the body naming
 *  primary/secondary, a reset under 5 hours, the most-used window. */
function chooseWindow(
  err: Record<string, unknown> | null,
  resetsAt: string,
  lastUsage: ParsedUsage | null | undefined,
  now: number,
): { label: string; minutes?: number; resetsAt: string } {
  const resetMs = Date.parse(resetsAt);
  if (Number.isFinite(resetMs) && lastUsage) {
    const match = lastUsage.windows.find((w) => Math.abs(Date.parse(w.resetsAt) - resetMs) <= SAME_RESET_TOLERANCE_MS);
    if (match) return { label: windowLabel(match.minutes), minutes: match.minutes, resetsAt };
  }
  const named = [err?.window, err?.rate_limit_type, err?.rate_limit_reached_type, err?.limit_type]
    .map((v) => (typeof v === 'string' ? v.toLowerCase() : ''))
    .find((v) => v.includes('primary') || v.includes('secondary'));
  if (named) {
    const w = named.includes('primary') ? shortestWindow(lastUsage) : longestWindow(lastUsage);
    if (w) return { label: windowLabel(w.minutes), minutes: w.minutes, resetsAt: resetsAt || w.resetsAt };
    return { label: named.includes('primary') ? '5-hour' : 'weekly', resetsAt };
  }
  if (Number.isFinite(resetMs) && resetMs - now < FIVE_HOURS_MS) return { label: '5-hour', resetsAt };
  const fullest = mostUsedWindow(lastUsage);
  if (fullest) return { label: windowLabel(fullest.minutes), minutes: fullest.minutes, resetsAt: resetsAt || fullest.resetsAt };
  return { label: 'weekly', resetsAt };
}

/** 429 with a plan-limit code: `limit`, with the sentence the card keys on; other 429s are `other`
 *  so the SDK backs off. 401: `expired`. 403: `blocked` with OpenAI's own text, never invented. */
export function classifyErrorBody(input: ClassifyErrorInput): ClassifiedError {
  const { status, now } = input;
  const { json, text } = parseBody(input.body);
  const err = asRecord(json?.error);

  // Official route's cap: it has no window, and OpenAI says not to guess a reset time.
  if (asString(err?.code) === OFFICIAL_LIMIT_CODE || asString(json?.code) === OFFICIAL_LIMIT_CODE) {
    return { kind: 'limit', message: CHATGPT_APP_LIMIT_MESSAGE, windowLabel: '', resetsAt: '' };
  }
  if (status === 429) {
    const code = asString(err?.code) ?? asString(err?.type) ?? asString(json?.code) ?? '';
    if (!LIMIT_CODE.test(code)) return { kind: 'other' };
    const fromBody = epochToMs(err?.resets_at ?? json?.resets_at);
    const resetsAt = (fromBody !== null ? toIso(fromBody) : null) ?? retryAfterIso(input.headers, now) ?? '';
    const chosen = chooseWindow(err, resetsAt, input.lastUsage, now);
    return {
      kind: 'limit',
      message: chatGptLimitMessage(chosen.label, chosen.resetsAt),
      windowLabel: chosen.label,
      resetsAt: chosen.resetsAt,
      ...(chosen.minutes !== undefined ? { windowMinutes: chosen.minutes } : {}),
    };
  }
  if (status === 401) return { kind: 'expired' };
  if (status === 403) {
    // A block is saved and hides every ChatGPT model, so it needs a reason. A proxy or firewall page,
    // or an empty body, fails only this reply. Raw text counts only if it reads as a sentence: it is
    // shown on the card and saved.
    const fromOpenAi = asString(err?.message) ?? asString(json?.detail) ?? asString(json?.message);
    const looksLikeProse = text.length > 0 && text.length <= 300 && !/[<>]/.test(text);
    const reason = (fromOpenAi ?? (looksLikeProse ? text : '')).trim();
    return reason ? { kind: 'blocked', reason } : { kind: 'other' };
  }
  return { kind: 'other' };
}

// ---------------------------------------------------------------------------
// The three errors a turn can end with
// ---------------------------------------------------------------------------

/** PLAIN Errors, no `status`/`code`: retry layers key on those, and describeProviderError would
 *  append a status and break the card's exact wording (tests/chatgpt-token-and-limit-parsing.test.ts). */
function plainError(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

/** `message` must be the `limit` classification's message, unchanged. */
export function limitError(message: string): Error {
  return plainError('ChatGptLimitError', message);
}

export function expiredError(): Error {
  return plainError('ChatGptSignInExpiredError', CHATGPT_SIGN_IN_EXPIRED_MESSAGE);
}

/** `reason` is OpenAI's own text from `classifyErrorBody`, unchanged. */
export function blockedError(reason: string): Error {
  return plainError('ChatGptBlockedError', reason);
}
