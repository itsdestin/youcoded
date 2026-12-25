// Finds clickable web URLs and file paths in assistant text. Unlike gfm autolinking it also covers backticks and
// code blocks.
import { detectFilepaths } from '../hooks/useInlineFilepathDetector';

export interface LinkToken {
  kind: 'url' | 'path';
  text: string;
  value: string;
  start: number;
  end: number;
}

// Grab greedily, then trim sentence punctuation (trimTrailing). The lookbehind rejects mid-word matches.
const URL_RE = /(?<![A-Za-z0-9])https?:\/\/[^\s<>"'`\\^{}|[\]]+/g;

function countChar(s: string, c: string): number {
  let n = 0;
  for (const ch of s) if (ch === c) n++;
  return n;
}

/** Trims sentence punctuation; a closing paren stays only if the URL opened one. */
function trimTrailing(raw: string): string {
  let url = raw;
  for (;;) {
    const last = url[url.length - 1];
    if (last === undefined) break;
    if ('.,;:!?'.includes(last)) { url = url.slice(0, -1); continue; }
    if (last === ')' && countChar(url, '(') < countChar(url, ')')) { url = url.slice(0, -1); continue; }
    break;
  }
  return url;
}

export function detectUrls(text: string): LinkToken[] {
  const out: LinkToken[] = [];
  URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_RE.exec(text))) {
    const url = trimTrailing(m[0]);
    const schemeEnd = url.indexOf('//') + 2;
    if (url.length <= schemeEnd) continue;
    out.push({ kind: 'url', text: url, value: url, start: m.index, end: m.index + url.length });
  }
  return out;
}

/** Left to right, never overlapping. URLs win ties. */
export function detectLinkTokens(
  text: string,
  opts: { filepaths: boolean; root?: string },
): LinkToken[] {
  // No slash, no match: every URL and path pattern needs one. Runs once per text node (highlighting makes ~100k).
  if (!text.includes('/') && !text.includes('\\')) return [];

  const urls = detectUrls(text);
  if (!opts.filepaths) return urls;
  const paths: LinkToken[] = detectFilepaths(text, opts.root)
    .filter((p) => !urls.some((u) => p.start < u.end && u.start < p.end))
    .map((p) => ({
      kind: 'path' as const,
      text: text.slice(p.start, p.end),
      value: p.path,
      start: p.start,
      end: p.end,
    }));
  return [...urls, ...paths].sort((a, b) => a.start - b.start);
}
