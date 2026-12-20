// How many output tokens ONE reply step may use, per provider (2026-10-21; reworked 2026-12-18).
//
// WHY per provider, not one number: the 16,000-token cap (harness-manifest
// DEFAULT_MAX_OUTPUT_TOKENS) was set to stop OPENROUTER reserving a model's full
// advertised output against the account balance on every request. It was then
// applied to every provider, so Claude Opus on a direct Anthropic key — which
// writes up to 128,000 — was cut off mid-write ("Response truncated") whenever
// it put a long plan or file into a single step, and repeating "continue" hit
// the same wall (85765071, three times on 2026-10-21).
//
// - Anthropic / OpenAI / Google (a user's own key): the model's published
//   maximum. These providers bill tokens produced, not tokens allowed, and
//   Anthropic documents that max_tokens does not count against rate limits
//   (platform.claude.com/docs/en/api/rate-limits), so a high cap costs nothing
//   until a reply is actually long. Capped at 128,000 (no published current
//   model writes more in one reply).
// - OpenRouter: the model's published maximum too (Destin, 2026-12-18: the old fixed 32,000 ceiling is gone —
//   it cut off long code replies, e.g. the South Park request). The reason the ceiling existed, OpenRouter
//   holding credit for the whole allowance up front, is now handled where it happens: a 402 "can only afford N"
//   is retried ONCE at N (affordableTokensFrom402 below; Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_recovery.py _clamp_to_affordable_budget).
//   32,000 stays only as the guess for a model the catalog has no maximum for (opencode OUTPUT_TOKEN_FALLBACK).
// - Local engine and custom endpoints: up to 32,000 (was 16,000) when the window allows — never more than
//   half the window, so a small local model keeps room for the conversation. Never above the model's own published maximum.
// - ChatGPT sign-in sends no cap at all (chatgpt-model.ts: the endpoint refuses one).
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../../shared/harness-manifest';
import type { ProfileProviderType } from '../harness/capability-profile';

const OPENROUTER_UNKNOWN_MODEL_CAP = 32_000;
const LOCAL_CUSTOM_CEILING = 32_000;
const OWN_KEY_CEILING = 128_000;
const OWN_KEY_TYPES = new Set<ProfileProviderType>(['anthropic', 'openai', 'google']);

/** The per-step output cap for this provider type and (when published) model
 *  maximum; undefined for ChatGPT sign-in, whose endpoint refuses any cap.
 *  `window` (tokens, when known) only limits local and custom endpoints; cloud providers are clamped to the
 *  room actually left at request time (planContextBudget's replyCap — opencode `outputLimit`, pi `clampMaxTokensToContext`). */
export function outputCapFor(type: ProfileProviderType | null | undefined, publishedMax: number | null | undefined, window?: number | null): number | undefined {
  if (type === 'chatgpt') return undefined;
  const known = typeof publishedMax === 'number' && publishedMax > 0 ? publishedMax : null;
  if (type && OWN_KEY_TYPES.has(type)) return known ? Math.min(known, OWN_KEY_CEILING) : DEFAULT_MAX_OUTPUT_TOKENS;
  if (type === 'openrouter') return known ? Math.min(known, OWN_KEY_CEILING) : OPENROUTER_UNKNOWN_MODEL_CAP;
  // local-engine, openai-compatible, unknown
  const wanted = known ? Math.min(known, LOCAL_CUSTOM_CEILING) : LOCAL_CUSTOM_CEILING;
  return typeof window === 'number' && window > 0 ? Math.max(1, Math.min(wanted, Math.floor(window / 2))) : wanted;
}

/** The model's own published output maximum (capped like the cap itself), or undefined when the catalog has none.
 *  WHY separate from outputCapFor (review F3): the cap can be a guess (32k for an unknown OpenRouter model) or lowered
 *  (half a local window); a cut-off retry may only be raised toward the REAL maximum, never past it. */
export function publishedOutputMax(publishedMax: number | null | undefined): number | undefined {
  return typeof publishedMax === 'number' && publishedMax > 0 ? Math.min(publishedMax, OWN_KEY_CEILING) : undefined;
}

/** The emergency limit on a local model's thinking: it may use the whole reply allowance except the room the
 *  answer needs — a quarter of the cap, and never less than 1,024 tokens.
 *  WHY not half any more (Destin, 2026-12-19, after the competitor check): no other local tool (llama.cpp,
 *  Ollama, LM Studio, Jan, pi, opencode, Hermes, vLLM) limits thinking by default, and cutting it short
 *  can worsen hard answers. But with no limit at all a model can think until the cap and never answer (seen
 *  on the desktop PC: DeepSeek R1 14B at a 2,048 cap, 2 of 2 replies empty). So the limit only ever binds
 *  when thinking would otherwise eat the answer's room. A cap too small to leave 1,024 gets 0 (no thinking). */
export function thinkingBudgetFor(cap: number): number {
  if (!Number.isFinite(cap) || cap <= 0) return 0;
  return Math.max(0, cap - Math.max(1_024, Math.ceil(cap / 4)));
}

/** Output cap for retry number `attempt` (1-based) after a cut-off, never above the model's own maximum.
 *  Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_truncation.py boosted_output_cap: min(max(base * 2^n, cap), max(32768, 2 * cap)), then the
 *  model limit. `base` is the configured cap, `cap` the cap the failed request actually used (they differ when it
 *  was clamped to the window). Already at the model limit: doubling cannot help, so the cap comes back as-is. */
