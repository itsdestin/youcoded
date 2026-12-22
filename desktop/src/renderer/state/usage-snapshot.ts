// src/renderer/state/usage-snapshot.ts
//
// Everything the /usage and /cost card is made of, outside App.tsx so a test can pin it.
// Returning null makes the dispatcher treat /usage as unhandled and send the text to the model.
import { selectNativeStatusChips } from '../components/StatusBar';
import type { SessionTotals } from './session-totals';
import { nativeDisplayTotals } from './status-widgets';
import type { TurnUsage, UsageSnapshot } from './chat-types';

/** The statusline figures, a minimal structural shape. */
export interface StatuslineStats {
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  /** The window, not a count of what is in it: see contextUsedTokens. */
  contextTokens: number | null;
  contextUsedTokens?: number | null;
  duration: number | null;
  apiDuration: number | null;
  linesAdded: number | null;
  linesRemoved: number | null;
}

/** Account-wide Claude subscription utilization, as read from the usage cache. */
export interface SubscriptionUsage {
  /** `utilization` null: an Antigravity limit named without a number. */
  five_hour?: { utilization: number | null; resets_at: string };
  seven_day?: { utilization: number | null; resets_at: string };
  /** Windows neither 5h nor 7d, with their length in minutes (the ChatGPT free plan has one
   *  30-day window). Mirrors `ChatGptUsage.other`. */
  other?: Array<{ utilization: number; resets_at: string; minutes: number }>;
}

/** Drop windows whose reset time has passed: the cache is written only while a Claude Code
 *  session runs, so a stale "95%" would linger. */
export function pruneExpiredUsage(
  usage: SubscriptionUsage | null | undefined,
  now: number = Date.now(),
): SubscriptionUsage | null {
  if (!usage || typeof usage !== 'object') return null;
  const out: SubscriptionUsage = {};
  // Kept when the reset is unknown: guessing "expired" would hide a real number.
  const live = (win: { utilization: number | null; resets_at: string } | null | undefined) => {
    if (!win || win.utilization == null) return false;
    const t = win.resets_at ? Date.parse(win.resets_at) : NaN;
    return !(Number.isFinite(t) && t <= now);
  };
  for (const key of ['five_hour', 'seven_day'] as const) {
    const win = usage[key];
    if (live(win)) out[key] = win!;
  }
  // Drop the key when none survive, so [] never reads as "has windows".
  if (Array.isArray(usage.other)) {
    // isFinite: a NaN length would paint "NaNh".
    const rest = usage.other.filter((w) => w && Number.isFinite(w.minutes) && w.minutes > 0 && live(w));
    if (rest.length) out.other = rest;
  }
  return Object.keys(out).length ? out : null;
}

/** The bit of a session's chat state this derivation reads. */
export interface UsageSnapshotSession {
  timeline: ReadonlyArray<{ kind: string; turnId?: string }>;
  assistantTurns: ReadonlyMap<string, { usage?: TurnUsage | null }>;
  inProgressUsage?: TurnUsage | null;
  totals?: SessionTotals;
  /** Occupancy re-based by /compact or /clear, as the bar reads it. */
  contextUsedOverride?: number | null;
  /** The current model's window, re-pushed on a model swap. */
  sessionContext?: { contextWindowTokens?: number | null } | null;
}

/** The current model's window, else the last turn's: the turn's own contextLength describes
 *  the model it ran on, so a swap would leave the old one. Shared with the bar. */
export function nativeContextWindow(session: UsageSnapshotSession | undefined): number | null {
  return session?.sessionContext?.contextWindowTokens || selectNativeUsage(session)?.contextLength || null;
}

export interface UsageSnapshotInput {
  sessionId: string;
  now: number;
  /** Claude Code's statusline figures, if it has written any. */
  stats: StatuslineStats | null | undefined;
  /** Claude Code's context reading (percent REMAINING), if any. */
  contextPercent: number | null;
  usage: SubscriptionUsage | null;
  /** Which plan `usage` belongs to; absent = 'claude'. */
  subscriptionPlan?: 'claude' | 'chatgpt' | 'antigravity';
  /** True for a YouCoded-runtime session. Gates every native fallback below. */
  isNative: boolean;
  session: UsageSnapshotSession | undefined;
}

/** Shared by the bar and /usage. Returns store-owned objects, never a copy: the bar needs
 *  stable references. */
export function selectNativeUsage(session: UsageSnapshotSession | undefined): TurnUsage | null {
  if (!session) return null;
  if (session.inProgressUsage) return session.inProgressUsage;
  for (let i = session.timeline.length - 1; i >= 0; i--) {
    const entry = session.timeline[i];
    if (entry.kind !== 'assistant-turn' || !entry.turnId) continue;
    const usage = session.assistantTurns.get(entry.turnId)?.usage;
    if (usage) return usage;
  }
  return null;
}

