// A subscription's usage windows (5-hour, 7-day), drawn one way for the usage card and the
// Model Providers rows.
import React from 'react';
import { ProgressBar } from './ui';

/** `utilization` null = limit without a number: "Unknown" and no bar (empty would read unused). */
export interface PlanWindow { utilization: number | null; resets_at: string }
/** A window of another length. */
export interface OtherPlanWindow extends PlanWindow { minutes: number }
export interface PlanUsage {
  five_hour?: PlanWindow | null;
  seven_day?: PlanWindow | null;
  /** Windows that are neither 5h nor 7d (OpenAI's free plan reports one 30-day window), drawn
   *  after those two. */
  other?: OtherPlanWindow[] | null;
}

/** Hours, floored at 1 (never "0h"), matching main's windowLabel (providers/chatgpt-oauth.ts). */
function hoursOf(minutes: number): number {
  return Math.max(1, Math.round(minutes / 60));
}

/** Short name by length ("30d", "5h"), for the status-bar chip. */
export function windowLengthLabel(minutes: number): string {
  if (minutes >= 1440) return `${Math.round(minutes / 1440)}d`;
  return `${hoursOf(minutes)}h`;
}

/** "30-day limit". */
export function windowBarLabel(minutes: number): string {
  if (minutes >= 1440) return `${Math.round(minutes / 1440)}-day limit`;
  return `${hoursOf(minutes)}-hour limit`;
}

/** Other windows worth drawing, shortest first. `Number.isFinite` because NaN would paint "NaNh";
 *  sorted because main reorders them between polls and the chips would swap. */
export function usableOtherWindows<T extends { minutes: number }>(
  other: ReadonlyArray<T | null | undefined> | null | undefined,
): T[] {
  return (other ?? [])
    .filter((w): w is T => !!w && Number.isFinite(w.minutes) && w.minutes > 0)
    .slice()
    .sort((a, b) => a.minutes - b.minutes);
}

/** "resets in 2h 9m" / "4d" / "resetting"; empty for no date. */
export function formatResetsAt(iso: string | null | undefined): string {
  if (!iso) return '';
  try {
    const diff = new Date(iso).getTime() - Date.now();
    if (diff <= 0) return 'resetting';
    const hours = Math.floor(diff / 3_600_000);
    const mins = Math.floor((diff % 3_600_000) / 60_000);
    if (hours === 0) return `resets in ${mins}m`;
    if (hours < 24) return `resets in ${hours}h ${mins}m`;
    return `resets in ${Math.floor(hours / 24)}d`;
  } catch {
    return '';
  }
}

/** Theme-independent status colours: green <50%, amber to 80%, red above. */
export function utilizationColor(pct: number | null | undefined): string {
  if (pct == null) return 'var(--fg-muted)';
  if (pct >= 80) return '#ef4444';
  if (pct >= 50) return '#f59e0b';
  return '#10b981';
}

function WindowRow({ label, win }: { label: string; win: PlanWindow }) {
  const color = utilizationColor(win.utilization);
  return (
    <div>
      <div className="flex justify-between text-xs mb-1">
        <span className="text-fg-muted">{/* No dangling dot without a reset time. */}{[label, formatResetsAt(win.resets_at)].filter(Boolean).join(' · ')}</span>
        {/* The bar carries the colour; the number is text colour. */}
        <span className="tabular-nums text-fg-2">{win.utilization === null ? 'Unknown' : `${Math.round(win.utilization)}%`}</span>
      </div>
      {win.utilization !== null && <ProgressBar percent={win.utilization} color={color} className="w-full" aria-label={label} />}
    </div>
  );
}

/** All known windows (5-hour, 7-day, then others), or nothing. */
export function PlanWindows({ usage, className = '' }: { usage: PlanUsage | null | undefined; className?: string }) {
  const other = usableOtherWindows(usage?.other);
  if (!usage?.five_hour && !usage?.seven_day && other.length === 0) return null;
  return (
    <div className={`space-y-2 ${className}`}>
      {usage!.five_hour && <WindowRow label="5-hour limit" win={usage!.five_hour} />}
      {usage!.seven_day && <WindowRow label="7-day limit" win={usage!.seven_day} />}
      {other.map((w, i) => <WindowRow key={`${w.minutes}-${i}`} label={windowBarLabel(w.minutes)} win={w} />)}
    </div>
  );
}