export function boostedOutputCap(base: number, attempt: number, modelMax?: number | null, cap: number = base): number {
  const limit = typeof modelMax === 'number' && modelMax > 0 ? modelMax : undefined;
  if (limit !== undefined && cap >= limit) return cap;
  const boost = Math.min(Math.max(base * 2 ** attempt, cap), Math.max(32_768, cap * 2));
  return limit !== undefined ? Math.min(boost, limit) : boost;
}

// ── Output-size refusals the provider tells us how to fix ─────────────────────────────────────────────────
// Both are the ONLY place a request's cap is lowered after the fact, and both retry exactly once.

/** OpenRouter's credit-limited 402 names how many tokens the balance covers: "...You requested up to 65536
 *  tokens, but can only afford 56272. To increase, visit .../settings/credits" (Hermes's affordable-402
 *  main-loop test quotes this wording; regex and the 64-token margin / 512-token floor are
 *  Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/auxiliary_client.py _affordable_max_tokens_from_error). Returns the cap to retry with, or null
 *  when the message names no count or the budget is too small to be useful (then it is a real out-of-credit). */
const AFFORDABLE_TOKENS = /can only afford\s+([0-9][0-9,]*)/i;
const AFFORDABLE_MARGIN_TOKENS = 64;
const AFFORDABLE_FLOOR_TOKENS = 512;
export function affordableTokensFrom402(message: string): number | null {
  const m = AFFORDABLE_TOKENS.exec(message);
  if (!m) return null;
  const n = parseInt(m[1].replace(/,/g, ''), 10);
  if (!Number.isFinite(n)) return null;
  const capped = n - AFFORDABLE_MARGIN_TOKENS;
  return capped >= AFFORDABLE_FLOOR_TOKENS ? capped : null;
}

/** "max_tokens too large": the prompt fits but prompt + requested output does not. Returns the output tokens
 *  the provider says are available, or null when the message is not one of these (or says only that the prompt is
 *  too long, which is a different fix: summarise). Wordings and order follow Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/model_metadata.py
 *  parse_available_output_tokens_from_error, trimmed to the shapes with a number we can use. */
const OUTPUT_CAP_SIGNALS: string[][] = [
  ['max_tokens', 'available_tokens'], ['max_tokens', 'available tokens'],
  ['in the output', 'maximum context length'], ['range of max_tokens should be'],
  ['exceeds model', 'maximum output tokens'], ['output limit'],
  ['max_tokens', 'maximum allowed number of output tokens'], ['max_tokens is too large', 'supports at most'],
  ['tokens from the input messages', 'tokens for the completion'], ['limited to'],
];
const OUTPUT_CAP_PATTERNS: RegExp[] = [
  /exceeds model(?:'s)? maximum output tokens\s*\(?\s*(\d+)\s*\)?/,
  /max_tokens\s*:\s*\d+\s*>\s*(\d+)\s*,?\s*which is the maximum allowed number of output tokens/,
  /range of max_tokens should be\s*\[\s*\d+\s*,\s*(\d+)\s*\]/,
  /available_tokens[:\s]+(\d+)/,
  /available\s+tokens[:\s]+(\d+)/,
  /output limit (?:of|is)\s*(\d+)/,
  /supports at most\s+(\d+)\s*(?:completion\s+)?tokens/,
  /(?:max_tokens|max_completion_tokens) is limited to\s*(\d+)/,
];
export function availableOutputTokensFromError(message: string): number | null {
  const m = String(message ?? '').toLowerCase();
  if (!OUTPUT_CAP_SIGNALS.some(group => group.every(p => m.includes(p)))) return null;
  for (const re of OUTPUT_CAP_PATTERNS) {
    const hit = re.exec(m);
    if (hit && parseInt(hit[1], 10) >= 1) return parseInt(hit[1], 10);
  }
  // OpenRouter / Nous: "maximum context length is N ... (A of text input, B of tool input, C in the output)" -> N - A - B.
  const ctx = /maximum context length is (\d+)/.exec(m);
  const parts = /\((\d+)\s+of text input,\s*(\d+)\s+of tool input,\s*(\d+)\s+in the output\)/.exec(m);
  if (ctx && parts) {
    const available = parseInt(ctx[1], 10) - parseInt(parts[1], 10) - parseInt(parts[2], 10);
    if (available >= 1) return available;
  }
  // OpenAI-style split: "(A in the messages; C in the completion)" -> window - A.
  const split = /\((\d+)\s+(?:tokens\s+)?in (?:the messages|your prompt|the prompt)\s*[;,]\s*(\d+)\s+(?:tokens\s+)?(?:in|for) the completion\)/.exec(m);
  if (ctx && split) {
    const available = parseInt(ctx[1], 10) - parseInt(split[1], 10);
    if (available >= 1) return available;
  }
  return null;
}

/** The cap to retry with after "max_tokens too large": the provider's number less a small margin (Hermes
 *  https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_overflow.py _clamp_output_cap subtracts 64), never raising the cap that just failed. */
export function clampedRetryCap(available: number, failedCap: number): number | null {
  const safe = Math.max(1, available - 64);
  return safe < failedCap ? safe : null;
}

