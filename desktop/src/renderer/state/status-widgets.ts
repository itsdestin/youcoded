//
import { addTurnUsage, emptyTotals, type SessionTotals, type TurnUsageLike } from './session-totals';

// The one answer to "can this session show this widget?", shared by the status bar and its
// Customize popup so they cannot disagree.

/** Display-only totals: live progress is this turn's cumulative snapshot, moved into durable
 *  totals at completion, so never add the finished turn again. */
export function nativeDisplayTotals(
  totals: SessionTotals | null | undefined,
  inProgressUsage: TurnUsageLike | null | undefined,
): SessionTotals | null {
  if (!inProgressUsage) return totals ?? null;
  return addTurnUsage(totals ?? emptyTotals(), inProgressUsage);
}

/** Every toggleable widget in WIDGET_CATEGORIES (StatusBar.tsx). */
export type WidgetId =
  | 'usage-5h' | 'usage-7d' | 'context' | 'git-branch' | 'sync-warnings' | 'theme' | 'version'
  | 'session-cost' | 'tokens-in' | 'tokens-out' | 'cache-stats' | 'code-changes' | 'session-time'
  | 'cache-hit-rate' | 'active-ratio' | 'output-speed'
  | 'announcement'
  | 'open-tasks'
  | 'session-tags'
  // Fixed controls the bar always draws.
  | 'model' | 'permission-mode';

/** The session's runtime, not its provider type: known from the start, so never flickers. */
// Antigravity has no Claude subscription windows and no harness totals.
export type SessionRuntime = 'claude' | 'native' | 'antigravity';

export interface RelevanceContext {
  runtime: SessionRuntime;
  /** Drives only the cost chip's reason line. */
  hasPricedWork: boolean;
  /** Some metered work has no published price (the bar shows `Cost: not listed`). */
  anyUnpriced: boolean;
  /** Some work ran on a free local model: a different sentence from "no published price". */
  runsLocally: boolean;
  /** A ChatGPT or Antigravity session has its plan's own 5h/7d windows, so those rows apply. */
  planWindows: boolean;
}

/** Claude subscription widgets: the only ones gated on runtime. */
const CLAUDE_ONLY: ReadonlySet<WidgetId> = new Set<WidgetId>(['usage-5h', 'usage-7d']);

/** The harness does not report turn wall-time. */
const UNMEASURED_IN_NATIVE: ReadonlySet<WidgetId> = new Set<WidgetId>(['session-time', 'active-ratio']);

export function widgetApplies(id: WidgetId, runtime: SessionRuntime): boolean {
  return runtime === 'claude' || !CLAUDE_ONLY.has(id);
}

/** Why a Customize row can't be turned on, or null. git-branch is absent: nothing feeding it
 *  is not the same as not applying. */
export function widgetUnavailableReason(id: WidgetId, ctx: RelevanceContext): string | null {
  if (ctx.runtime === 'claude') return null;
  // Mirrors StatusBar.tsx's `show()` override for plan windows.
  if (CLAUDE_ONLY.has(id)) return ctx.planWindows ? null : 'Claude Code sessions only';
  if (UNMEASURED_IN_NATIVE.has(id)) return 'Not available in this kind of session';
  // Mirrors the chip's render condition in StatusBar.tsx (`show('session-cost')`): change both
  // together (statusbar-widget-menu.test.tsx checks agreement).
  if (id === 'session-cost' && !ctx.hasPricedWork && !ctx.anyUnpriced) {
    // Only a free-to-run session gets a sentence; one that has run nothing gets none, and metered
    // specialist work keeps the row on.
    return ctx.runsLocally ? "Models on your own machine don't cost anything to run" : null;
  }
  return null;
}
