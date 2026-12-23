// Is there a newer version of a page you added? (pages sharing task 11, design 3.8 "Check".)
//
// Asks, once a day, only the pages whose record says where they came from AND whose source can answer:
//  - a marketplace page: the catalog row's current content id (already fetched hourly, so no extra request);
//  - a private-link page: the gist, with its ETag so "not modified" costs nothing, and the version is worked out
//    from the bytes themselves (a declared id is never trusted).
// A copy that came from a file is never checked (nothing to ask). A page that came with a plugin is not polled:
// the plugin's own update triggers `rescanPlugin` once. A copy's source being gone is `gone`: no banner, the
// page keeps working.
//
// WHY everything is injected (clock, sleep, sources): the tests run with a fake clock and fake sources, and
// this file never touches the network or GitHub itself.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { contentId } from '../../content-id';
import { canonicalPageJson, parsePackage } from './package-format';
import { readRecord, writeRecord, type ShareRecord } from './share-record';

type UpdateState = 'none' | 'available' | 'gone';
export interface UpdateEntry { pageId: string; contentId: string | null; state: UpdateState; changed: boolean }
export interface UpdateSubject { pageId: string; pageDir: string; record: ShareRecord }

/** What one conditional read of a gist can say. `rate` means GitHub answered "too many requests". */
export type GistCheck =
  | { status: 'ok'; etag?: string; bytes: Uint8Array }
  | { status: 'unchanged' }
  | { status: 'gone' }
  | { status: 'rate' };

export interface UpdateDeps {
  /** Every page that has a record. */
  subjects: () => Promise<UpdateSubject[]>;
  /** The listing's current content id, or null when it is no longer listed. Absent while the marketplace has no pages
   *  catalog to ask: catalog pages are then simply not checked (never reported as gone). */
  catalogContentId?: (listingId: string) => Promise<string | null>;
  checkGist: (gistId: string, etag?: string) => Promise<GistCheck>;
  /** The marketplace listing with this page id (owner included), for a private link whose gist is gone. Absent: no following. */
  lookupListing?: (id: string) => Promise<{ id: string; owner: string; contentId: string } | null>;
  /** The content id of the page folder inside the installed plugin, or null when it is gone. */
  pluginContentId: (pluginId: string, part: string) => Promise<string | null>;
  /** Has the person changed their copy since it was added? Only asked when something newer exists. */
  changed: (s: UpdateSubject) => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  appVersion: string;
  /** Pause between two gist checks (GitHub's anonymous limit is per network, not per person). */
  staggerMs: number;
  /** Told when the list of available updates changes (the banner and the side-list dot read it). */
  onChanged?: (list: Array<{ pageId: string; contentId: string; changed: boolean }>) => void;
}

const DAY = 24 * 3600_000;

export class UpdateChecker {
  private cache = new Map<string, UpdateEntry>();
  private etags = new Map<string, string>();
  private rateUntil = 0;
  private lastRun: number | null = null;
  private lastSent = '[]';
  private laterSet = new Set<string>(); // WHY memory only: "Later" must come back at the next app open.

  constructor(private readonly deps: UpdateDeps) {}

  results(): UpdateEntry[] { return [...this.cache.values()]; }
  later(pageId: string): void { this.laterSet.add(pageId); }
  bannerHidden(pageId: string): boolean { return this.laterSet.has(pageId); }

  /** Runs when a day has passed since the last run. */
  async runIfDue(): Promise<UpdateEntry[] | null> {
    if (this.lastRun !== null && this.deps.now() - this.lastRun < DAY) return null;
    return this.run();
  }

  private entry(s: UpdateSubject, found: string | null): UpdateEntry {
    const r = s.record;
    // WHY compared by content id and never by version number: versions are only labels (design 2.3).
    const available = found !== null && found !== r.contentId && found !== r.dismissed;
    return { pageId: s.pageId, contentId: found, state: available ? 'available' : 'none', changed: false };
  }

