// The spending pause amount: one rule for what main saves and what the settings row accepts.

/** US dollars in whole cents, 0.01 to 10,000; anything else reads as off. */
export function normalizeSpendPause(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const cents = Math.round(value * 100);
  return cents >= 1 && cents <= 1_000_000 && Math.abs(value * 100 - cents) < 1e-6 ? cents / 100 : null;
}

/** What someone typed ("2", "$0.50", ".5"), or null when it is not a usable amount. */
export function parseSpendPause(raw: string): number | null {
  // Thousands commas are accepted: the rejection message itself writes "10,000".
  const m = /^\$?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{0,2})?|\.\d{1,2})$/.exec(raw.trim());
  return m ? normalizeSpendPause(Number(m[1].replace(/,/g, ''))) : null;
}
