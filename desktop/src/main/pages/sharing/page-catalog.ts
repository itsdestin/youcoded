// The marketplace's list of public pages (pages sharing task 22), read from the Worker the same way the skills and themes
// lists are: the Worker's catalog first, an hour of cache, `If-None-Match` so an unchanged list costs nothing, and the last
// saved copy when the network fails (offline shows what was last seen, never an error and never an empty list that was not true).
//
// WHY its own file and its own request (not the big /catalog): the Worker keeps page rows out of `GET /catalog` (an older app
// would draw them as plugin cards) and serves them at `GET /catalog/pages` on their own version. The cache file lives in the
// same folder as the skills catalog cache and has the same shape ({ fetchedAt, etag, data }).
//
// Hostile-input rules: the list is data from the network. Host allow-list, https only, no redirects, a timeout, a size cap
// while reading, then every row is checked field by field; a row that fails any check is dropped, and nothing in a row (name,
// owner, description) is trusted as anything but text.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { PageConnection, PageIcon } from '../../../shared/pages-types';
import { parseConnections } from '../page-connections';
import { makeRawFetcher } from './page-inspect';
import { ID_RE } from './package-format';

const CATALOG_HOST = 'api.youcoded.ai';
const PAGES_URL = `https://${CATALOG_HOST}/catalog/pages`;
const STATS_URL = `https://${CATALOG_HOST}/stats`;
const TTL_MS = 60 * 60 * 1000;
const STATS_TTL_MS = 10 * 60 * 1000;
/** WHY the byte cap is DERIVED from the row cap (review 3, finding 11): it was 4 MB beside a 2,000-row cap, and a few hundred rows carrying their full
 *  connection lines (the Worker allows up to 24 KB each) made the list too big to read, so it stopped loading and the saved copy was shown forever.
 *  An ordinary row is about 2 KB; this budgets 8 KB per row, so the row cap is what ends a list, not the size. */
export const ROW_BYTES_BUDGET = 8 * 1024;
export const MAX_ROWS = 2000;
export const MAX_LIST_BYTES = MAX_ROWS * ROW_BYTES_BUDGET;
/** How long a failed read is remembered, so a screen making several calls waits on the network once, not once per call. */
export const OFFLINE_MEMORY_MS = 60_000;
const MAX_STATS_BYTES = 6 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const ICONS: ReadonlySet<string> = new Set(['page', 'timer', 'notes', 'paint', 'chart', 'calendar', 'list', 'game', 'money']);
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** One public page as the app uses it. Every field was checked by `parseCatalogPages`. */
export interface CatalogPage {
  id: string; name: string; description: string;
  /** The GitHub login of whoever first merged it (the marketplace's own merge history, never the package). */
  owner: string;
  version: number; contentId: string; sourceCommit: string; minApp: string;
  icon: PageIcon; programs: boolean;
  /** The page's connection lines, parsed by the app's own parser (a line it cannot vouch for is dropped there too). */
  connections: PageConnection[];
  basedOnId?: string;
  fileHashes: Record<string, string>;
}

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v : null);

/** Turn the Worker's list into checked rows. Never throws; anything wrong with one row drops that row only. */
export function parseCatalogPages(raw: unknown): CatalogPage[] {
  if (!Array.isArray(raw)) return [];
  const out: CatalogPage[] = [];
  const seen = new Set<string>();
  for (const e of raw.slice(0, MAX_ROWS)) {
    try {
      if (!e || typeof e !== 'object') continue;
      const row = e as Record<string, unknown>;
      const cat = row.catalog as Record<string, unknown> | undefined;
      const page = cat?.page as Record<string, unknown> | undefined;
      if (!cat || cat.itemType !== 'page' || !page || typeof page !== 'object') continue;
      const id = str(row.id, 80);
      // WHY the id pattern again here: the id becomes part of a download address, so only the exact shape is let through.
      if (!id || !ID_RE.test(id) || seen.has(id)) continue;
      const name = str(row.displayName, 80);
      const description = str(row.description, 500);
      const owner = str(row.author, 39);
      const sourceCommit = str(cat.sourceCommit, 40);
      const contentId = str(page.contentId, 80);
      const minApp = str(page.minApp, 20);
      const hash = str((page.fileHashes as Record<string, unknown> | undefined)?.['package.page'], 64);
      const version = page.displayVersion;
      if (!name?.trim() || description === null || !owner || !LOGIN_RE.test(owner)) continue;
      if (!sourceCommit || !/^[0-9a-f]{40}$/.test(sourceCommit)) continue;
      if (!contentId || !/^sha256:[0-9a-f]{64}$/.test(contentId)) continue;
      if (!minApp || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(minApp)) continue;
      if (!hash || !/^[0-9a-f]{64}$/.test(hash)) continue;
      if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) continue;
      const icon = (typeof page.icon === 'string' && ICONS.has(page.icon) ? page.icon : 'page') as PageIcon;
      const basedOn = page.basedOn as { id?: unknown } | undefined;
      const basedOnId = typeof basedOn?.id === 'string' && ID_RE.test(basedOn.id) ? basedOn.id : undefined;
      seen.add(id);
      out.push({
        id, name, description, owner, version, contentId, sourceCommit, minApp, icon,
        programs: page.programs === true,
        connections: parseConnections(page.connections),
        ...(basedOnId ? { basedOnId } : {}),
        fileHashes: { 'package.page': hash },
      });
    } catch { /* benign: one odd row must not hide the others */ }
  }
  return out;
}

export interface PageCatalogDeps {
  fetchFn: typeof fetch;
  /** The same folder the skills catalog cache lives in. */
  cacheDir: string;
  now?: () => number;
}

interface CacheFile { fetchedAt: number; etag?: string; data: unknown }

