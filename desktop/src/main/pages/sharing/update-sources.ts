// The real "ask GitHub" half of the update check (pages sharing task 16; the logic lives in page-updates.ts).
//
// A gist is asked with its ETag: GitHub answers 304 "not modified" without counting it against the anonymous limit
// the same way, and the whole run is paced by the checker. A 200 means something changed, and only then are the
// bytes read (the one-revision read of carrier-gist.ts) so the version is worked out from the bytes themselves.
// WHY plain fetch and not client.api: client.api has no way to send If-None-Match or return a header, and a check
// for a page someone else shared is anonymous anyway (the recipient needs no account).
import { readGistPackage, GistError, type GistDeps } from './carrier-gist';
import type { GistCheck } from './page-updates';
import { makeRawFetcher } from './page-inspect';

export function makeGistChecker(deps: { fetchFn: typeof fetch; gist: GistDeps }) {
  return async (gistId: string, etag?: string): Promise<GistCheck> => {
    if (!/^[0-9a-f]{20,40}$/.test(gistId)) return { status: 'gone' };
    const res = await deps.fetchFn(`https://api.github.com/gists/${gistId}`, {
      // WHY redirect 'error': nothing here should ever be sent anywhere but api.github.com.
      redirect: 'error',
      headers: { 'User-Agent': 'YouCoded', Accept: 'application/vnd.github+json', ...(etag ? { 'If-None-Match': etag } : {}) },
    });
    if (res.status === 304) return { status: 'unchanged' };
    if (res.status === 404 || res.status === 410) return { status: 'gone' };
    // 403 and 429 are how GitHub says "too many requests" (the limit is per network, not per person).
    if (res.status === 403 || res.status === 429) return { status: 'rate' };
    if (res.status !== 200) throw new Error(`unexpected status ${res.status}`);
    const newTag = res.headers.get('etag') ?? undefined;
    try {
      const got = await readGistPackage(deps.gist, gistId);
      return { status: 'ok', ...(newTag ? { etag: newTag } : {}), bytes: got.bytes };
    } catch (e) {
      if (e instanceof GistError && e.code === 'LINK_GONE') return { status: 'gone' };
      if (e instanceof GistError && e.code === 'RATE_LIMITED') return { status: 'rate' };
      throw e;
    }
  };
}

/** Largest gist listing read from a stranger: five 1 MB inline chunks, the manifest and metadata fit well inside it. */
export const GIST_LISTING_MAX_BYTES = 8 * 1024 * 1024;

/** The capped, anonymous read of one gist's listing (see GistDeps.readListing). Redirects are refused and only api.github.com is asked. */
export function makeListingReader(fetchFn: typeof fetch) {
  const raw = makeRawFetcher(fetchFn, ['api.github.com'], GIST_LISTING_MAX_BYTES);
  return async (gistId: string): Promise<{ status: number; json: unknown }> => {
    const r = await raw(`https://api.github.com/gists/${gistId}`);
    let json: unknown = null; try { json = JSON.parse(r.text); } catch { json = null; } // benign: a non-JSON body is treated like an empty answer by the caller
    return { status: r.status, json };
  };
}
