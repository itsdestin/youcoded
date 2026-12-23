// DuckDuckGo HTML search, the last keyless fallback. Shape pinned by
// tests/fixtures/search/*.
//   - HTTP 202 is rate limiting: never retry.
//   - Result links are redirect wrappers (//duckduckgo.com/l/?uddg=<target>&amp;…).
import { SearchBackend, SearchBackendError, SearchResult } from './types';

const HOST = 'html.duckduckgo.com';
const MAX_RESULTS = 8;

// Out-of-range code points from untrusted HTML would make fromCodePoint throw past
// the SearchBackendError contract; keep the entity text instead.
function codePointToChar(literal: string, cp: number): string {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : literal;
}

// &amp; is decoded LAST so a decoded "&" is never re-read.
function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => codePointToChar(m, parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => codePointToChar(m, parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}

// Strip tags, then decode entities.
function cleanText(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

// Redirect href -> real URL, or null.
function resolveRedirect(rawHref: string): string | null {
  // HTML-unescape first so "&amp;" becomes a real "&" query separator.
  const href = decodeEntities(rawHref);
  try {
    // href starts with "//" (protocol-relative); give it a scheme so URL parses.
    const target = new URL(href.startsWith('//') ? `https:${href}` : href).searchParams.get('uddg');
    if (target && /^https?:/i.test(target)) return target;
  } catch {
    /* not a parseable URL — fall through */
  }
  // Some variants link directly; dropping those would fake "no results".
  if (/^https?:\/\//i.test(href)) return href;
  return null;
}

export const ddgBackend: SearchBackend = {
  id: 'ddg',
  async search(query, { signal, fetchImpl = fetch }) {
    const url = `https://${HOST}/html/?q=${encodeURIComponent(query)}`;

    let res: Response;
    try {
      res = await fetchImpl(url, { headers: { 'User-Agent': 'YouCoded' }, signal });
    } catch (err) {
      // NEVER swallow an abort — rethrow the caller's cancellation untouched.
      if (signal.aborted) throw err;
      throw new SearchBackendError(`Could not reach ${HOST} — check the network connection.`);
    }

    // 202 is DDG's rate-limit signal — permanent so the chain never retries it.
    if (res.status === 202) {
      throw new SearchBackendError('DuckDuckGo is rate-limiting requests from this network right now.', true);
    }
    if (!res.ok) throw new SearchBackendError(`DuckDuckGo answered HTTP ${res.status}.`);

    const html = await res.text();

    // `class` precedes `href` in the markup.
    const anchorRe = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    const anchors: { href: string; titleHtml: string; end: number }[] = [];
    for (let m = anchorRe.exec(html); m; m = anchorRe.exec(html)) {
      anchors.push({ href: m[1], titleHtml: m[2], end: anchorRe.lastIndex });
    }

    // No anchors on a 2xx means the markup changed: say so, not "no results".
    if (anchors.length === 0) {
      throw new SearchBackendError("DuckDuckGo's result markup changed — the fallback parser needs updating.", true);
    }

    // Positions let each snippet be matched to its title; some have none.
    const snippetRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
    const snippets: { html: string; start: number }[] = [];
    for (let m = snippetRe.exec(html); m; m = snippetRe.exec(html)) {
      snippets.push({ html: m[1], start: m.index });
    }

    const results: SearchResult[] = [];
    for (let i = 0; i < anchors.length && results.length < MAX_RESULTS; i++) {
      const target = resolveRedirect(anchors[i].href);
      if (!target) continue; // skip anything that isn't a real destination link
      const nextEnd = i + 1 < anchors.length ? anchors[i + 1].end : Infinity;
      // The snippet for this result sits between this title and the next one.
      const snippetHtml = snippets.find((s) => s.start > anchors[i].end && s.start < nextEnd)?.html;
      const title = cleanText(anchors[i].titleHtml) || target;
      const snippet = snippetHtml ? cleanText(snippetHtml) : '';
      results.push({ title, url: target, ...(snippet ? { snippet } : {}) });
    }
    return results;
  },
};
