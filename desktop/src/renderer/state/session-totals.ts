// Session-so-far totals for the status bar and /usage. Accumulated, not walked on demand:
// useSyncExternalStore needs a stable snapshot, so a no-op add returns the SAME object (a
// specialist run is never a no-op). Replayed events rebuild it.
//
// Counted: every turn plus every specialist run; input per request (each step re-sends
// history and is billed). The context gauge is a different number (contextUsedTokens).
import type { StructuredPatchHunk } from '../../shared/types';

export interface SessionTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** USD for work with a published price; unpriced work sets anyUnpriced, never a false zero. */
  costUsd: number;
  /** Some counted work had a published price → a cost figure means something. */
  anyPriced: boolean;
  /** Some METERED work had no published price. Free work sets anyFree instead. */
  anyUnpriced: boolean;
  /** Some work ran on a model that costs nothing. Both this and anyUnpriced can be true. */
  anyFree: boolean;
  linesAdded: number;
  linesRemoved: number;
  /** Edits too large to compare are in neither count above; optional for older saved totals. */
  largeChanges?: number;
  /** Specialist runs folded in above. Lets a tooltip say "including 3 specialists". */
  specialistRuns: number;
  /** The part of costUsd spent by specialists. */
  specialistCostUsd: number;
}

export interface TurnUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** null = no published price (unpriced, or free when `free`); absent = no pricing info (a
   *  Claude Code turn). */
  costUsd?: number | null;
  /** Free to run. Main stamps it: the renderer cannot tell it from unpriced. */
  free?: boolean;
}

export function emptyTotals(): SessionTotals {
  return {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    costUsd: 0, anyPriced: false, anyUnpriced: false, anyFree: false,
    linesAdded: 0, linesRemoved: 0, specialistRuns: 0, specialistCostUsd: 0,
  };
}

// Return the same object when nothing changes (most Claude Code turns carry no usage), or the
// useSyncExternalStore reader render-loops.
function addUsage(t: SessionTotals, u: TurnUsageLike): SessionTotals {
  const hasTokens = !!(u.inputTokens || u.outputTokens || u.cacheReadTokens || u.cacheCreationTokens);
  // costUsd of 0 or null is information; null on a free turn is not, and stays a no-op.
  const hasCost = u.costUsd !== undefined && !(u.costUsd === null && u.free === true);
  // anyFree is a latch: a free turn on already-free totals changes nothing.
  const hasFree = u.free === true && !t.anyFree;
  if (!hasTokens && !hasCost && !hasFree) return t;

  const next: SessionTotals = {
    ...t,
    inputTokens: t.inputTokens + (u.inputTokens ?? 0),
    outputTokens: t.outputTokens + (u.outputTokens ?? 0),
    cacheReadTokens: t.cacheReadTokens + (u.cacheReadTokens ?? 0),
    cacheCreationTokens: t.cacheCreationTokens + (u.cacheCreationTokens ?? 0),
  };
  if (typeof u.costUsd === 'number') {
    next.costUsd = t.costUsd + u.costUsd;
    next.anyPriced = true;
  } else if (u.costUsd === null && u.free !== true) {
    // null has two causes: metered but unlisted (anyUnpriced), or free (never unpriced, or local
    // sessions would read as billed).
    next.anyUnpriced = true;
  }
  // Outside the costUsd branches: a free turn may also carry a cost.
  if (u.free === true) next.anyFree = true;
  return next;
}

/** Folds one accumulator into another (paged history loads a page at a time). Returns `into`
 *  unchanged when there is nothing to add. */
export function mergeTotals(into: SessionTotals, from: SessionTotals): SessionTotals {
  if (from.inputTokens === 0 && from.outputTokens === 0 && from.cacheReadTokens === 0
    && from.cacheCreationTokens === 0 && from.costUsd === 0 && from.linesAdded === 0
    && from.linesRemoved === 0 && from.specialistRuns === 0 && from.specialistCostUsd === 0
    && !from.largeChanges && !from.anyPriced && !from.anyUnpriced && !from.anyFree) return into;
  const largeChanges = (into.largeChanges ?? 0) + (from.largeChanges ?? 0);
  return {
    inputTokens: into.inputTokens + from.inputTokens,
    outputTokens: into.outputTokens + from.outputTokens,
    cacheReadTokens: into.cacheReadTokens + from.cacheReadTokens,
    cacheCreationTokens: into.cacheCreationTokens + from.cacheCreationTokens,
    costUsd: into.costUsd + from.costUsd,
    anyPriced: into.anyPriced || from.anyPriced,
    anyUnpriced: into.anyUnpriced || from.anyUnpriced,
    anyFree: into.anyFree || from.anyFree,
    linesAdded: into.linesAdded + from.linesAdded,
    linesRemoved: into.linesRemoved + from.linesRemoved,
    specialistRuns: into.specialistRuns + from.specialistRuns,
    specialistCostUsd: into.specialistCostUsd + from.specialistCostUsd,
    ...(largeChanges ? { largeChanges } : {}),
  };
}

export function addTurnUsage(t: SessionTotals, u: TurnUsageLike): SessionTotals {
  return addUsage(t, u);
}

// A run always increments specialistRuns, so this always returns a new object.
export function addSubagentUsage(t: SessionTotals, u: TurnUsageLike): SessionTotals {
  const next = addUsage(t, u);
  const withRun: SessionTotals = next === t ? { ...t } : next;
  withRun.specialistRuns = t.specialistRuns + 1;
  // A narrower bucket of the same dollars, priced only.
  if (typeof u.costUsd === 'number') withRun.specialistCostUsd = t.specialistCostUsd + u.costUsd;
  return withRun;
}

/** Counts edits from hunk line prefixes; a malformed hunk contributes nothing. */
export function addPatchLines(t: SessionTotals, hunks: StructuredPatchHunk[] | undefined): SessionTotals {
  if (!hunks?.length) return t;
  let added = 0;
  let removed = 0;
  let large = 0;
  for (const h of hunks) {
    if (h?.tooLarge) large++;
    if (!Array.isArray(h?.lines)) continue;
    for (const line of h.lines) {
      if (line.startsWith('+')) added++;
      else if (line.startsWith('-')) removed++;
    }
  }
  if (!added && !removed && !large) return t;
  return { ...t, linesAdded: t.linesAdded + added, linesRemoved: t.linesRemoved + removed, ...(large ? { largeChanges: (t.largeChanges ?? 0) + large } : {}) };
}
