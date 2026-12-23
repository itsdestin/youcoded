// The one line under a search result showing where the words were said.
import { startsWord } from '../../../shared/word-match';

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function SearchSnippet({ text, terms }: { text: string; terms: readonly string[] }) {
  // Plain text at even positions, matches at odd ones.
  const parts: string[] = [];
  let from = 0;
  for (const m of terms.length ? text.matchAll(new RegExp(terms.map(escape).join('|'), 'gi')) : []) {
    if (!startsWord(text, m.index)) continue;
    parts.push(text.slice(from, m.index), m[0]);
    from = m.index + m[0].length;
  }
  parts.push(text.slice(from));
  return (
    <p data-search-snippet className="truncate text-2xs text-fg-2 mt-0.5 mb-0.5">
      {parts.map((part, i) => (i % 2
        ? <mark key={i} className="rounded-sm bg-accent/30 text-fg">{part}</mark>
        : part))}
    </p>
  );
}
