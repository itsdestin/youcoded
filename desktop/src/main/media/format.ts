const pad = (n: number) => String(n).padStart(2, '0');
/** The date for a file name, in this computer's time (toISOString is UTC: an evening file got tomorrow's date). */
export const localDay = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Under a cent shows "under 1¢" ($0.00 reads as free); unknown shows no number.
export function formatUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return 'price unknown';
  if (usd > 0 && usd < 0.005) return 'under 1¢';
  return `$${usd.toFixed(2)}`;
}
