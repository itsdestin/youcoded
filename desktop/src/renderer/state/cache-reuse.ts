// How much of a prompt was served from cache. One formula for the status bar chip and the
// Usage card.

/** The counts every runtime reports; structural so neither stats type imports the other. */
export interface PromptCacheCounts {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
}

/** What the cache-reuse chip renders, all resolved from ONE source. */
export interface CacheReuse {
  /** Prompt tokens served from cache instead of re-read. null = none reported. */
  readTokens: number | null;
  /** The WHOLE prompt the model read, cached portion included. */
  promptTokens: number | null;
  /** readTokens / promptTokens, clamped to 0..1. null when incomputable. */
  ratio: number | null;
}

/**
 * Share of the prompt served from cache. Not reads/(reads+writes): these providers report no
 * write count, pinning that at 100%. `inputTokens` is already the WHOLE prompt (Claude Code's
 * statusline includes the cached part), so never add reads back. Math.max guards a provider
 * that reports only the uncached remainder.
 */
export function selectCacheReuse(
  ss: PromptCacheCounts | null | undefined,
  nativeChips: PromptCacheCounts | null | undefined,
): CacheReuse {
  // Claude Code wins when it has cache numbers. Picked as a unit so numerator and denominator
  // share a source.
  const useCC = ss?.cacheReadTokens != null;
  const readTokens = useCC ? ss!.cacheReadTokens : nativeChips?.cacheReadTokens ?? null;
  const createTokens = useCC ? ss!.cacheCreationTokens : nativeChips?.cacheCreationTokens ?? null;
  const inputTokens = useCC ? ss!.inputTokens : nativeChips?.inputTokens ?? null;

  if (readTokens == null || inputTokens == null) return { readTokens, promptTokens: null, ratio: null };

  const promptTokens = Math.max(inputTokens, readTokens + (createTokens ?? 0));
  // Clamped; the tooltip still shows the raw numbers.
  const ratio = promptTokens > 0 ? Math.min(1, readTokens / promptTokens) : null;
  return { readTokens, promptTokens, ratio };
}

/** What the chip shows, apart from the JSX so the first-turn rule is testable. */
export type ReuseDisplay =
  | { kind: 'unknown' }                  // '--' — nothing reported cache data
  | { kind: 'first-turn' }               // 'New' — no earlier prompt to reuse yet
  | { kind: 'percent'; pct: number };

export function selectReuseDisplay(reuse: CacheReuse, turnsWithUsage: 0 | 1 | 2 | undefined): ReuseDisplay {
  if (reuse.ratio == null) return { kind: 'unknown' };
  // ?? 1: an unwired caller errs toward calm, not a red alarm.
  const firstTurn = (turnsWithUsage ?? 1) <= 1;
  // Zero reuse on the first turn is expected; later it is worth a red 0%.
  if (reuse.ratio === 0 && firstTurn) return { kind: 'first-turn' };
  return { kind: 'percent', pct: Math.round(reuse.ratio * 100) };
}
