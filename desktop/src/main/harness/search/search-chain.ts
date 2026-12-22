// WebSearch backend chain: shipped as data and refreshed from a raw GitHub URL, so
// it can be patched without a release (free search endpoints keep vanishing).
import * as fs from 'fs';
import * as path from 'path';

export type SearchBackendId = 'exa' | 'ddg' | 'tavily';
export interface SearchChainEntry { backend: SearchBackendId; requiresKey: boolean }
const SEARCH_CHAIN_SCHEMA_VERSION = 1;
// A user's Tavily key is used first; keyless users skip to Exa, then DDG.
export const SHIPPED_SEARCH_CHAIN: SearchChainEntry[] = [
  { backend: 'tavily', requiresKey: true },
  { backend: 'exa', requiresKey: false },
  { backend: 'ddg', requiresKey: false },
];

const REMOTE_URL = 'https://raw.githubusercontent.com/itsdestin/youcoded/master/search-chain.json';
const CACHE_FILE = 'search-chain-cache.json';
const TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

const VALID_BACKENDS: SearchBackendId[] = ['exa', 'ddg', 'tavily'];
function parseChain(payload: unknown): SearchChainEntry[] | null {
  const p = payload as { schemaVersion?: unknown; chain?: unknown };
  if (p?.schemaVersion !== SEARCH_CHAIN_SCHEMA_VERSION || !Array.isArray(p.chain)) return null;
  // Defensive parse: a malformed row is dropped, never guessed at.
  const rows = p.chain
    .filter((r: any) => r && VALID_BACKENDS.includes(r.backend))
    .map((r: any) => ({ backend: r.backend as SearchBackendId, requiresKey: r.requiresKey === true }));
  return rows.length > 0 ? rows : null;
}

// One shared instance per process: get() runs on EVERY WebSearch, so it memoizes and
// dedups in-flight resolves. Never throws: memo → cache → remote → stale cache →
// shipped.
export class SearchChain {
  private cachePath: string;
  private memo: { chain: SearchChainEntry[]; fetchedAt: number } | null = null;
  private inflight: Promise<SearchChainEntry[]> | null = null;
  constructor(cacheDir: string, private fetchImpl: typeof fetch = fetch) {
    this.cachePath = path.join(cacheDir, CACHE_FILE);
  }

  private readCache(): { fetchedAt: number; chain: SearchChainEntry[] } | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
      // Parse the STORED schemaVersion; injecting the current one would keep serving a
      // stale cache after a schema bump.
      const chain = parseChain(parsed);
      if (typeof parsed.fetchedAt !== 'number' || !chain) return null;
      return { fetchedAt: parsed.fetchedAt, chain };
    } catch { return null; }
  }

  /** Never throws: memo → cache → remote → cache-fallback → shipped. */
  async get(): Promise<SearchChainEntry[]> {
    // In-memory memo: serve a fresh resolve with zero disk/network I/O.
    if (this.memo && Date.now() - this.memo.fetchedAt < TTL_MS) return this.memo.chain;
    // In-flight dedup: concurrent callers await the SAME resolve, not N races.
    if (this.inflight) return this.inflight;
    this.inflight = this.resolve().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private async resolve(): Promise<SearchChainEntry[]> {
    const cached = this.readCache();
    if (cached && Date.now() - cached.fetchedAt < TTL_MS) {
      this.memo = cached; // memoize the fresh cache hit
      return cached.chain;
    }
    try {
      const res = await this.fetchImpl(REMOTE_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.ok) {
        const chain = parseChain(await res.json());
        if (chain) {
          const fetchedAt = Date.now();
          try {
            fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
            fs.writeFileSync(this.cachePath, JSON.stringify({ schemaVersion: SEARCH_CHAIN_SCHEMA_VERSION, fetchedAt, chain }));
          } catch { /* cache write is best-effort */ }
          this.memo = { chain, fetchedAt }; // memoize the successful fetch
          return chain;
        }
      }
    } catch { /* offline / timeout — fall through */ }
    // The fallback is not memoized, so the next call retries the remote.
    return cached?.chain ?? SHIPPED_SEARCH_CHAIN;
  }
}
