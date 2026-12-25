// Tavily backend, first in the chain when the user has added a key. Pinned to
// Tavily's documented shape (no live capture): POST https://api.tavily.com/search
// with a Bearer key, { query, max_results } → { results: [{ title, url, content }] }.
import { SearchBackend, SearchBackendError, SearchResult } from './types';

const ENDPOINT = 'https://api.tavily.com/search';
const HOST = 'api.tavily.com';
const MAX_RESULTS = 8;

export const tavilyBackend: SearchBackend = {
  id: 'tavily',
  async search(query, { key, signal, fetchImpl = fetch }) {
    // Cannot run keyless: fail early rather than get a 401.
    if (!key) throw new SearchBackendError('Tavily requires an API key.', true);

    let res: Response;
    try {
      res = await fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ query, max_results: MAX_RESULTS }),
        signal,
      });
    } catch (err) {
      // NEVER swallow an abort.
      if (signal.aborted) throw err;
      throw new SearchBackendError(`Could not reach ${HOST} — check the network connection.`);
    }

    // A rejected key is permanent: no retry, say where to fix it.
    if (res.status === 401 || res.status === 403) {
      throw new SearchBackendError('The Tavily API key was rejected — check it in Assistant settings → Cloud providers.', true);
    }
    if (!res.ok) throw new SearchBackendError(`Tavily answered HTTP ${res.status}.`);

    let body: any;
    try {
      // res.json() is inside the try: a cancel during the body read must stay an abort.
      body = await res.json();
    } catch (err) {
      if (signal.aborted || (err as { name?: string })?.name === 'AbortError') throw err;
      throw new SearchBackendError('Tavily returned a response this app could not parse.');
    }

    const rows = Array.isArray(body?.results) ? body.results : [];
    const results: SearchResult[] = [];
    for (const row of rows) {
      // Skip rows without a usable URL.
      if (!row?.url || typeof row.url !== 'string') continue;
      // A missing or blank title falls back to the URL.
      const title = (typeof row.title === 'string' ? row.title.trim() : '') || row.url;
      const snippet = typeof row.content === 'string' ? row.content.trim() : '';
      results.push({ title, url: row.url, ...(snippet ? { snippet } : {}) });
      if (results.length >= MAX_RESULTS) break;
    }
    return results;
  },
};
