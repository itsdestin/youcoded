// How the usage view writes amounts, and which figures belong to one account and range.
import type { UsageHistory, UsageProviderId, UsageSlot } from '../../../shared/usage-types';

export type UsageRange = '24h' | '2w' | '3m';

/** 1234 → "1.2k", 3_400_000 → "3.4M", 1.2e9 → "1.2B". */
export function formatTokenCount(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return `${n}`;
}

/** Dollars, never a false "$0.00"; whole dollars from $10 up. */
export function formatUsd(n: number): string {
  if (n === 0) return '$0';
  if (n < 0.01) return '<$0.01';
  if (n >= 10) return `$${Math.round(n).toLocaleString()}`;
  return `$${n.toFixed(2)}`;
}

/** The slots a range covers, holding only one account's work. */
export function slotsFor(history: UsageHistory, account: UsageProviderId, range: UsageRange): UsageSlot[] {
  const source = range === '24h' ? history.hours : history.days.slice(range === '2w' ? -14 : -90);
  return source.map((s) => ({ start: s.start, entries: s.entries.filter((e) => e.provider === account) }));
}

export interface ModelRow { model: string; tokens: number; usd: number | null; unpriced: boolean }

/** What each model used over the slots, most first. `billed` picks real money, else the pay-per-use estimate. */
export function modelRows(slots: UsageSlot[], billed: boolean): ModelRow[] {
  const rows = new Map<string, ModelRow>();
  for (const s of slots) for (const e of s.entries) {
    const row = rows.get(e.model) ?? { model: e.model, tokens: 0, usd: null, unpriced: false };
    row.tokens += e.tokens;
    const usd = billed ? e.costUsd : e.estimateUsd;
    if (usd !== null) row.usd = (row.usd ?? 0) + usd;
    row.unpriced ||= !!e.unpriced;
    rows.set(e.model, row);
  }
  return [...rows.values()].sort((a, b) => b.tokens - a.tokens);
}
