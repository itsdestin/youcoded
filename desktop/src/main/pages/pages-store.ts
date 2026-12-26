// The store behind `window.claude.pages`. A page is a folder (page.html, page.json, optional data.json)
// in the Personal space's or a project's Pages/; plain files, so sync needs nothing page-specific. Ids
// are `personal:<slug>` / `project:<name>:<slug>`, so they match across devices.
//
// Sync conflict copies are OUR version, written after theirs was checked out, so mtime cannot order
// them: JSON files fold by their inner stamp; for page.html the checked-out file wins. All folding and
// writing is under mutateFileUnderLock.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { mapLimit } from '../map-limit';
import { atomicWrite } from '../atomic-write';
import { reportFailure } from '../report-failure';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { programProblem } from './page-interpreter';
import { isRecord, keepDamagedCopy, parseStoreText, StoreShapeError } from '../store-file';
import { fingerprint, parseConnections, unreadConnectionLines, withApprovedAddress } from './page-connections';
import { approvalKey, savedKeyId, type ConnectionsSnapshot, type PageConnectionsStore, hashHtml } from './connections-store';
import { programApprovalHash } from './page-program';
import { readRecord, writeRecord, pageTrust, pageFollowsSomeoneElse, type PageTrust } from './sharing/share-record';
import { parsePageCustomIcon } from '../../shared/page-custom-icon';
import type {
  PageConnection, PageConnectionStatus, PageDocument, PageHome, PageIcon,
  PageEdit, PageLoadFailure, PageRefreshState, PageSaveResult, PageSummary,
} from '../../shared/pages-types';
import { MAX_PAGE_DATA_BYTES, PAGE_DATA_TOO_BIG, MAX_PINNED_PAGES, OFFICE_PAGE_ID, OFFICE_PAGE_SUMMARY, AUTOMATIONS_PAGE_SUMMARY, INBOX_PAGE_ID, INBOX_PAGE_SUMMARY } from '../../shared/pages-types';

/** A folder as the card shows it: `~/Pictures/Family` under home, else as stored. */
export function homeRelative(folder: string): string {
  // WHY canonicalize: on Windows the saved folder has a lower-case drive letter and the home folder an upper-case one.
  const home = canonicalize(os.homedir(), null);
  const f = canonicalize(folder, null);
  return f === home ? '~' : f.startsWith(`${home}/`) ? `~/${f.slice(home.length + 1)}` : f;
}

export const PAGES_DIR = 'Pages';
const SAVE_ATTEMPTS = 3;
/** Pages read side by side while listing: past libuv's few threads more in flight only queues them ahead of other work. */
const LIST_CONCURRENCY = 8;
const isDataEnvelope = (v: unknown): v is Record<string, unknown> => isRecord(v) && 'data' in v;
const anyShape = () => true;
const PAGE_DATA_UNREADABLE = 'This page’s saved entries couldn’t be read, so it was not opened. The file has not been changed.';
const PAGE_JSON_UNREADABLE = 'This page couldn’t be read: its page.json file is damaged.';
/** data.json does not parse. Never served as "no data": a page given nothing saves over what is there. */
class DamagedPageData extends Error {}
/** A folder's real path, so one folder reached two ways is not listed twice. */
async function realFolder(dir: string): Promise<string> {
  // benign: a folder that is not there yet compares by its written path
  return canonicalize(await fs.realpath(dir).catch(() => dir), null);
}
/** A file is from a device whose clock may run fast: a stamp this far ahead is not believed. */
const CLOCK_SLACK_MS = 60_000;

/** Is what is on disk later than `time`? Data written without a `savedAt` is dated by the file. */
async function newerThan(file: string, savedAt: unknown, time: number): Promise<boolean> {
  let stamp = typeof savedAt === 'string' ? Date.parse(savedAt) : NaN;
  if (Number.isNaN(stamp)) stamp = (await fs.stat(file)).mtimeMs;
  return stamp > time && stamp <= Date.now() + CLOCK_SLACK_MS;
}
const PINS_DIR = '.pins';
const ICONS: ReadonlySet<string> = new Set(['page', 'timer', 'notes', 'paint', 'chart', 'calendar', 'list', 'game', 'money']);
// The sync transport's conflict-copy name, for .json and .html.
const CONFLICT_RE = /^(.+?) \(from [^,()]+, [^()]+\)\.(json|html)$/;

