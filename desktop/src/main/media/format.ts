// Under a cent shows "under 1¢" ($0.00 reads as free); unknown shows no number.
export function formatUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return 'price unknown';
  if (usd > 0 && usd < 0.005) return 'under 1¢';
  return `$${usd.toFixed(2)}`;
}
