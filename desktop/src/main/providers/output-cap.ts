// Per-step output token cap, per provider. One small cap for all cuts long replies off mid-write.

// - Own key (Anthropic/OpenAI/Google): the model's published maximum, up to 128,000. Tokens are billed as
//   produced and max_tokens does not count against rate limits (platform.claude.com/docs/en/api/rate-limits).

// - OpenRouter: the published maximum too (32,000 if unknown, opencode OUTPUT_TOKEN_FALLBACK). It holds
//   credit for the whole allowance, so a 402 "can only afford N" is retried once at N (below; Hermes
//   https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_recovery.py _clamp_to_affordable_budget).

// - Local and custom endpoints: up to 32,000, never over half the window (room for the conversation).
// - ChatGPT sign-in sends no cap: the endpoint refuses one (chatgpt-model.ts).
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../../shared/harness-manifest';
import type { ProfileProviderType } from '../harness/capability-profile';
import { isDirectProvider } from '../../shared/provider-types';

const OPENROUTER_UNKNOWN_MODEL_CAP = 32_000;
const LOCAL_CUSTOM_CEILING = 32_000;
const OWN_KEY_CEILING = 128_000;

/** Per-step output cap; undefined for ChatGPT sign-in. `window` (tokens) limits only local and custom
 *  endpoints; cloud is clamped to the room left at request time (planContextBudget's replyCap). */
export function outputCapFor(type: ProfileProviderType | null | undefined, publishedMax: number | null | undefined, window?: number | null): number | undefined {
  if (type === 'chatgpt') return undefined;
  const known = typeof publishedMax === 'number' && publishedMax > 0 ? publishedMax : null;
  if (isDirectProvider(type ?? undefined)) return known ? Math.min(known, OWN_KEY_CEILING) : DEFAULT_MAX_OUTPUT_TOKENS;
  if (type === 'openrouter') return known ? Math.min(known, OWN_KEY_CEILING) : OPENROUTER_UNKNOWN_MODEL_CAP;
  const wanted = known ? Math.min(known, LOCAL_CUSTOM_CEILING) : LOCAL_CUSTOM_CEILING;
  return typeof window === 'number' && window > 0 ? Math.max(1, Math.min(wanted, Math.floor(window / 2))) : wanted;
}

/** The model's REAL published maximum. Separate from outputCapFor, whose value can be a guess or lowered;
 *  a cut-off retry may be raised toward this, never past it. */
export function publishedOutputMax(publishedMax: number | null | undefined): number | undefined {
  return typeof publishedMax === 'number' && publishedMax > 0 ? Math.min(publishedMax, OWN_KEY_CEILING) : undefined;
}

/** Caps local thinking only so far as to leave the answer a quarter of the cap (min 1,024); 0 if it
 *  cannot. Unlimited, a model can think to the cap and never answer; tighter limits hurt hard answers. */
export function thinkingBudgetFor(cap: number): number {
  if (!Number.isFinite(cap) || cap <= 0) return 0;
  return Math.max(0, cap - Math.max(1_024, Math.ceil(cap / 4)));
}

/** Retry cap after cut-off number `attempt`, never above the model maximum. `base` = configured cap,
 *  `cap` = what the failed request used. Hermes boosted_output_cap:
 *  https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_truncation.py */
export function boostedOutputCap(base: number, attempt: number, modelMax?: number | null, cap: number = base): number {
  const limit = typeof modelMax === 'number' && modelMax > 0 ? modelMax : undefined;
  if (limit !== undefined && cap >= limit) return cap;
  const boost = Math.min(Math.max(base * 2 ** attempt, cap), Math.max(32_768, cap * 2));
  return limit !== undefined ? Math.min(boost, limit) : boost;
}

// Output-size refusals are the only place a cap is lowered after the fact; each retries exactly once.

/** Cap to retry after OpenRouter's 402 "can only afford N"; null = really out of credit. Regex, margin
 *  and floor are Hermes _affordable_max_tokens_from_error:
 *  https://github.com/NousResearch/hermes-agent/blob/main/agent/auxiliary_client.py */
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

/** Output tokens available per a "max_tokens too large" refusal, else null (including prompt-too-long).
 *  Wordings and order follow Hermes parse_available_output_tokens_from_error:
 *  https://github.com/NousResearch/hermes-agent/blob/main/agent/model_metadata.py */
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

/** The provider's number less 64, never raising the cap that just failed. Hermes _clamp_output_cap:
 *  https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_overflow.py */
export function clampedRetryCap(available: number, failedCap: number): number | null {
  const safe = Math.max(1, available - 64);
  return safe < failedCap ? safe : null;
}