  private async withChanged(s: UpdateSubject, e: UpdateEntry): Promise<UpdateEntry> {
    if (e.state !== 'available') return e;
    return { ...e, changed: await this.deps.changed(s) };
  }

  async run(): Promise<UpdateEntry[]> {
    const now = this.deps.now();
    this.lastRun = now;
    // Still inside a rate-limit pause: ask nobody, show what is already known.
    if (now < this.rateUntil) return this.results();
    const subjects = await this.deps.subjects();
    // WHY (code review, finding 5): a page the person deleted must not stay in the list (and the banner) forever.
    const present = new Set(subjects.map((s) => s.pageId));
    for (const id of [...this.cache.keys()]) if (!present.has(id)) this.cache.delete(id);
    const out: UpdateEntry[] = [];
    let gists = 0;
    for (const s of subjects) {
      const src = s.record.source;
      if (!src || src.kind === 'file' || src.kind === 'plugin') continue;
      let e: UpdateEntry;
      if (src.kind === 'catalog') {
        if (!this.deps.catalogContentId) continue;
        let id: string | null;
        try { id = await this.deps.catalogContentId(src.id); } catch { continue; } // benign: a list that cannot be read is "no news"; the next run asks again
        e = id === null ? { pageId: s.pageId, contentId: null, state: 'gone', changed: false } : this.entry(s, id);
      } else {
        if (gists++ > 0) await this.deps.sleep(this.deps.staggerMs);
        let r: GistCheck;
        try { r = await this.deps.checkGist(src.id, this.etags.get(src.id)); } catch { continue; } // benign: a failed look (offline, or the sharer updating mid-read) is just "no news"; tomorrow's run asks again
        if (r.status === 'rate') {
          // WHY stop everything: the limit is for the whole network; asking more only prolongs it.
          this.rateUntil = this.deps.now() + DAY;
          break;
        }
        // WHY the old answer is re-judged, not pushed as it was (code review, finding 5): "not modified" says the gist is the same,
        // not that the page is. After the person took the update (or said keep mine) the old entry must go quiet.
        if (r.status === 'unchanged') { const prev = this.cache.get(s.pageId); if (prev) { out.push(await this.withChanged(s, this.entry(s, prev.contentId))); continue; } }
        if (r.status === 'gone') {
          // WHY (code review, finding 8, design 3.2 step 4): when the sharer publishes publicly the gist is deleted, and copies from the
          // old link keep updating from the listing. Only when the listing's owner IS the gist's owner AND it carries this page's id:
          // the id alone can be claimed first by anyone, so without the owner check a stranger could take over the updates.
          const row = await this.deps.lookupListing?.(s.record.packageId).catch(() => null); // benign: no answer means the copy stays on its gist and tomorrow asks again
          if (row && row.id === s.record.packageId && row.owner.toLowerCase() === src.owner.toLowerCase()) {
            await writeRecord(s.pageDir, { ...s.record, source: { kind: 'catalog', id: row.id } }).catch(() => {}); // benign: if it cannot be saved the page is seen as available now and followed again next run
            e = this.entry({ ...s, record: { ...s.record, source: { kind: 'catalog', id: row.id } } }, row.contentId);
          } else e = { pageId: s.pageId, contentId: null, state: 'gone', changed: false };
        }
        else if (r.status === 'ok') {
          if (r.etag) this.etags.set(src.id, r.etag);
          let found: string | null = null;
          try { found = parsePackage(r.bytes, { appVersion: this.deps.appVersion }).contentId; } catch { found = null; } // benign: bytes that are not a page, or need a newer app, are simply not an update
          e = this.entry(s, found);
        } else continue;
      }
      out.push(await this.withChanged(s, e));
    }
    for (const e of out) this.cache.set(e.pageId, e);
    this.emitIfChanged();
    // A run cut short by a rate answer reports everything known, not only the part it finished.
    return this.deps.now() < this.rateUntil ? this.results() : out;
  }

