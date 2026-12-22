// Dollar text for the money card and results (design §3).
// WHY: under a cent shows "under 1¢" (not "$0.00", which would read as free); unknown never shows a number.
export function formatUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return 'price unknown';
  if (usd > 0 && usd < 0.005) return 'under 1¢';
  return `$${usd.toFixed(2)}`;
}
