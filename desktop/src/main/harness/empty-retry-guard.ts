// Retry cost guard for EMPTY replies (plan decisions: "Retry cost guard as Hermes"; §3 item 4).
//
// Ported from Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/empty_response_guard.py (MIT, a16b96b1). An empty reply is re-asked, and every re-ask
// bills the whole prompt again. Two guards, both failing OPEN (missing usage or any generated tokens never classify):
//  1. Deterministic empty: two empties in a row, same model and finish reason, both with usage present and ZERO
//     output (reasoning counts as output) -> stop retrying at once; the same request will answer the same way.
//  2. Cost: when one empty attempt cost at least $0.25 the retry budget drops from 3 to 1.
// Reasoning-only replies are NOT empties for guard 1: that case belongs to the thinking-only recovery path.

export const EMPTY_COST_THRESHOLD_USD = 0.25;
const DEFAULT_EMPTY_RETRY_BUDGET = 3;
const REDUCED_EMPTY_RETRY_BUDGET = 1;

export interface EmptyAttempt {
  model: string;
  finishReason: string;
  /** Provider reported token counts for this attempt (with a non-zero prompt, else it is no evidence). */
  usagePresent: boolean;
  /** usagePresent and output + reasoning tokens were both zero. */
  zeroOutput: boolean;
  /** Estimated or provider-reported USD for this attempt; null when unknown (never blocks a retry). */
  costUsd: number | null;
}

export class EmptyRetryGuard {
  private attempts: EmptyAttempt[] = [];

  /** Any real step ends the streak (Hermes clears history when the empty-retry counter is back at 0). */
  reset(): void { this.attempts = []; }

  record(attempt: EmptyAttempt): void { this.attempts.push(attempt); }

  /** Two or more empties in a row, same model and finish reason, all proven zero-output by usage. */
  deterministic(): boolean {
    if (this.attempts.length < 2) return false;
    const first = this.attempts[0];
    return this.attempts.every(a => a.model === first.model && a.finishReason === first.finishReason && a.usagePresent && a.zeroOutput);
  }

  /** Retries allowed for this streak: 3, or 1 once an attempt costs the threshold or more. */
  budget(threshold = EMPTY_COST_THRESHOLD_USD): number {
    const last = this.attempts[this.attempts.length - 1];
    return last && last.costUsd !== null && last.costUsd >= threshold ? REDUCED_EMPTY_RETRY_BUDGET : DEFAULT_EMPTY_RETRY_BUDGET;
  }

  /** May the caller retry now, having already retried `retriesDone` times this streak? */
  mayRetry(retriesDone: number): boolean {
    return !this.deterministic() && retriesDone < this.budget();
  }
}
