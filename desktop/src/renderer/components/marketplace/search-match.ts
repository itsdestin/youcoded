/** Does the text hold the typed words from the start of a word? "cv" must not find "mcvpkg". */
export function startsAWord(text: string, query: string): boolean {
  const escaped = query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A query that begins with punctuation ("#tag", ".env") has no word start of its own.
  const lead = /^[\p{L}\p{N}]/u.test(query.trim()) ? '(?<![\\p{L}\\p{N}])' : '';
  return new RegExp(lead + escaped, 'iu').test(text);
}
