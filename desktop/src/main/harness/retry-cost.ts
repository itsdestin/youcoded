// When automatic retries stop early because they are costing real money (Destin, 2026-12-18 walkthrough:
// "a costly attempt gets one retry at most"; Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/empty_response_guard.py, MIT).
//
// WHY here and not in the empty-reply path: that path already re-asks exactly once. The ladder that can burn money
// is the service-failure retry (about a minute of re-sending the whole prompt), so the rule lives where it can bite.
const COSTLY_ATTEMPT_USD = 0.25;

/** Did one failed attempt that streamed before failing cost at least the threshold? `null` (free, local, no price card,
 *  nothing streamed) never counts: an unknown cost must never block a retry (fails open). */
export function attemptWasCostly(costUsd: number | null): boolean {
  return costUsd !== null && costUsd >= COSTLY_ATTEMPT_USD;
}
