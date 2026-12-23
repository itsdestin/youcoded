// Walks the backend chain; failures are collected and, on exhaustion, reported in
// one message ending in the "add a key" path (never a silent empty result).
import type { SearchChainEntry } from './search-chain';
import { checkInternet as realCheckInternet } from '../../network-check';
import { SearchBackendError, type SearchBackend, type SearchResult } from './backends/types';

const PER_BACKEND_TIMEOUT_MS = 10_000;

export class SearchUnavailableError extends Error {}

export interface SearchOutcome { results: SearchResult[]; source: string }

interface ChainLike { get(): Promise<SearchChainEntry[]> }
interface KeysLike { getKey(backend: 'tavily' | 'exa'): Promise<string | null> }

export class SearchService {
  constructor(
    private chain: ChainLike,
    private keys: KeysLike,
    private backends: Record<'exa' | 'ddg' | 'tavily', SearchBackend>,
    private checkInternet: () => Promise<boolean> = realCheckInternet,
  ) {}

  async search(query: string, signal: AbortSignal): Promise<SearchOutcome> {
    const failures: string[] = [];
    let anyKey = false;
    let keyReadFailed = false;
    for (const entry of await this.chain.get()) {
      // Check here too: a chain entry with no registered backend would TypeError and
      // leak internals to the user.
      const impl = this.backends[entry.backend];
      if (!impl) { failures.push(`${entry.backend}: no backend implementation registered`); continue; }
      let key: string | null;
      try {
        key = entry.backend === 'ddg' ? null : await this.keys.getKey(entry.backend);
      } catch (error) {
        if (signal.aborted) throw error;
        // An unreadable saved key is not absent: keep trying the other backends.
        keyReadFailed = true;
        failures.push(`${entry.backend}: ${error instanceof Error ? error.message : 'Could not read saved search credentials. Try again.'}`);
        continue;
      }
      if (key) anyKey = true;
      if (entry.requiresKey && !key) continue;
      try {
        const results = await impl.search(query, {
          key, signal: AbortSignal.any([signal, AbortSignal.timeout(PER_BACKEND_TIMEOUT_MS)]),
        });
        if (results.length > 0) return { results, source: entry.backend };
        failures.push(`${entry.backend}: returned no results`);
      } catch (err: any) {
        if (signal.aborted) throw err; // user interrupt — let the driver own it
        failures.push(`${entry.backend}: ${err instanceof SearchBackendError ? err.message : `Could not reach the service (${err?.message ?? err}).`}`);
      }
    }
    // Offline, neither the backends' errors nor key advice helps.
    // benign: an unanswerable check counts as online, keeping the backends' own errors.
    if (!(await this.checkInternet().catch(() => true))) throw new SearchUnavailableError("Couldn't search the web. You're offline.");
    // The model may relay these VERBATIM, so no "tell the user:" phrasing.
    const hint = anyKey || keyReadFailed
      ? 'All configured search backends failed — this may be temporary.'
      : 'Web search has no API key configured; adding a free Tavily or Exa key in Assistant settings → Cloud providers makes it faster and more reliable.';
    throw new SearchUnavailableError(`Web search is unavailable right now. ${failures.join(' | ')}. ${hint}`);
  }

  /** Never-throw key check for the Settings "Test" button (testConnection pattern). */
  async testBackend(backend: 'tavily' | 'exa', key: string): Promise<{ ok: boolean; message: string }> {
    // SECURITY: the arg comes from an untrusted channel (remote WS): validate before
    // indexing.
    const impl = this.backends[backend];
    if (!impl) return { ok: false, message: `Unknown search provider "${String(backend)}".` };
    try {
      const results = await impl.search('youcoded connectivity test', {
        key, signal: AbortSignal.timeout(PER_BACKEND_TIMEOUT_MS),
      });
      return { ok: true, message: `Working — ${results.length} results returned.` };
    } catch (err: any) {
      return { ok: false, message: err?.message ?? String(err) };
    }
  }
}
