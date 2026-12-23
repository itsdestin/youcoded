// The one line under a search result showing where the words were said.

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function SearchSnippet({ text, terms }: { text: string; terms: readonly string[] }) {
  // A capture group makes `split` keep the matches, at the odd positions.
  const parts = terms.length ? text.split(new RegExp(`(${terms.map(escape).join('|')})`, 'gi')) : [text];
  return (
    <p data-search-snippet className="truncate text-2xs text-fg-2 mt-0.5 mb-0.5">
      {parts.map((part, i) => (i % 2
        ? <mark key={i} className="rounded-sm bg-accent/30 text-fg">{part}</mark>
        : part))}
    </p>
  );
}