export interface PagesStoreDeps {
  /** `~/YouCoded/Personal` (ManagedRoots.personalRoot); null when sync spaces are off. */
  personalRoot: () => string | null;
  /** The projects the app knows: name is what sync keys a project by (its folder name). */
  listProjects: () => Promise<Array<{ name: string; path: string }>>;
  /** getMachineIdentity()?.id — null when the built app never ran here. */
  deviceId: () => string | null;
  /** Where pins go when there is no Personal space or no device id (never synced). */
  localFallbackDir: () => string;
  /** project-watcher.noteOwnWrite, so our own data/pin writes are not echoed as external changes. */
  noteOwnWrite?: (absPath: string) => void;
  /** Approvals and saved keys. Absent on a host without them, where every connection reads as
   *  unapproved (the safe answer). */
  connections?: PageConnectionsStore;
  /** Per-page freshness, kept in memory by the service and never on disk
   *  (design §3: approvals must not share a 60-a-minute write path). */
  refreshState?: (pageId: string) => PageRefreshState | undefined;
  /** Was this saved key turned away since the app started? */
  keyRefused?: (savedKeyId: string) => boolean;
  /** Whether the built-in Office page is listed (add-on installed). PageHost closes a page the list does
   *  not carry. Remote clients get the row and hide it. */
  officeListed?: () => Promise<boolean>;
  /** Whether the built-in Automations page is listed: true wherever the app runs automations. This list is the
   *  only way into that screen. */
  automationsListed?: boolean;
  /** Whether the built-in Inbox is listed: true wherever the app keeps one. */
  inboxListed?: boolean;
  /** A dev copy shares the installed app's pins file: there the Inbox's pin is held in memory and never written,
   *  or a dev run would take one of the installed app's four places. */
  inboxPinUnsaved?: boolean;
  /** Finish or roll back a page update that was cut short (page-swap.ts). Asked once per page folder per run of the
   *  app, before the page is read, so a half-swapped page is never listed or opened. */
  recoverSwap?: (pageId: string, dir: string) => Promise<unknown>;
}

interface Located { id: string; dir: string; slug: string; home: PageHome }
/** What every page's summary needs, read once per listing. */
interface SummaryContext { pinned: Set<string>; saved: ConnectionsSnapshot }
/** `not-a-page`: no readable manifest. `no-document`: a manifest without a page.html (yet). */
type Summarised = { kind: 'page'; summary: PageSummary } | { kind: 'not-a-page'; partial: boolean } | { kind: 'no-document' };

export function slugFromId(id: string): string {
  const i = id.lastIndexOf(':');
  return i < 0 ? id : id.slice(i + 1);
}

function safeSlug(name: string): boolean {
  // Letters, digits and hyphens only; no dots, so a slug can never be a path
  // component that escapes its home.
  return /^[a-z0-9][a-z0-9-]{0,63}$/i.test(name);
}

async function pathExists(p: string): Promise<boolean> {
  try { await fs.stat(p); return true; } catch { return false; } // benign: absent or unreadable both mean "not there" here
}

export class PagesStore {
  private byId = new Map<string, Located>();
  /** Each page folder's check for an interrupted update, run once per run of the app. The promise is kept so a
   *  second reader arriving mid-repair waits for it rather than reading a half-swapped page. */
  private recovered = new Map<string, Promise<unknown>>();
  /** Pages under repair, by id. WHY: the repair asks for the page's own folder (to put a restore point back);
   *  listing to find it would wait for this very repair, and the library would never load. */
  private readonly repairing = new Map<string, Located>();
  constructor(private readonly deps: PagesStoreDeps) {}

  /** The last list() may have missed a real page (half-written, unreadable). Do not delete records for
   *  "gone" pages on such a listing. */
  lastListPossiblyIncomplete = false;

  // ── Listing ──────────────────────────────────────────────────────────────

