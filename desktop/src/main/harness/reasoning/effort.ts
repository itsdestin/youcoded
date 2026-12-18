// The effort ladder: clamp an unsupported level, find the lowest level a model allows, and read
// the level list out of a provider's error message.
//
// Ported from Hermes `https://github.com/NousResearch/hermes-agent/blob/main/agent/reasoning_effort.py` (clamp_effort, rejection_listed_efforts) and pi
// `https://github.com/badlogic/pi-mono/blob/main/packages/ai/src/models.ts` (getSupportedThinkingLevels). The clamp rule is Hermes's: an unsupported level
// goes to the nearest WEAKER supported level, never to "off" (it would silently switch thinking
// off) and never upward (a clamp must never raise cost).
import { REASONING_LEVELS, isReasoningLevel, type EffortLevel, type ReasoningFacts, type ReasoningLevel } from '../../../shared/reasoning-types';

const RANK = new Map<ReasoningLevel, number>(REASONING_LEVELS.map((l, i) => [l, i]));

/** Sort a list of level names onto the ladder, dropping anything that is not a level and duplicates. */
export function normalizeLevels(raw: Iterable<unknown>): ReasoningLevel[] {
  const seen = new Set<ReasoningLevel>();
  for (const r of raw) if (isReasoningLevel(r)) seen.add(r);
  return [...seen].sort((a, b) => RANK.get(a)! - RANK.get(b)!);
}

/**
 * The supported level to send for a requested one. With no known levels the request passes through
 * (the provider will judge it; a rejection retries once at a listed level, see session-policy.ts).
 * Nothing weaker supported: the weakest supported level (the only way to stay legal).
 */
export function clampLevel(want: ReasoningLevel, supported: readonly ReasoningLevel[]): ReasoningLevel {
  if (supported.length === 0 || supported.includes(want)) return want;
  const rank = RANK.get(want)!;
  let best: ReasoningLevel | undefined;
  for (const s of supported) if (RANK.get(s)! < rank) best = s; // supported is weakest-first, so the last weaker one wins
  return best ?? supported[0];
}

/**
 * The lowest thinking a model allows: "off" when it can be switched off, else its weakest level,
 * else undefined (no level choice and no off switch: nothing can be sent).
 * Used for helpers (chat titles, compaction summaries) so thinking cannot empty their short answers.
 */
export function lowestEffort(facts: ReasoningFacts | undefined): EffortLevel | undefined {
  if (!facts) return undefined;
  if (facts.canTurnOff) return 'off';
  return facts.levels[0];
}

/** Levels named by a rejection message, in message order. Empty when none are listed.
 *  Hermes `rejection_listed_efforts`: llama-server's "supported levels: low, high" and vLLM's
 *  `"supported": ["none","low"]`; OpenAI's "Supported values are: 'low', 'medium', 'high'". */
export function levelsListedInError(message: string): ReasoningLevel[] {
  const text = (message || '').toLowerCase();
  const m = /\bsupported levels?\s*:\s*([\w ,'"-]+)/.exec(text)
    ?? /\\?['"]supported\\?['"]\s*:\s*\[([^\]]*)\]/.exec(text)
    ?? /\bsupported values are:?\s*([\w ,'".-]+)/.exec(text);
  if (!m) return [];
  return normalizeLevels(m[1].match(/[\w-]+/g) ?? []);
}

/** Does this failure text read as "the provider refused the thinking level we sent"?
 *  Deliberately narrow: it must name the setting AND say it was refused, so an unrelated 400 is
 *  never retried as if it were. */
export function isReasoningLevelRejection(message: string): boolean {
  const t = (message || '').toLowerCase();
  if (!/(reasoning[_ .-]?effort|reasoning\.effort|thinking[_ .-]?level|effort)/.test(t)) return false;
  return /(not supported|unsupported|invalid value|invalid_value|must be one of|supported values|supported levels|is not a valid)/.test(t);
}

/**
 * Where to retry after a refusal: the nearest listed level at or below the one sent, else the
 * nearest listed level, else the model's own nearest supported level. `undefined` = nothing sensible
 * to retry (the caller then lets the error through).
 */
export function retryLevelAfterRejection(sent: ReasoningLevel, message: string, facts: ReasoningFacts | undefined): ReasoningLevel | undefined {
  const listed = levelsListedInError(message);
  const pool = listed.length > 0 ? listed : (facts?.levels ?? []);
  if (pool.length === 0) return undefined;
  const next = clampLevel(sent, pool);
  return next === sent ? undefined : next;
}
