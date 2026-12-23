// Wire shapes of the usage view (design 2026-09-29, docs/active/design/2026-09-29-usage-stats/, card #231):
// totals by hour and day, per provider and model, plus the live limits and balances above them.

import type { AgyUsage } from './agy-usage';

/** Who the work was billed to. `claude-code`, `chatgpt` and `antigravity` are plans (no per-use charge),
 *  `openrouter` and `api` bill per use, `local` is free. */
export type UsageProviderId = 'claude-code' | 'chatgpt' | 'antigravity' | 'openrouter' | 'api' | 'local';

/** One model's work within one time slot. */
export interface UsageEntry {
  provider: UsageProviderId;
  /** The model's display name, as the model picker shows it where it is known. */
  model: string;
  /** Everything the provider processed: what was sent (cached or not) plus what came back. */
  tokens: number;
  /** Money billed (OpenRouter, API keys). null on a plan, on this computer, or when nothing could be priced. */
  costUsd: number | null;
  /** Plans only: what the same work would cost at pay-per-use prices. An estimate, never a charge. */
  estimateUsd: number | null;
  /** Billed per use, but some of these tokens had no known price, so `costUsd` is not the whole bill. */
  unpriced?: boolean;
}

export interface UsageSlot {
  /** Epoch ms of the slot's start. */
  start: number;
  entries: UsageEntry[];
}

/** How full one plan window was over time. A drop is a reset. */
export interface LimitSeries {
  provider: 'claude-code' | 'chatgpt';
  window: 'five_hour' | 'seven_day';
  points: Array<{ t: number; pct: number }>;
}

export interface UsageHistory {
  /** When this computer started counting. Claude Code's own records can reach further back. */
  since: number;
  /** The last 24 hours, oldest first. */
  hours: UsageSlot[];
  /** The last 90 days, oldest first. */
  days: UsageSlot[];
  limits: LimitSeries[];
  /** Claude Code's records are still being read; ask again shortly. */
  stillReading?: boolean;
}

interface UsageWindow { utilization: number | null; resets_at: string }
export interface UsagePlanWindows {
  five_hour?: UsageWindow | null;
  seven_day?: UsageWindow | null;
  other?: Array<UsageWindow & { minutes: number }> | null;
}

/** What ChatGPT reports beyond the two plan bars. */
export interface ChatGptUsageExtras {
  credits?: { balance: number; unlimited: boolean } | null;
  modelLimits?: Array<{ model: string; utilization: number; resets_at: string }>;
}

/** The limits and balances as they stand now. A figure a provider does not report is simply absent. */
export interface UsageAccounts {
  claude?: UsagePlanWindows | null;
  chatgpt?: ChatGptUsageExtras & { windows?: UsagePlanWindows | null };
  antigravity?: AgyUsage | null;
  openrouter?: {
    /** Credit left: the account's balance, capped by the key's own spending limit when that is smaller. */
    balanceUsd: number;
    /** Which of the two set the number. */
    limitedBy: 'account' | 'key';
    checkedAt: number;
  };
}