  async list(): Promise<PageSummary[]> {
    const homes: Array<{ root: string; home: PageHome; prefix: string }> = [];
    const personal = this.deps.personalRoot();
    if (personal) homes.push({ root: path.join(personal, PAGES_DIR), home: { kind: 'personal' }, prefix: 'personal' });
    // WHY: the Personal folder becomes a "project" too once a chat has run in it (a page's chat does), and every
    // personal page was then listed a second time. Leaving it out here also repairs installs where it is indexed.
    const seenHomes = new Set<string>(personal ? [await realFolder(personal)] : []);
    for (const p of await this.deps.listProjects()) {
      const real = await realFolder(p.path);
      if (seenHomes.has(real)) continue;
      seenHomes.add(real);
      homes.push({ root: path.join(p.path, PAGES_DIR), home: { kind: 'project', path: p.path, name: p.name }, prefix: `project:${p.name}` });
    }
    if (this.deps.inboxListed && !this.deps.inboxPinUnsaved) await this.offerInboxPin();
    const ctx = await this.summaryContext();
    const builtins: PageSummary[] = (await this.deps.officeListed?.().catch(() => false))
      ? [{ ...OFFICE_PAGE_SUMMARY, pinned: ctx.pinned.has(OFFICE_PAGE_ID) }]
      : [];
    if (this.deps.automationsListed) builtins.push({ ...AUTOMATIONS_PAGE_SUMMARY, pinned: ctx.pinned.has(AUTOMATIONS_PAGE_SUMMARY.id) });
    if (this.deps.inboxListed) builtins.push({ ...INBOX_PAGE_SUMMARY, pinned: ctx.pinned.has(INBOX_PAGE_ID) });
    const out: PageSummary[] = [...builtins];
    const next = new Map<string, Located>();
    let incomplete = false;
    for (const h of homes) {
      let entries: import('node:fs').Dirent[] = [];
      try { entries = await fs.readdir(h.root, { withFileTypes: true }); } catch (e) {
        // A missing Pages/ is normal; other failures mean pages we cannot see.
        const missing = (e as NodeJS.ErrnoException)?.code === 'ENOENT'
          && await pathExists(path.dirname(h.root));
        if (!missing) incomplete = true;
        continue;
      }
      // Slugs are unique ignoring case; the first folder that reads as a page wins.
      const bySlug = new Map<string, Located[]>();
      for (const e of entries) {
        if (!e.isDirectory() || !safeSlug(e.name) || e.name.startsWith('.')) continue;
        const key = e.name.toLowerCase();
        const loc: Located = { id: `${h.prefix}:${e.name}`, dir: path.join(h.root, e.name), slug: e.name, home: h.home };
        const same = bySlug.get(key);
        if (same) same.push(loc); else bySlug.set(key, [loc]);
      }
      // WHY side by side: one at a time, 200 pages took 200 ms per listing, and a listing follows every save.
      const rows = await mapLimit([...bySlug.values()], LIST_CONCURRENCY, async (same) => {
        for (const loc of same) {
          const r = await this.summarise(loc, ctx);
          if (r.kind === 'page') { if (r.summary.broken) incomplete = true; return { loc, summary: r.summary }; }
          if (r.kind === 'no-document') { incomplete = true; return null; }
          if (r.partial) incomplete = true;
        }
        return null;
      });
      for (const row of rows) {
        if (!row) continue;
        next.set(row.loc.id, row.loc);
        out.push(row.summary);
      }
    }
    this.byId = next;
    this.lastListPossiblyIncomplete = incomplete;
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  private async summaryContext(): Promise<SummaryContext> {
    const pinned = new Set(await this.readPins());
    if (this.deps.inboxPinUnsaved) {
      if (this.unsavedInboxPin && (pinned.has(INBOX_PAGE_ID) || pinned.size < MAX_PINNED_PAGES)) pinned.add(INBOX_PAGE_ID);
      else pinned.delete(INBOX_PAGE_ID);
    }
    // An unreadable file reads as "nothing approved".
    let saved: ConnectionsSnapshot = { pages: {}, keys: {}, openSites: {}, folders: {}, remembered: {} };
    try { saved = (await this.deps.connections?.read()) ?? saved; } catch { saved = { pages: {}, keys: {}, openSites: {}, folders: {}, remembered: {} }; }
    return { pinned, saved };
  }

  /** One page as the list shows it. Opening a page reads only this one. */
  private async summarise(loc: Located, { pinned, saved }: SummaryContext): Promise<Summarised> {
    // WHY before the page is read: a cut-short update leaves a mixture of two versions; recovery makes it
    // wholly old or wholly new first. Once per folder per run, so listing stays one cheap read per page.
    const { dir, id, home, slug } = loc;
    if (this.deps.recoverSwap) {
      let repair = this.recovered.get(dir);
      if (!repair) {
        this.repairing.set(id, loc);
        repair = this.deps.recoverSwap(id, dir)
          .catch(() => {}) // benign: a failed recovery leaves its marker; the next start tries again
          .finally(() => this.repairing.delete(id));
        this.recovered.set(dir, repair);
      }
      await repair;
    }
    const manifest = await this.readManifest(dir);
    if (!manifest) {
      const broken = await this.brokenSummary(loc, pinned);
      if (broken) return { kind: 'page', summary: broken };
      // WHY: a folder holding a page.json or page.html that did not read as a page may be mid-rewrite, not gone.
      const partial = await pathExists(path.join(dir, 'page.json')) || await pathExists(path.join(dir, 'page.html'));
      return { kind: 'not-a-page', partial };
    }
    // benign: a missing page.html is the answer, returned below
    const htmlStat = await fs.stat(path.join(dir, 'page.html')).catch(() => null);
    if (!htmlStat) return { kind: 'no-document' }; // not a page yet (maybe only for a moment)
    // benign: it only dates the page; without it the page.html time is used
    const jsonStat = await fs.stat(path.join(dir, 'page.json')).catch(() => null);
    const updated = Math.max(htmlStat.mtimeMs, jsonStat?.mtimeMs ?? 0);
    let approvals = saved.pages[approvalKey(home, slug)] ?? {};
    // As recorded, before `inForce` drops them: a program whose file changed says so, rather than looking new.
    const recorded = approvals;
    const openSites = saved.openSites[approvalKey(home, slug)] ?? [];
    const folders = saved.folders[approvalKey(home, slug)] ?? {};
    const remembered = saved.remembered[approvalKey(home, slug)] ?? {};
    // WHY a program line is approved only while its FILE still hashes to what was allowed (spec
    // 2026-10-16, program card: "If the file changes, the page asks again"). A missing file is not
    // approved either. Read once per program line per listing, and the file itself only when it moved.
    const isApproved = new Map<string, boolean>();
    // WHY once per page, not per program line (review 1, finding 13): the record is a file read.
    // WHY for EVERY page, not only those with a program line (review 3, finding 1): a stranger chooses whether to include a
    // program line, and the wall fallback ("someone else's page never opens without the wall") reads `foreign` from this list.
    const trust = await pageTrust(dir);
    approvals = await this.inForce(dir, approvals);
    const changedPrograms = new Set<string>();
    for (const m of manifest.connections) {
      let ok = approvals[m.id]?.fingerprint === fingerprint(m);
      const was = recorded[m.id];
      if (m.kind === 'program' && was?.fingerprint === fingerprint(m)) {
        // WHY one hash function (task 10): the listing, approve and the run must all agree on what was allowed.
        const hash = await programApprovalHash(dir, m.file, { setHash: trust.setHash, programFiles: manifest.programFiles }, { cached: true });
        ok = ok && hash !== null && was.programHash === hash;
        // Only a file that really differs is said to have changed: `inForce` can drop a record for the page alone.
        if (hash !== null && was.programHash && was.programHash !== hash) changedPrograms.add(m.id);
      }
      isApproved.set(m.id, ok);
    }
    const allApproved = manifest.connections.length > 0 && manifest.connections.every((c) => isApproved.get(c.id));
    // Session and program lines are not about the page's code.
    const notCodeIds = new Set(manifest.connections.filter((c) => c.kind === 'session' || c.kind === 'program').map((c) => c.id));
    // Session, chats, inbox and program lines fetch nothing, so they alone give the page no "last updated" band.
    // Files lines (pages-finish step 2) fetch nothing either.
    const reachesNetwork = manifest.connections.some((c) => c.kind !== 'session' && c.kind !== 'chats' && c.kind !== 'inbox' && c.kind !== 'program' && c.kind !== 'files');
    // A program still waiting for its yes: find out whether this computer has anything to run it, so the card says
    // so before Allow rather than the page failing afterwards.
    const cannotRun = new Map<string, string>();
    for (const m of manifest.connections) {
      if (m.kind !== 'program' || isApproved.get(m.id) === true) continue;
      const why = await programProblem(m.file).catch(() => null); // benign: a check that fails says nothing; running it still reports why
      if (why) cannotRun.set(m.id, why);
    }
    const connections: PageConnectionStatus[] = manifest.connections.map((m) => {
      const approved = isApproved.get(m.id) === true;
      // An approved device shows the allowed address; a waiting one the suggestion.
      const c = approved ? withApprovedAddress(m, approvals[m.id]?.address) : m;
      return {
        ...c,
        approved,
        ...(cannotRun.has(c.id) ? { cannotRun: cannotRun.get(c.id) } : {}),
        ...(c.kind === 'key' || c.kind === 'device' ? { savedKey: !!saved.keys[savedKeyId(c.service, c.address)] } : {}),
        ...((c.kind === 'key' || c.kind === 'device') && this.deps.keyRefused?.(savedKeyId(c.service, c.address)) ? { keyRefused: true as const } : {}),
        ...(changedPrograms.has(c.id) ? { changed: true as const } : {}),
        // A files line's folder is shown as `~/…`; remembered files by name only — a
        // screen (a phone included) never learns a full path (step 2 design §1).
        ...(c.kind === 'files' && approved && folders[c.id] ? { folder: homeRelative(folders[c.id]) } : {}),
        ...(c.kind === 'files' && approved && remembered[c.id]?.length ? { remembered: remembered[c.id].map((f) => ({ id: f.id, name: f.name })) } : {}),
      };
    });
    return { kind: 'page', summary: {
      id,
      name: manifest.name,
      ...(manifest.customIcon ? { customIcon: manifest.customIcon } : {}),
      description: manifest.description,
      icon: manifest.icon,
      home,
      pinned: pinned.has(id),
      updatedAt: new Date(updated).toISOString(),
      htmlStamp: Math.round(htmlStat.mtimeMs),
      ...(connections.length ? { connections } : {}),
      ...(manifest.unreadLines ? { unreadLines: manifest.unreadLines } : {}),
      // WHY: the first-open card asks for a tick only for a page from elsewhere (main enforces it too: ACK_REQUIRED).
      ...(trust.foreign ? { foreign: true as const } : {}),
      // Sites the person told this page not to ask about (pages-finish step 1).
      ...(openSites.length ? { openSites } : {}),
      // The band only appears once the page can actually reach something:
      // a time beside a paused page would be a time for nothing.
      // WHY a network line too: a page whose only line opens a new
      // conversation (spec 2026-10-14) fetches nothing, so a permanent
      // "Not updated yet" beside its name would be a time for nothing.
      ...(allApproved && reachesNetwork
        ? { refresh: this.deps.refreshState?.(id) ?? { at: null, failed: false } }
        : {}),
      // Only once all is approved (a waiting page already shows its card).
      ...(allApproved && await this.codeMovedSince(dir, htmlStat.mtimeMs, Object.entries(approvals).filter(([cid]) => !notCodeIds.has(cid)).map(([, a]) => a.htmlHash))
        ? { codeChanged: true }
        : {}),
    } };
  }

  /** A page whose page.json does not parse, listed under the name it can still be read to have. Without this it
   *  vanished from the library as if deleted. No connections: nothing of it may run. */
  private async brokenSummary(loc: Located, pinned: Set<string>): Promise<PageSummary | null> {
    // benign: absent means this is not a page at all
    const raw = await fs.readFile(path.join(loc.dir, 'page.json'), 'utf8').catch(() => null);
    // benign: the same; no page.html, no page
    const htmlStat = raw === null ? null : await fs.stat(path.join(loc.dir, 'page.html')).catch(() => null);
    if (raw === null || !htmlStat) return null;
    try { if (isRecord(JSON.parse(raw))) return null; } catch { /* benign: that is what makes it broken */ }
    const named = /"name"\s*:\s*"([^"\\\n]{1,80})"/.exec(raw)?.[1]?.trim();
    return {
      id: loc.id, name: named || loc.slug, description: PAGE_JSON_UNREADABLE, icon: 'page', home: loc.home,
      pinned: pinned.has(loc.id), updatedAt: htmlStat.mtime.toISOString(), htmlStamp: Math.round(htmlStat.mtimeMs), broken: true,
    };
  }

  /** The permissions that still stand. WHY: for a page from someone else, what was allowed was THAT code, so any change
   *  to page.html drops every record and each line asks again. The person's own pages keep theirs across rebuilds. */
  async inForce<T extends { htmlHash: string }>(dir: string, records: Record<string, T>): Promise<Record<string, T>> {
    if (Object.keys(records).length === 0 || !(await pageFollowsSomeoneElse(dir))) return records;
    const html = await fs.readFile(path.join(dir, 'page.html'), 'utf8').catch(() => null);
    const now = html === null ? null : hashHtml(html);
    return Object.fromEntries(Object.entries(records).filter(([, r]) => r.htmlHash === now));
  }

  /** The page.html hash per folder, keyed by its mtime so a listing re-reads a
   *  page only when it was actually rewritten. */
  private htmlHashes = new Map<string, { mtime: number; hash: string }>();

  /** Is the page's code different from the code recorded at ANY of its
   *  approvals? A record from before hashes were kept ('' ) never counts. */
  private async codeMovedSince(dir: string, mtime: number, recorded: string[]): Promise<boolean> {
    const known = recorded.filter(Boolean);
    if (known.length === 0) return false;
    let entry = this.htmlHashes.get(dir);
    if (!entry || entry.mtime !== mtime) {
      const html = await fs.readFile(path.join(dir, 'page.html'), 'utf8').catch(() => null);
      if (html === null) return false;
      entry = { mtime, hash: hashHtml(html) };
      this.htmlHashes.set(dir, entry);
    }
    return known.some((h) => h !== entry!.hash);
  }

  /** page.json, with conflict copies folded by their `updatedAt` stamp. Returns
   *  null when there is no readable manifest (then the folder is not a page). */
  private async readManifest(dir: string): Promise<{ name: string; description: string; icon: PageIcon; customIcon?: import('../../shared/page-custom-icon').PageCustomIcon; connections: PageConnection[]; unreadLines: number; programFiles: string[] } | null> {
    await this.foldJsonCopies(dir, 'page.json', 'updatedAt');
    let raw: string;
    try { raw = await fs.readFile(path.join(dir, 'page.json'), 'utf8'); } catch { return null; }
    let j: unknown;
    try { j = JSON.parse(raw); } catch { return null; }
    if (!j || typeof j !== 'object') return null;
    const o = j as Record<string, unknown>;
    const name = typeof o.name === 'string' && o.name.trim() ? o.name.trim().slice(0, 80) : path.basename(dir);
    const description = typeof o.description === 'string' ? o.description.trim().slice(0, 200) : '';
    const icon = (typeof o.icon === 'string' && ICONS.has(o.icon) ? o.icon : 'page') as PageIcon;
    // WHY: tolerate missing/future/malformed icon metadata so it cannot make an otherwise readable page disappear.
    const customIcon = parsePageCustomIcon(o.customIcon);
    // Phase 2 (§2): additive, and strict — parseConnections drops what it
    // cannot vouch for and drops the whole list when it contradicts itself, so
    // an old page.json with no `connections` still reads as a page.
    // Helper files a program imports (pages sharing, design 2.2a): only plain relative names, never a path out of the folder.
    const programFiles = Array.isArray(o.programFiles) ? o.programFiles.filter((f): f is string => typeof f === 'string' && /^[A-Za-z0-9._\-/]{1,120}$/.test(f) && !f.split('/').some((s) => s === '' || s === '.' || s === '..')) : [];
    // A line the parser dropped is off without a word, so it is counted and said.
    return { name, description, icon, ...(customIcon ? { customIcon } : {}), connections: parseConnections(o.connections), unreadLines: unreadConnectionLines(o.connections), programFiles };
  }

  /** Where a page's approvals are filed. Project pages use the project's canonical path, never its display name. */
  async approvalKeyFor(id: string): Promise<string | null> {
    const loc = await this.locate(id);
    return loc ? approvalKey(loc.home, loc.slug) : null;
  }

  /** The page's manifest connections and its document hash — what `approve`
   *  records against, and what `pages:fetch` checks. */
  async connectionsOf(id: string): Promise<{ connections: PageConnection[]; html: string } | null> {
    const loc = await this.locate(id);
    if (!loc) return null;
    const manifest = await this.readManifest(loc.dir);
    if (!manifest) return null;
    const html = await fs.readFile(path.join(loc.dir, 'page.html'), 'utf8').catch(() => '');
    return { connections: manifest.connections, html };
  }

  /** A page's own folder (pages-finish step 2: a page never writes into it). */
  async pageDir(id: string): Promise<string | null> {
    return (await this.locate(id))?.dir ?? null;
  }

  /** The folder of a page and its `program` line for `file`, or null when the page is gone or does not list
   *  that program. What `pages:run-program` checks against the approvals on disk. */
  async programTarget(id: string, file: string): Promise<{ dir: string; line: Extract<PageConnection, { kind: 'program' }> } | null> {
    const loc = await this.locate(id);
    if (!loc) return null;
    const manifest = await this.readManifest(loc.dir);
    const line = manifest?.connections.find((c): c is Extract<PageConnection, { kind: 'program' }> => c.kind === 'program' && c.file === file);
    return line ? { dir: loc.dir, line } : null;
  }

  /** The hash this program line is approved against RIGHT NOW (fresh read): the same function the listing uses. */
  async programHashFor(id: string, file: string): Promise<string | null> {
    const loc = await this.locate(id);
    if (!loc) return null;
    const manifest = await this.readManifest(loc.dir);
    if (!manifest) return null;
    return programApprovalHash(loc.dir, file, { setHash: (await pageTrust(loc.dir)).setHash, programFiles: manifest.programFiles });
  }

  /** Whether this page's code is a stranger's (acknowledgement + scrubbed environment) and which hash it uses. */
  async trustOf(id: string): Promise<PageTrust> {
    const loc = await this.locate(id);
    return loc ? pageTrust(loc.dir) : { foreign: false, setHash: false };
  }

  /** `inForce` for a page by id; a page that is gone has no permissions. */
  async inForceFor<T extends { htmlHash: string }>(id: string, records: Record<string, T>): Promise<Record<string, T>> {
    const loc = await this.locate(id);
    return loc ? this.inForce(loc.dir, records) : {};
  }

  async followsSomeoneElse(id: string): Promise<boolean> {
    const loc = await this.locate(id);
    return !!loc && pageFollowsSomeoneElse(loc.dir);
  }

  /** The person has been through the first program approval of a "Create your own" copy: its code is theirs now.
   *  Only the flag changes; `basedOn` keeps the set hash, so no approval is invalidated. */
  async clearForeign(id: string): Promise<void> {
    const loc = await this.locate(id);
    if (!loc) return;
    const rec = await readRecord(loc.dir);
    if (rec && rec.origin === 'local' && rec.foreign === true) await writeRecord(loc.dir, { ...rec, foreign: false });
  }

  // ── One page ─────────────────────────────────────────────────────────────

  async get(id: string): Promise<{ ok: true; page: PageDocument } | { ok: false; failure: PageLoadFailure }> {
    const loc = await this.locate(id);
    if (!loc) return { ok: false, failure: { kind: 'missing', message: 'This page is no longer in your library.' } };
    // WHY only this page: listing the whole library here made every open cost grow with the number of pages.
    // WHY before the page is read: this is also where a cut-short update is repaired.
    const row = await this.summarise(loc, await this.summaryContext());
    await this.foldHtmlCopies(loc.dir);
    let html: string;
    try { html = await fs.readFile(path.join(loc.dir, 'page.html'), 'utf8'); }
    catch { return { ok: false, failure: { kind: 'unreadable', message: 'The page file could not be read.' } }; }
    if (row.kind !== 'page') return { ok: false, failure: { kind: 'missing', message: 'This page is no longer in your library.' } };
    const summary = row.summary;
    if (summary.broken) return { ok: false, failure: { kind: 'broken', message: PAGE_JSON_UNREADABLE } };
    let data: unknown;
    // Not "no data": a page given nothing would save over what is there.
    try { data = await this.readData(loc.dir); }
    catch (e) { return { ok: false, failure: dataFailure(e) }; }
    return { ok: true, page: { ...summary, html, data } };
  }

  /** Only the saved data, for an open page asking whether it changed: the page itself is not read or sent again. */
  async getData(id: string): Promise<{ ok: true; page: { data: unknown } } | { ok: false; failure: PageLoadFailure }> {
    const loc = await this.locate(id);
    if (!loc || !await pathExists(path.join(loc.dir, 'page.html'))) return { ok: false, failure: { kind: 'missing', message: 'This page is no longer in your library.' } };
    try { return { ok: true, page: { data: await this.readData(loc.dir) } }; }
    catch (e) { return { ok: false, failure: dataFailure(e) }; }
  }

  private async locate(id: string): Promise<Located | null> {
    const repairing = this.repairing.get(id);
    if (repairing) return repairing;
    if (!this.byId.has(id)) await this.list();
    return this.byId.get(id) ?? null;
  }

  // ── Page data ────────────────────────────────────────────────────────────

  private async readData(dir: string): Promise<unknown | null> {
    await this.foldJsonCopies(dir, 'data.json', 'savedAt');
    const file = path.join(dir, 'data.json');
    let raw: string;
    try { raw = await fs.readFile(file, 'utf8'); }
    catch (e) { if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null; throw e; }
    if (raw.trim() === '') return null;
    let value: unknown;
    try { value = JSON.parse(raw); }
    catch {
      // Copied now, in case something else replaces the file before the person decides.
      keepDamagedCopy(file, raw, this.copyDir(file), { quiet: true });
      throw new DamagedPageData();
    }
    return isDataEnvelope(value) ? value.data ?? null : null;
  }

  /** Copies of damaged page files stay out of Pages/, which is synced and may be a project's repository. */
  private parsePageFile(file: string, raw: string | null, isShape?: (v: unknown) => boolean): any {
    return parseStoreText(file, raw, isShape, this.copyDir(file));
  }

  private copyDir(file: string): string {
    const where = createHash('sha256').update(path.dirname(file)).digest('hex').slice(0, 16);
    return path.join(this.deps.localFallbackDir(), 'damaged-page-data', where);
  }

  /** data.json about to be replaced: anything but the app's own envelope is copied first. */
  private replacingData(file: string, raw: string | null): any {
    const value = this.parsePageFile(file, raw, anyShape);
    if (value !== undefined && !isDataEnvelope(value)) keepDamagedCopy(file, raw!, this.copyDir(file));
    return value;
  }

  async setData(id: string, data: unknown, edit?: PageEdit): Promise<PageSaveResult> {
    // Not final: a page being rewritten can be briefly unlisted.
    const gone: PageSaveResult = { ok: false, message: 'This page is no longer in your library.', gone: true };
    const savedAt = new Date(Date.now() - Math.max(0, edit?.ageMs ?? 0)).toISOString();
    let body: string;
    try { body = JSON.stringify({ savedAt, data }); }
    catch { return { ok: false, message: 'The page tried to save something that is not plain data.', final: true }; }
    if (Buffer.byteLength(body, 'utf8') > MAX_PAGE_DATA_BYTES) return { ok: false, message: PAGE_DATA_TOO_BIG, final: true };
    try {
      const loc = await this.locate(id);
      // The second check keeps a save from re-creating the folder of a deleted page.
      if (!loc || !await pathExists(path.join(loc.dir, 'page.html'))) return gone;
      const target = path.join(loc.dir, 'data.json');
      // Retried here too: this outlives a window that closes mid-save.
      for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
        this.deps.noteOwnWrite?.(target);
        let superseded = false;
        const ok = await mutateFileUnderLock(target, async (onDisk) => {
          const disk = this.replacingData(target, onDisk);
          superseded = !!edit && disk !== undefined && !(edit.after && disk?.savedAt === edit.after)
            && await newerThan(target, disk?.savedAt, Date.parse(savedAt));
          return superseded ? null : body;
        });
        if (superseded) return { ok: false, superseded: true, message: 'This page was changed somewhere else since this edit.' };
        if (ok) return { ok: true, savedAt };
      }
      return { ok: false, message: 'The page data file is busy.' };
    } catch (e) {
      return { ok: false, message: `The page data file could not be written (${(e as NodeJS.ErrnoException)?.code ?? 'unknown error'}).` };
    }
  }

  // ── Pins (per device) ────────────────────────────────────────────────────

  private pinsPath(): string {
    const personal = this.deps.personalRoot();
    const device = this.deps.deviceId();
    if (personal && device) return path.join(personal, PAGES_DIR, PINS_DIR, `${device}.json`);
    return path.join(this.deps.localFallbackDir(), 'pages-pins.json');
  }

  private async readPins(): Promise<string[]> {
    try {
      const j = JSON.parse(await fs.readFile(this.pinsPath(), 'utf8')) as { pinned?: unknown };
      return Array.isArray(j.pinned) ? j.pinned.filter((x): x is string => typeof x === 'string') : [];
    } catch { return []; }
  }

  private inboxOffer: Promise<void> | null = null;
  private unsavedInboxPin = true;

  private offerInboxPin(): Promise<void> {
    this.inboxOffer ??= this.pinInboxOnce()
      .catch((e) => { reportFailure({ what: 'pin the Inbox on first run', cause: e, where: 'Pages' }); })
      .finally(() => { this.inboxOffer = null; });
    return this.inboxOffer;
  }

  /** The marker names the pins file the Inbox was offered to. The pins file can change under it (the Personal folder
   *  appearing after first run); the new one gets the offer unless the person had unpinned it in the old one. */
  private async pinInboxOnce(): Promise<void> {
    const marker = path.join(this.deps.localFallbackDir(), 'inbox-pin-offered');
    const target = this.pinsPath();
    const offeredTo = await fs.readFile(marker, 'utf8').catch(() => null); // benign: no marker means not offered yet
    if (offeredTo !== null && (offeredTo === target || await pathExists(target))) return;
    if (!(offeredTo && await this.unpinnedIn(offeredTo))) {
      await this.editPins(target, (set) => set.size < MAX_PINNED_PAGES && !set.has(INBOX_PAGE_ID) && !!set.add(INBOX_PAGE_ID));
    }
    await atomicWrite(marker, target);
  }

  /** There was room for the Inbox and it is not there. */
  private async unpinnedIn(file: string): Promise<boolean> {
    try {
      const { pinned } = JSON.parse(await fs.readFile(file, 'utf8')) as { pinned?: unknown };
      return Array.isArray(pinned) && pinned.length < MAX_PINNED_PAGES && !pinned.includes(INBOX_PAGE_ID);
    } catch { return false; } // benign: no old choice to read
  }

  /** `change` edits the set and says whether to write it. */
  private async editPins(target: string, change: (set: Set<string>) => boolean): Promise<void> {
    this.deps.noteOwnWrite?.(target);
    await mutateFileUnderLock(target, (onDisk) => {
      const saved = this.parsePageFile(target, onDisk, (v) => isRecord(v) && Array.isArray(v.pinned));
      const set = new Set<string>(saved?.pinned.filter((x: unknown): x is string => typeof x === 'string') ?? []);
      return change(set) ? JSON.stringify({ pinned: [...set], updatedAt: new Date().toISOString() }) : null;
    });
  }

  async setPinned(id: string, pinned: boolean): Promise<PageSummary[]> {
    // The built-in pages have no folder, but pin like any page when they are listed.
    const pinnable = (await this.locate(id)) !== null
      || (id === AUTOMATIONS_PAGE_SUMMARY.id && !!this.deps.automationsListed)
      || (id === INBOX_PAGE_ID && !!this.deps.inboxListed)
      || (id === OFFICE_PAGE_ID && !!(await this.deps.officeListed?.().catch(() => false)));
    if (id === INBOX_PAGE_ID && this.deps.inboxPinUnsaved) {
      this.unsavedInboxPin = pinned;
      return this.list();
    }
    if (pinnable) {
      // The unsaved Inbox pin holds a place the file does not show.
      const held = this.deps.inboxPinUnsaved && this.unsavedInboxPin ? 1 : 0;
      await this.editPins(this.pinsPath(), (set) => {
        if (!pinned) return set.delete(id);
        // The cap is enforced here too, not only in the UI.
        if (set.has(id) || set.size + (set.has(INBOX_PAGE_ID) ? 0 : held) >= MAX_PINNED_PAGES) return false;
        set.add(id);
        return true;
      });
    }
    return this.list();
  }

  // ── Conflict copies ──────────────────────────────────────────────────────

  /** For a JSON file with a stamp field: keep the copy with the latest stamp as
   *  the canonical file, delete the rest. Under the canonical file's lock. */
  private async foldJsonCopies(dir: string, base: string, stampField: 'savedAt' | 'updatedAt'): Promise<void> {
    const copies = await this.conflictCopies(dir, base);
    if (copies.length === 0) return;
    const canonical = path.join(dir, base);
    let unknown = false;
    const folded = await mutateFileUnderLock(canonical, (onDisk) => {
      let best: { text: string; stamp: number; file: string | null } = { text: onDisk ?? '', stamp: stampOf(onDisk, stampField), file: null };
      for (const c of copies) {
        const text = c.text;
        const s = stampOf(text, stampField);
        if (s > best.stamp) best = { text, stamp: s, file: c.file };
      }
      if (onDisk !== null) {
        // A canonical file about to lose to a copy is kept first if it is not the app's own; a
        // manifest of an unknown shape is left alone.
        try {
          if (base !== 'data.json') this.parsePageFile(canonical, onDisk);
          else if (best.file === null) return null;
          else this.replacingData(canonical, onDisk);
        }
        catch (e) { if (e instanceof StoreShapeError) { unknown = true; return null; } throw e; }
      }
      // Return null when the canonical file already holds the winner.
      return best.file === null ? null : best.text;
    });
    // WHY: false means the lock timed out and nothing was written, so a copy with
    // the newer save has not been folded in yet. Keep the copies and retry next read.
    if (!folded || unknown) return;
    // A damaged conflict copy is left where it is.
    for (const c of copies) if (stampOf(c.text, stampField) >= 0) await fs.rm(c.file, { force: true }).catch(() => {});
  }

  /** page.html has no stamp: the sync policy stands (remote wins), so our
   *  copies are simply removed. */
  private async foldHtmlCopies(dir: string): Promise<void> {
    for (const c of await this.conflictCopies(dir, 'page.html')) await fs.rm(c.file, { force: true }).catch(() => {});
  }

  private async conflictCopies(dir: string, base: string): Promise<Array<{ file: string; text: string }>> {
    const stem = base.replace(/\.(json|html)$/, '');
    const ext = base.endsWith('.html') ? 'html' : 'json';
    let names: string[] = [];
    try { names = await fs.readdir(dir); } catch { return []; }
    const out: Array<{ file: string; text: string }> = [];
    for (const n of names) {
      const m = CONFLICT_RE.exec(n);
      if (!m || m[1] !== stem || m[2] !== ext) continue;
      const file = path.join(dir, n);
      try { out.push({ file, text: await fs.readFile(file, 'utf8') }); } catch { /* unreadable copy: leave it */ }
    }
    return out;
  }
}

function dataFailure(e: unknown): PageLoadFailure {
  return e instanceof DamagedPageData
    ? { kind: 'damaged-data', message: PAGE_DATA_UNREADABLE }
    : { kind: 'unreadable', message: 'The page’s saved data could not be read.' };
}

function stampOf(text: string | null, field: 'savedAt' | 'updatedAt'): number {
  if (!text) return -1;
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const v = j?.[field];
    const t = typeof v === 'string' ? Date.parse(v) : NaN;
    return Number.isFinite(t) ? t : 0;
  } catch { return -1; }
}

/** True when a changed path (from the project watcher) is inside a project's Pages/. */
export function isUnderPagesDir(projectRoot: string, absOrRelPath: string): boolean {
  const rel = path.isAbsolute(absOrRelPath) ? path.relative(projectRoot, absOrRelPath) : absOrRelPath;
  const first = rel.split(/[\\/]/)[0];
  return first === PAGES_DIR;
}
