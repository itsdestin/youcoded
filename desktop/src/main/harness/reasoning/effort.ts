// The effort ladder. An unsupported level clamps to the nearest WEAKER one, never to "off" (silently
// stops thinking) and never upward (never raises cost).
import { REASONING_LEVELS, isReasoningLevel, type EffortLevel, type ReasoningFacts, type ReasoningLevel } from '../../../shared/reasoning-types';

const RANK = new Map<ReasoningLevel, number>(REASONING_LEVELS.map((l, i) => [l, i]));

// Drops non-levels and duplicates.
export function normalizeLevels(raw: Iterable<unknown>): ReasoningLevel[] {
  const seen = new Set<ReasoningLevel>();
  for (const r of raw) if (isReasoningLevel(r)) seen.add(r);
  return [...seen].sort((a, b) => RANK.get(a)! - RANK.get(b)!);
}

// With no known levels the request passes through (a rejection retries, see session-policy.ts).
// Nothing weaker: the weakest supported.
export function clampLevel(want: ReasoningLevel, supported: readonly ReasoningLevel[]): ReasoningLevel {
  if (supported.length === 0 || supported.includes(want)) return want;
  const rank = RANK.get(want)!;
  let best: ReasoningLevel | undefined;
  for (const s of supported) if (RANK.get(s)! < rank) best = s; // weakest-first: last weaker wins
  return best ?? supported[0];
}

// "off" if possible, else the weakest level, else undefined. Used for helpers so thinking cannot empty
// short answers.
export function lowestEffort(facts: ReasoningFacts | undefined): EffortLevel | undefined {
  if (!facts) return undefined;
  if (facts.canTurnOff) return 'off';
  return facts.levels[0];
}

// Levels named by a rejection message (llama-server, vLLM, OpenAI wordings).
export function levelsListedInError(message: string): ReasoningLevel[] {
  const text = (message || '').toLowerCase();
  const m = /\bsupported levels?\s*:\s*([\w ,'"-]+)/.exec(text)
    ?? /\\?['"]supported\\?['"]\s*:\s*\[([^\]]*)\]/.exec(text)
    ?? /\bsupported values are:?\s*([\w ,'".-]+)/.exec(text);
  if (!m) return [];
  return normalizeLevels(m[1].match(/[\w-]+/g) ?? []);
}

// Narrow: must name the setting AND say it was refused, so an unrelated 400 is not retried.
export function isReasoningLevelRejection(message: string): boolean {
  const t = (message || '').toLowerCase();
  if (!/(reasoning[_ .-]?effort|reasoning\.effort|thinking[_ .-]?level|effort)/.test(t)) return false;
  return /(not supported|unsupported|invalid value|invalid_value|must be one of|supported values|supported levels|is not a valid)/.test(t);
}
