import type { UsageSnapshot } from '../state/chat-types';
import { ProgressBar } from './ui';
import { PlanWindows, formatResetsAt, utilizationColor } from './plan-windows';
import { selectCacheReuse } from '../state/cache-reuse';

// Inline snapshot card for /cost and /usage; the status bar handles the live view.
// The 5-hour and 7-day blocks show in EVERY kind of session (the status bar hides
// them in native ones) and say they measure the whole account.

interface Props {
  snapshot: UsageSnapshot;
}

// Word-for-word StatusBar.tsx's SCOPE_NOTE.
const SCOPE_NOTE = 'Counts this session so far, including specialists.';
// Byte-for-byte StatusBar.tsx's cost chip sentences: change both together.
// "available", not "published": the lookup can fail when a price does exist.
const PARTIAL_NOTE = 'Models with no available price are not included in this total.';
const UNPRICED_NOTE =
  "This provider bills for usage, but no price is available for this model here, so the session cost can't be totalled.";

function formatCost(v: number): string {
  // Never show "$0.00" while money is being spent.
  if (v < 0.01) return '<$0.01';
  return `$${v.toFixed(2)}`;
}

// Exact count with separators; the card has room the bar doesn't.
function formatTokens(v: number): string {
  return v.toLocaleString();
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  if (m === 0) return `${s}s`;
  return `${m}m ${s}s`;
}


// Context is REMAINING, so its colours invert utilizationColor. Thresholds match
// StatusBar's contextColor.
function contextRemainingColor(pct: number | null): string {
  if (pct == null) return 'var(--fg-muted)';
  if (pct < 20) return '#ef4444';
  if (pct < 50) return '#f59e0b';
  return '#10b981';
}

// `percent` is 0-100 (the usage cache already is). The status colours are
// deliberately not theme colours.
function UsageBar({ percent, color, label }: { percent: number; color: string; label: string }) {
  return <ProgressBar percent={percent} color={color} className="w-full" aria-label={label} />;
}

