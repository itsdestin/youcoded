// Contract for the WebSearch backends; search-chain.ts walks them in order.

export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
}

/** A backend failure the chain absorbs and reports. Messages must be specific and
*  true. `permanent` = do not retry this backend this pass. */
export class SearchBackendError extends Error {
  constructor(message: string, public readonly permanent = false) {
    super(message);
    this.name = 'SearchBackendError';
  }
}

export interface SearchBackend {
  id: 'exa' | 'ddg' | 'tavily';
  search(
    query: string,
    opts: { key: string | null; signal: AbortSignal; fetchImpl?: typeof fetch },
  ): Promise<SearchResult[]>;
}
