/** Does the text hold the typed words from the start of a word? "cv" must not find "mcvpkg". */
export function startsAWord(text: string, query: string): boolean {
  const escaped = query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A query that begins with punctuation ("#tag", ".env") has no word start of its own.
  const lead = /^[\p{L}\p{N}]/u.test(query.trim()) ? '(?<![\\p{L}\\p{N}])' : '';
  return new RegExp(lead + escaped, 'iu').test(text);
}

/** A name also matches inside a word ("mail" finds "Gmail"), once enough is typed to mean something. */
export function matchesName(name: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return startsAWord(name, q) || (q.length >= 3 && name.toLowerCase().includes(q));
}
