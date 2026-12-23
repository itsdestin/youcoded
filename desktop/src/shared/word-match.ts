// "lease" must not find "please": in scripts that put spaces between words, a searched word is found only where
// a word starts. Chinese, Japanese, Thai and the like have no such starts, so they match anywhere.
const WORD = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}\p{M}]/u;
const DIGIT = /\p{N}/u;
const LOWER = /\p{Ll}/u;
const UPPER = /\p{Lu}/u;

/** Whether one word ends and another begins just before text[i] (camelCase and letters/digits count). */
function breaks(text: string, i: number): boolean {
  if (i <= 0 || i >= text.length) return true;
  const a = text[i - 1];
  const b = text[i];
  if (!WORD.test(a) || !WORD.test(b)) return true;
  return (LOWER.test(a) && UPPER.test(b)) || DIGIT.test(a) !== DIGIT.test(b);
}

export function startsWord(text: string, i: number): boolean {
  return !WORD.test(text[i] ?? '') || breaks(text, i);
}

/** Where the lower-case `term` begins a word in `text`: the first place it is a whole word, else the first place. */
export function findWord(text: string, term: string): { at: number; whole: boolean } | null {
  // İ is the one letter that grows when lower-cased, which would shift every position after it.
  const lower = text.replace(/\u0130/g, 'i').toLowerCase();
  // Text that already holds a separate dot (a decomposed İ) keeps the term's.
  if (!/i\u0307/.test(lower)) term = term.replace(/i\u0307/g, 'i');
  let first: { at: number; whole: boolean } | null = null;
  for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + 1)) {
    if (!startsWord(text, at)) continue;
    const end = at + term.length;
    if (!WORD.test(text[end - 1] ?? '') || breaks(text, end)) return { at, whole: true };
    first ??= { at, whole: false };
  }
  return first;
}
