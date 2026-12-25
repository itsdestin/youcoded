// Search matching for name-shaped lists (models, skills, themes…). Every typed word must appear somewhere in the row,
// in any order, with punctuation treated as a space, so "gpt 5.6" finds "GPT-5.6 Luna".

/** Punctuation between words is interchangeable with a space when matching. */
const loosen = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ');

/**
 * True when every whitespace-separated word of `query` appears in any of
 * `fields`. A blank query matches everything — callers show their default
 * view (favourites, full list) rather than filtering.
 */
export function matchesQuery(query: string, ...fields: (string | null | undefined)[]): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  // Fields joined with a wide gap so no term straddles two of them.
  const exact = fields.map((f) => (f ?? '').toLowerCase()).join('   ');
  // Loosened copy too: a typed hyphen matches a row with a space and vice versa.
  const loose = loosen(exact);
  return terms.every((t) => exact.includes(t) || loose.includes(loosen(t)));
}
