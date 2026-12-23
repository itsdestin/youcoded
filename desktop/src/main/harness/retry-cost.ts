// Automatic retries stop early when an attempt costs real money (the service-failure ladder re-sends
// the whole prompt for about a minute).
const COSTLY_ATTEMPT_USD = 0.25;

// null (free, local, unpriced) never counts: unknown cost must not block a retry.
export function attemptWasCostly(costUsd: number | null): boolean {
  return costUsd !== null && costUsd >= COSTLY_ATTEMPT_USD;
}