  /** After the person's own choice: judge one page again from what is already known (no network), so the banner follows the
   *  press. `applied`: the newer version is now in the page. */
  async settle(pageId: string, applied: boolean): Promise<void> {
    const prev = this.cache.get(pageId);
    if (!prev) return;
    const s = (await this.deps.subjects()).find((x) => x.pageId === pageId);
    if (!s) return;
    this.cache.set(pageId, await this.withChanged(s, this.entry(s, applied ? s.record.contentId : prev.contentId)));
    this.emitIfChanged();
  }

  /** A plugin was updated: look again at the pages that came with it (they are never polled). */
  async rescanPlugin(pluginId: string): Promise<UpdateEntry[]> {
    const out: UpdateEntry[] = [];
    for (const s of await this.deps.subjects()) {
      const src = s.record.source;
      if (!src || src.kind !== 'plugin' || src.pluginId !== pluginId) continue;
      const id = await this.deps.pluginContentId(src.pluginId, src.part);
      const e = id === null ? { pageId: s.pageId, contentId: null, state: 'gone' as const, changed: false } : this.entry(s, id);
      out.push(await this.withChanged(s, e));
    }
    for (const e of out) this.cache.set(e.pageId, e);
    this.emitIfChanged();
    return out;
  }

  private emitIfChanged(): void {
    const list = this.results().filter((e) => e.state === 'available').map((e) => ({ pageId: e.pageId, contentId: e.contentId as string, changed: e.changed }));
    const json = JSON.stringify(list);
    if (json === this.lastSent) return;
    this.lastSent = json;
    this.deps.onChanged?.(list);
  }
}

/** "Keep mine": silence exactly this version. Nothing else in the record changes. */
export async function dismissVersion(pageDir: string, newContentId: string): Promise<void> {
  const rec = await readRecord(pageDir);
  if (!rec) return;
  await writeRecord(pageDir, { ...rec, dismissed: newContentId });
}

/**
 * Has the person changed their copy? The package files of the folder as they are now, against what was added.
 * `page.md` edits do not count (the assistant keeps notes current as a habit; counting them would make the
 * one-button Update almost never appear), so the notes are taken from the received package when this computer
 * still has it; without it they are taken from the folder, which can only make a change show up, never hide one.
 * `data.json` never counts. A moved `updatedAt` does not count (the canonical page.json drops it).
 */
export async function isCopyChanged(opts: { pageDir: string; record: ShareRecord; basePackage?: Uint8Array }): Promise<boolean> {
  const read = async (rel: string): Promise<Buffer | null> => { try { return await fs.readFile(path.join(opts.pageDir, rel)); } catch { return null; } }; // benign: a missing file is a difference, handled below
  const html = await read('page.html'); const json = await read('page.json');
  if (!html || !json) return true;
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(json.toString('utf8')); } catch { return true; } // benign: a page.json that does not parse is certainly not the received one
  const files: Array<{ path: string; bytes: Uint8Array }> = [
    { path: 'page.html', bytes: html }, { path: 'page.json', bytes: Buffer.from(canonicalPageJson(manifest), 'utf8') },
  ];
  const declared = Array.isArray(manifest.programFiles) ? manifest.programFiles : [];
  for (const p of declared) {
    if (typeof p !== 'string') return true;
    const b = await read(p);
    if (!b) return true;
    files.push({ path: p, bytes: b });
  }
  let notes: Uint8Array | null = await read('page.md');
  if (opts.basePackage) {
    try { notes = parsePackage(opts.basePackage).files.find((f) => f.path === 'page.md')?.bytes ?? null; } catch { /* benign: an unreadable base falls back to the folder's notes */ }
  }
  if (notes) files.push({ path: 'page.md', bytes: notes });
  let id: string;
  try { id = contentId(files); } catch { return true; } // benign: a path the package format refuses cannot match the received page
  return id !== opts.record.contentId && id !== opts.record.pending?.contentId;
}