export type CatalogRead =
  /** `offline`: the list on screen is the last saved copy because the marketplace could not be reached. */
  | { ok: true; pages: CatalogPage[]; offline: boolean }
  /** Nothing saved and nothing reachable: the marketplace's list is simply unknown. `missing`: it answered that it has no list of pages at all. */
  | { ok: false; missing?: true };

export class PageCatalog {
  private raw: ReturnType<typeof makeRawFetcher>;
  private now: () => number;
  private memory: { at: number; pages: CatalogPage[] } | null = null;
  private stats: { at: number; counts: Record<string, number> } | null = null;
  // WHY remembered (review 3, finding 11): offline, every read waited out the 10 s timeout again, and the listing page makes up to three calls.
  private listFailedAt: number | null = null;
  private statsFailedAt: number | null = null;
  constructor(private readonly deps: PageCatalogDeps) {
    this.raw = makeRawFetcher(deps.fetchFn, [CATALOG_HOST], MAX_LIST_BYTES);
    this.now = deps.now ?? Date.now;
  }
  private get file() { return path.join(this.deps.cacheDir, 'pages-catalog.json'); }

  // WHY async fs: the main process never blocks (performance rule 1); a click that opens a listing must not freeze every window.
  private async readCache(): Promise<CacheFile | null> {
    try {
      const c = JSON.parse(await fs.readFile(this.file, 'utf8')) as CacheFile;
      return c && typeof c.fetchedAt === 'number' && Array.isArray(c.data) ? c : null;
    } catch { return null; } // benign: no cache yet, or a damaged one, reads as "nothing saved"
  }
  private async writeCache(data: unknown, etag?: string) {
    try {
      await fs.mkdir(this.deps.cacheDir, { recursive: true });
      await fs.writeFile(this.file, JSON.stringify({ fetchedAt: this.now(), ...(etag ? { etag } : {}), data } satisfies CacheFile));
    } catch { /* benign: the list still works this time, it will just be fetched again next time */ }
  }

  async read(): Promise<CatalogRead> {
    if (this.memory && this.now() - this.memory.at < TTL_MS) return { ok: true, pages: this.memory.pages, offline: false };
    const cached = await this.readCache();
    if (cached && this.now() - cached.fetchedAt < TTL_MS) return this.remember(cached.data, false);
    let missing = false;
    const recentlyFailed = this.listFailedAt !== null && this.now() - this.listFailedAt < OFFLINE_MEMORY_MS;
    if (!recentlyFailed) try {
      const r = await this.raw(PAGES_URL, { maxBytes: MAX_LIST_BYTES, timeoutMs: TIMEOUT_MS, headers: cached?.etag ? { 'If-None-Match': cached.etag } : undefined });
      if (r.status === 304 && cached) { this.listFailedAt = null; await this.writeCache(cached.data, cached.etag); return this.remember(cached.data, false); }
      missing = r.status === 404;
      if (r.status === 200) {
        const body = JSON.parse(r.text) as { entries?: unknown };
        if (Array.isArray(body?.entries)) { this.listFailedAt = null; await this.writeCache(body.entries, r.etag); return this.remember(body.entries, false); }
      }
    } catch { /* benign: offline, slow, too large or not JSON all fall back to the saved copy below */ }
    if (!recentlyFailed) this.listFailedAt = this.now();
    // WHY the stale copy of any age: the same offline behaviour as the skills list. It is the last thing the marketplace said.
    if (cached) return this.remember(cached.data, true, false);
    return missing || (recentlyFailed && this.listMissing) ? this.noList() : { ok: false };
  }

  private listMissing = false;
  private noList(): CatalogRead { this.listMissing = true; return { ok: false, missing: true }; }

  private remember(data: unknown, offline: boolean, keep = true): CatalogRead {
    const pages = parseCatalogPages(data);
    if (keep) this.memory = { at: this.now(), pages };
    return { ok: true, pages, offline };
  }

  async lookup(id: string): Promise<CatalogPage | null> {
    if (!ID_RE.test(id)) return null;
    const r = await this.read();
    return r.ok ? (r.pages.find((p) => p.id === id) ?? null) : null;
  }

  /** How many people added a page, from the Worker's public counts; null when they cannot be read (the app never invents a number). */
  async installs(id: string): Promise<number | null> {
    if (!ID_RE.test(id)) return null;
    try {
      if (this.statsFailedAt !== null && this.now() - this.statsFailedAt < OFFLINE_MEMORY_MS && (!this.stats || this.now() - this.stats.at > STATS_TTL_MS)) return null;
      if (!this.stats || this.now() - this.stats.at > STATS_TTL_MS) {
        const r = await makeRawFetcher(this.deps.fetchFn, [CATALOG_HOST], MAX_STATS_BYTES)(STATS_URL, { maxBytes: MAX_STATS_BYTES, timeoutMs: TIMEOUT_MS });
        if (r.status !== 200) { this.statsFailedAt = this.now(); return null; }
        const plugins = (JSON.parse(r.text) as { plugins?: Record<string, { installs?: unknown }> }).plugins ?? {};
        const counts: Record<string, number> = {};
        for (const [k, v] of Object.entries(plugins)) if (ID_RE.test(k) && typeof v?.installs === 'number' && Number.isFinite(v.installs) && v.installs >= 0) counts[k] = Math.floor(v.installs);
        this.stats = { at: this.now(), counts };
        this.statsFailedAt = null;
      }
      // WHY 0 when the page is not in the counts: the Worker lists only ids somebody installed, so absence means nobody has.
      return this.stats.counts[id] ?? 0;
    } catch { this.statsFailedAt = this.now(); return null; } // benign: the count is a nicety; unknown shows the drawn first line alone
  }
}