/** Freezes the live figures for /usage and /cost; null when there is nothing yet (a new Claude
 *  Code session). */
export function buildUsageSnapshot(input: UsageSnapshotInput): UsageSnapshot | null {
  const { sessionId, now, stats, contextPercent: ctx, usage, isNative, session, subscriptionPlan } = input;

  // Native fallback: a native session runs no statusline, so figures come from the app's totals.
  // Claude Code turns accumulate into session.totals too, and the statusline's token fields
  // describe one request, so card and status bar both read the totals.
  const totals = isNative
    ? nativeDisplayTotals(session?.totals, session?.inProgressUsage)
    : session?.totals ?? null;
  // Context: the same selector as the status bar's pill.
  const nativeUsage = isNative ? selectNativeUsage(session) : null;
  const nativeChips = selectNativeStatusChips(nativeUsage, isNative ? nativeContextWindow(session) : null, session?.contextUsedOverride);

  // Every session has `totals` (a new one is all zeros), so ask whether anything was recorded.
  const totalsHaveContent = !!totals && (
    totals.inputTokens > 0 || totals.outputTokens > 0 || totals.costUsd > 0
    || totals.linesAdded > 0 || totals.linesRemoved > 0 || totals.specialistRuns > 0
    || totals.anyPriced || totals.anyUnpriced || totals.anyFree
  );
  // Native: the totals object existing opens the card. Claude Code: it must hold something.
  const totalsCountAsPresent = isNative ? !!totals : totalsHaveContent;
  // An Antigravity chat always gets a card: null would send /usage to the model, spending quota.
  if (!stats && ctx == null && !usage && !totalsCountAsPresent && subscriptionPlan !== 'antigravity') return null;

  // Zero tokens mean "nothing measured" until a turn is counted (inputTokens > 0; every billed
  // request has a prompt); then zeros are real. A statusline zero always wins. Same `measured`
  // rule as StatusBar.tsx.
  const measured = !!totals && totals.inputTokens > 0;
  const fromTotals = (v: number | undefined) => (measured ? v ?? null : null);
  // Line counts come from patch events, not requests: judged per field.
  const fromTotalLines = (v: number | undefined) => (v != null && v > 0 ? v : null);

  return {
    entryId: `usage-${sessionId}-${now}`,
    timestamp: now,
    // Unpriced work adds nothing to costUsd, so a 0 would be false: omit it.
    costUsd: stats?.costUsd ?? (totals?.anyPriced ? totals.costUsd : null),
    // Metered with no published rate is not "free to run".
    costIsPartial: stats?.costUsd == null && !!totals?.anyUnpriced,
    // Not for Antigravity: the sentence promises specialists are counted, and agy does not report them.
    countsFromSessionTotals: !stats && !!totals && subscriptionPlan !== 'antigravity',
    specialistRuns: totals?.specialistRuns ?? 0,
    inputTokens: fromTotals(totals?.inputTokens),
    outputTokens: fromTotals(totals?.outputTokens),
    cacheReadTokens: fromTotals(totals?.cacheReadTokens),
    cacheCreationTokens: fromTotals(totals?.cacheCreationTokens),
    // What the chat holds, for the "freed N tokens" line, not the window's size.
    contextTokens: stats?.contextUsedTokens ?? null,
    // Same precedence as the status bar's ContextPopup.
    contextPercent: ctx ?? nativeChips?.contextPct ?? null,
    // The harness reports no wall or thinking time: omit the rows.
    duration: stats?.duration ?? null,
    apiDuration: stats?.apiDuration ?? null,
    linesAdded: stats?.linesAdded ?? fromTotalLines(totals?.linesAdded),
    linesRemoved: stats?.linesRemoved ?? fromTotalLines(totals?.linesRemoved),
    // Claude Code's own line count covers every edit; the app's leaves out ones too large to compare.
    ...(stats?.linesAdded == null && totals?.largeChanges ? { largeChangesLeftOut: totals.largeChanges } : {}),
    fiveHourUtilization: usage?.five_hour?.utilization ?? null,
    fiveHourResetsAt: usage?.five_hour?.resets_at ?? null,
    sevenDayUtilization: usage?.seven_day?.utilization ?? null,
    sevenDayResetsAt: usage?.seven_day?.resets_at ?? null,
    // Absent, not [], when there are none, so older snapshots compare equal.
    ...(usage?.other?.length ? { otherWindows: usage.other } : {}),
    subscriptionPlan: subscriptionPlan ?? 'claude',
  };
}