export default function UsageCard({ snapshot: s }: Props) {
  const cacheTotal = (s.cacheReadTokens ?? 0) + (s.cacheCreationTokens ?? 0);
  // `!= null`, not `> 0`: a cold prompt cache really reads 0. Native zeros are
  // already collapsed to null upstream.
  const cacheMeasured = s.cacheReadTokens != null || s.cacheCreationTokens != null;
  // The same selector as the status bar.
  const cacheReuse = selectCacheReuse(s, null);

  const contextColor = contextRemainingColor(s.contextPercent);

  // No value, no row. A cost of exactly 0 hides, as the status bar's chip does.
  const showCost = s.costUsd != null && s.costUsd > 0;
  // Nothing could be priced but the provider bills: say so.
  const showUnpriced = !showCost && !!s.costIsPartial;
  const showTokens = s.inputTokens != null || s.outputTokens != null || cacheMeasured;
  // A chat whose only edit was too large to count still shows the total and why.
  const showLines = !!(s.linesAdded || s.linesRemoved || s.largeChangesLeftOut);
  const showSessionSection = showCost || showUnpriced || s.duration != null || showTokens || showLines;
  // Any window counts (a free plan has only a 30-day one). Antigravity can give a
  // reset with no utilization, drawn as Unknown.
  const windowFrom = (utilization: number | null, resets: string | null) => (utilization != null || (s.subscriptionPlan === 'antigravity' && resets != null)
    ? { utilization, resets_at: resets ?? '' } : null);
  const fiveHour = windowFrom(s.fiveHourUtilization, s.fiveHourResetsAt);
  const sevenDay = windowFrom(s.sevenDayUtilization, s.sevenDayResetsAt);
  const showSubscription = !!fiveHour || !!sevenDay || !!s.otherWindows?.length;
  // Every row omitted: one line, so the card reads as empty rather than broken.
  const nothingMeasured = !showSessionSection && s.contextPercent == null && !showSubscription;

  return (
    <div className="flex justify-start px-4 py-1">
      <div className="max-w-[85%] rounded-2xl rounded-bl-sm bg-inset border border-edge-dim px-5 py-4 text-fg">
        <div className="flex items-baseline justify-between mb-3">
          <div className="text-xs font-medium text-fg-muted">Session usage</div>
          <div className="text-xs text-fg-muted">{new Date(s.timestamp).toLocaleTimeString()}</div>
        </div>

        {/* Only for this app's own per-turn accounting: Claude Code's figures are its own. */}
        {showSessionSection && s.countsFromSessionTotals && (
          <p className="text-xs text-fg-muted mb-3">
            {SCOPE_NOTE}
            {/* The count shows only when there is one. */}
            {!!s.specialistRuns &&
              ` ${s.specialistRuns} specialist run${s.specialistRuns === 1 ? '' : 's'} so far.`}
          </p>
        )}

        {/* A session that has measured nothing says so in one line. */}
        {nothingMeasured && (
          <p className="text-xs text-fg-muted">
            No usage to show yet &mdash; numbers appear here after the assistant&apos;s first reply.
          </p>
        )}

        {/* Cost + duration, each only if it has a value. */}
        {(showCost || showUnpriced || s.duration != null) && (
          <div className="flex items-end gap-6 mb-4">
            {showCost && (
              <div>
                <div className="text-2xl font-semibold tabular-nums">{formatCost(s.costUsd!)}</div>
                <div className="text-xs text-fg-muted">session cost</div>
              </div>
            )}
            {showUnpriced && (
              <div>
                {/* Muted: an absent figure, not an alert. */}
                <div className="text-2xl font-semibold text-fg-muted">not listed</div>
                <div className="text-xs text-fg-muted">session cost</div>
              </div>
            )}
            {s.duration != null && (
              <div>
                <div className="text-lg font-medium tabular-nums">{formatDuration(s.duration)}</div>
                <div className="text-xs text-fg-muted">
                  {s.apiDuration != null && s.duration > 0
                    ? `${Math.round((s.apiDuration / s.duration) * 100)}% active`
                    : 'elapsed'}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Says what is true, never a guessed cause; same wording as the cost chip. */}
        {showCost && s.costIsPartial && (
          <p className="text-xs text-fg-muted -mt-3 mb-4">{PARTIAL_NOTE}</p>
        )}
        {showUnpriced && <p className="text-xs text-fg-muted -mt-3 mb-4">{UNPRICED_NOTE}</p>}

        {/* Each cell only when it has a number. */}
        {showTokens && (
          <div className="grid grid-cols-3 gap-3 mb-4 text-sm">
            {s.inputTokens != null && (
              <div>
                <div className="text-fg-muted text-xs mb-0.5">Input</div>
                <div className="tabular-nums">{formatTokens(s.inputTokens)}</div>
              </div>
            )}
            {s.outputTokens != null && (
              <div>
                <div className="text-fg-muted text-xs mb-0.5">Output</div>
                <div className="tabular-nums">{formatTokens(s.outputTokens)}</div>
              </div>
            )}
            {cacheMeasured && (
              <div>
                <div className="text-fg-muted text-xs mb-0.5">
                  Cache{cacheReuse.ratio != null && ` · ${Math.round(cacheReuse.ratio * 100)}% reused`}
                </div>
                <div className="tabular-nums">{formatTokens(cacheTotal)}</div>
              </div>
            )}
          </div>
        )}

        {/* How much is LEFT: words, fill and aria label all say "remaining". */}
        {s.contextPercent != null && (
          <div className="mb-3">
            <div className="flex justify-between text-xs mb-1">
              <span className="text-fg-muted">Context remaining</span>
              {/* The bar carries the colour. */}
              <span className="tabular-nums text-fg-2">
                {Math.round(s.contextPercent)}%
              </span>
            </div>
            <UsageBar percent={s.contextPercent} color={contextColor} label="Context remaining" />
          </div>
        )}

        {/* Not gated on session kind: native sessions see the limits only here. */}
        {showSubscription && (
          // Spacing, not a border-t: no full-width line inside a card.
          <div className="space-y-2 mt-1">
            {/* Shared with the Model Providers rows. */}
            <PlanWindows usage={{
              five_hour: fiveHour,
              seven_day: sevenDay,
              // Odd-length windows ("30-day limit"), undefined when none.
              other: s.otherWindows ?? null,
            }} />
            {/* ACCOUNT-wide, not session-scoped; the line says so and names the plan. */}
            <p className="text-3xs text-fg-muted pt-1">
              {s.subscriptionPlan === 'chatgpt'
                ? 'Measured across your whole ChatGPT plan, not just this conversation.'
                : s.subscriptionPlan === 'antigravity'
                // Antigravity keeps separate limits per model group.
                ? 'Measured across your whole Antigravity plan for this group of models, not just this conversation.'
                : 'Measured across your whole Claude account, not just this conversation.'}
            </p>
          </div>
        )}

        {/* Lines changed — only if non-zero, to avoid clutter on conversational sessions */}
        {showLines && (
          // Spacing, not a border-t.
          <div className="mt-4 text-xs text-fg-muted">
            {/* The + and − already say added and removed. */}
            <span className="tabular-nums">+{s.linesAdded ?? 0}</span>
            {' / '}
            <span className="tabular-nums">−{s.linesRemoved ?? 0}</span>
            {' lines changed'}
            {/* An edit too large to compare is left out of the total; say so. */}
            {!!s.largeChangesLeftOut && ` · ${s.largeChangesLeftOut === 1 ? '1 large change' : `${s.largeChangesLeftOut} large changes`} not counted`}
          </div>
        )}
      </div>
    </div>
  );
}
