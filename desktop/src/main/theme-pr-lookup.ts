// Does a theme submission have an open or just-merged PR in wecoded-themes? Uses the GitHub search
// API, which works without a token (lower rate limit). Any failure reads as "no PR found".

import { getGithubClient } from './github-client';
import type { FetchLike } from './github-auth';

const REPO = 'itsdestin/wecoded-themes';
const DEFAULT_TTL_MS = 60_000;
const MERGED_WINDOW_MIN = 5;
// Without a timeout a hung API leaves the UI on "Checking publish status…" forever.
const LOOKUP_TIMEOUT_MS = 5000;

export interface PRRef {
  number: number;
  url: string;
}

interface CacheEntry {
  value: PRRef | null;
  expires: number;
}

export interface ThemePRLookupOpts {
  fetchFn?: FetchLike;
  /** null = anonymous search. */
  getToken?: () => Promise<string | null>;
  ttlMs?: number;
  now?: () => number;
}

const defaultFetch: FetchLike = (url, init) =>
  fetch(url, { ...(init as RequestInit), signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });

const defaultGetToken = async (): Promise<string | null> => {
  try { return (await getGithubClient()?.getToken())?.token ?? null; }
  catch { return null; }
};

const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export class ThemePRLookup {
  private openCache = new Map<string, CacheEntry>();
  private mergedCache = new Map<string, CacheEntry>();
  private fetchFn: FetchLike;
  private getToken: () => Promise<string | null>;
  private ttlMs: number;
  private now: () => number;

  constructor(opts: ThemePRLookupOpts = {}) {
    this.fetchFn = opts.fetchFn ?? defaultFetch;
    this.getToken = opts.getToken ?? defaultGetToken;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Call after submitting or merging. */
  invalidate(slug: string, author: string): void {
    const key = `${author}/${slug}`;
    this.openCache.delete(key);
    this.mergedCache.delete(key);
  }

  async findOpenPR(slug: string, author: string): Promise<PRRef | null> {
    return this.cached(this.openCache, `${author}/${slug}`, async () =>
      this.searchFirst(`repo:${REPO} is:pr state:open author:${author} ${slug}`, slug));
  }

  /** Covers the gap between a merge and the registry rebuild, so the theme never flashes back to "draft". */
  async findRecentlyMergedPR(slug: string, author: string): Promise<PRRef | null> {
    return this.cached(this.mergedCache, `${author}/${slug}`, async () => {
      const cutoff = new Date(this.now() - MERGED_WINDOW_MIN * 60_000).toISOString();
      return this.searchFirst(`repo:${REPO} is:pr is:merged author:${author} merged:>=${cutoff} ${slug}`, slug);
    });
  }

  private async cached(
    cache: Map<string, CacheEntry>,
    key: string,
    fetcher: () => Promise<PRRef | null>,
  ): Promise<PRRef | null> {
    const hit = cache.get(key);
    if (hit && hit.expires > this.now()) return hit.value;
    const value = await fetcher();
    cache.set(key, { value, expires: this.now() + this.ttlMs });
    return value;
  }

  private async searchFirst(query: string, slug: string): Promise<PRRef | null> {
    try {
      const token = await this.getToken();
      const headers = {
        ...(token ? { Authorization: `token ${token}` } : {}),
        Accept: 'application/vnd.github+json',
        'User-Agent': 'YouCoded',
      };
      const res = await this.fetchFn(
        `https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=20`,
        { method: 'GET', headers },
      );
      const json: any = await res.json().catch(() => null);
      const items: any[] = Array.isArray(json?.items) ? json.items : [];
      // GitHub's text search splits on hyphens ("ocean" also finds "ocean-night"), so only a PR on
      // exactly this slug's branch counts.
      const branchOk = new RegExp(`^(theme/${escapeRe(slug)}|update-theme/${escapeRe(slug)}-\\d+)$`);
      for (const item of items) {
        if (typeof item?.number !== 'number') continue;
        const pullUrl = item.pull_request?.url;
        if (typeof pullUrl !== 'string') continue;
        const pr: any = await (await this.fetchFn(pullUrl, { method: 'GET', headers })).json();
        if (typeof pr?.head?.ref === 'string' && branchOk.test(pr.head.ref)) {
          return { number: item.number, url: String(item.html_url ?? '') };
        }
      }
      return null;
    } catch {
      return null;
    }
  }
}
