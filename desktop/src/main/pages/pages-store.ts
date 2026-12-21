// YouCoded Pages — the store behind `window.claude.pages` (Phase 1).
// Design: youcoded-dev/docs/archive/specs/2026-09-17-youcoded-pages-phase1-technical-design.md
//
// A page is a folder: page.html (the document), page.json (name, description,
// icon) and an optional data.json ({ savedAt, data }) the app writes for the
// page. Two homes: the Personal sync space's Pages/ and a project's visible
// Pages/. Everything here is plain files so sync carries pages with nothing
// Pages-specific in sync; ids are `personal:<slug>` / `project:<name>:<slug>`
// so they match across devices and a synced pin file means the same thing
// everywhere (review F3).
//
// Conflict copies ("<base> (from <device>, <date>).<ext>") are OURS, written
// after THEIRS was checked out, so mtime says nothing about which save was
// later (review F2). data.json and page.json carry a stamp inside and fold by
// it; page.html has none, so the sync policy stands: the checked-out file wins
// and the copy is removed. All folding and writing goes through
// mutateFileUnderLock, like the naming store.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { isRecord, keepDamagedCopy, parseStoreText, StoreShapeError } from '../store-file';
import { fingerprint, parseConnections, withApprovedAddress } from './page-connections';
import { approvalKey, savedKeyId, type ConnectionsSnapshot, type PageConnectionsStore, hashHtml } from './connections-store';
import { hashProgramFileCached } from './page-program';
import { parsePageCustomIcon } from '../../shared/page-custom-icon';
import type {
  PageConnection, PageConnectionStatus, PageDocument, PageHome, PageIcon,
  PageEdit, PageLoadFailure, PageRefreshState, PageSaveResult, PageSummary,
} from '../../shared/pages-types';
import { MAX_PAGE_DATA_BYTES, PAGE_DATA_TOO_BIG, MAX_PINNED_PAGES, OFFICE_PAGE_ID, OFFICE_PAGE_SUMMARY } from '../../shared/pages-types';

export const PAGES_DIR = 'Pages';
const SAVE_ATTEMPTS = 3;
const isDataEnvelope = (v: unknown): v is Record<string, unknown> => isRecord(v) && 'data' in v;
const anyShape = () => true;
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
// "<base> (from <device>, <date>).<ext>" — the transport's conflict-copy shape
// (sync-spaces/guards.ts), matched for .json AND .html; store-core's matcher is
// .json-only.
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
  /** Approvals and saved keys (Phase 2). Absent on a host without one, where
   *  every connection then reads as unapproved — the safe answer. */
  connections?: PageConnectionsStore;
  /** Per-page freshness, kept in memory by the service and never on disk
   *  (design §3: approvals must not share a 60-a-minute write path). */
  refreshState?: (pageId: string) => PageRefreshState | undefined;
  /** Whether the built-in Office page is listed: the add-on is installed (officeAvailable).
   *  WHY here: the Office page opens and pins like any page, and PageHost closes a
   *  page the list does not carry — so without this row the Office page could not be opened
   *  outside the workbench. Remote clients get the row too; their renderer hides it, because
   *  they cannot run Office (office-availability.ts). Absent: never listed. */
  officeListed?: () => Promise<boolean>;
}

interface Located { id: string; dir: string; slug: string; home: PageHome }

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
  constructor(private readonly deps: PagesStoreDeps) {}

  /** WHY: true when the latest list() may have left out a page that is really
   *  there (a half-written page.json, a missing page.html, an unreadable
   *  folder). Callers that delete records for "pages that are gone" must not
   *  act on such a listing. */
  lastListPossiblyIncomplete = false;

  // ── Listing ──────────────────────────────────────────────────────────────

  async list(): Promise<PageSummary[]> {
    const homes: Array<{ root: string; home: PageHome; prefix: string }> = [];
    const personal = this.deps.personalRoot();
    if (personal) homes.push({ root: path.join(personal, PAGES_DIR), home: { kind: 'personal' }, prefix: 'personal' });
    for (const p of await this.deps.listProjects()) {
      homes.push({ root: path.join(p.path, PAGES_DIR), home: { kind: 'project', path: p.path, name: p.name }, prefix: `project:${p.name}` });
    }
    const pinned = new Set(await this.readPins());
    const builtins: PageSummary[] = (await this.deps.officeListed?.().catch(() => false))
      ? [{ ...OFFICE_PAGE_SUMMARY, pinned: pinned.has(OFFICE_PAGE_ID) }]
      : [];
    // ONE read of the approvals file per listing, not one per page. An
    // unreadable one (a newer version's file) reads as "nothing is approved",
    // which pauses every connected page rather than guessing at a grant.
    let saved: ConnectionsSnapshot = { pages: {}, keys: {} };
    try { saved = (await this.deps.connections?.read()) ?? saved; } catch { saved = { pages: {}, keys: {} }; }
    const out: PageSummary[] = [...builtins];
    const next = new Map<string, Located>();
    let incomplete = false;
    for (const h of homes) {
      let entries: import('node:fs').Dirent[] = [];
      try { entries = await fs.readdir(h.root, { withFileTypes: true }); } catch (e) {
        // WHY: no Pages folder inside a folder that exists is normal (no pages yet);
        // any other failure (unmounted drive, missing project folder, permissions) means pages we cannot see.
        const missing = (e as NodeJS.ErrnoException)?.code === 'ENOENT'
          && await pathExists(path.dirname(h.root));
        if (!missing) incomplete = true;
        continue;
      }
      // Case-insensitive uniqueness within a home (review F11): the first
      // wins in directory order; a colliding twin is skipped, not merged.
      const seen = new Set<string>();
      for (const e of entries) {
        if (!e.isDirectory() || !safeSlug(e.name) || e.name.startsWith('.')) continue;
        const key = e.name.toLowerCase();
        if (seen.has(key)) continue;
        const dir = path.join(h.root, e.name);
        const manifest = await this.readManifest(dir);
        if (!manifest) {
          // WHY: a folder holding a page.json or page.html that did not read as a page may be mid-rewrite, not gone.
          if (await pathExists(path.join(dir, 'page.json')) || await pathExists(path.join(dir, 'page.html'))) incomplete = true;
          continue;
        }
        seen.add(key);
        const id = `${h.prefix}:${e.name}`;
        const htmlStat = await fs.stat(path.join(dir, 'page.html')).catch(() => null);
        if (!htmlStat) { incomplete = true; continue; } // a manifest without a document is not a page yet (maybe only for a moment)
        const jsonStat = await fs.stat(path.join(dir, 'page.json')).catch(() => null);
        const updated = Math.max(htmlStat.mtimeMs, jsonStat?.mtimeMs ?? 0);
        next.set(id, { id, dir, slug: e.name, home: h.home });
        const approvals = saved.pages[approvalKey(h.home, e.name)] ?? {};
        // WHY a program line is approved only while its FILE still hashes to what was allowed (spec
        // 2026-10-16, program card: "If the file changes, the page asks again"). A missing file is not
        // approved either. Read once per program line per listing, and the file itself only when it moved.
        const isApproved = new Map<string, boolean>();
        for (const m of manifest.connections) {
          let ok = approvals[m.id]?.fingerprint === fingerprint(m);
          if (ok && m.kind === 'program') {
            const hash = await hashProgramFileCached(dir, m.file);
            ok = hash !== null && approvals[m.id]?.programHash === hash;
          }
          isApproved.set(m.id, ok);
        }
        const allApproved = manifest.connections.length > 0 && manifest.connections.every((c) => isApproved.get(c.id));
        // Session and program lines say nothing about the page's code (their approval follows the
        // declaration / the program file), so they stay out of the "code changed" comparison.
        const notCodeIds = new Set(manifest.connections.filter((c) => c.kind === 'session' || c.kind === 'program').map((c) => c.id));
        // Session, chats and program lines fetch nothing, so they alone give the page no "last updated" band.
        const reachesNetwork = manifest.connections.some((c) => c.kind !== 'session' && c.kind !== 'chats' && c.kind !== 'program');
        const connections: PageConnectionStatus[] = manifest.connections.map((m) => {
          const approved = isApproved.get(m.id) === true;
          // An approved device is shown at the address the person allowed; one
          // still waiting shows the page's suggestion, for the card to edit.
          const c = approved ? withApprovedAddress(m, approvals[m.id]?.address) : m;
          return {
            ...c,
            approved,
            ...(c.kind === 'key' || c.kind === 'device' ? { savedKey: !!saved.keys[savedKeyId(c.service, c.address)] } : {}),
          };
        });
        out.push({
          id,
          name: manifest.name,
          ...(manifest.customIcon ? { customIcon: manifest.customIcon } : {}),
          description: manifest.description,
          icon: manifest.icon,
          home: h.home,
          pinned: pinned.has(id),
          updatedAt: new Date(updated).toISOString(),
          htmlStamp: Math.round(htmlStat.mtimeMs),
          ...(connections.length ? { connections } : {}),
          // The band only appears once the page can actually reach something:
          // a time beside a paused page would be a time for nothing.
          // WHY a network line too: a page whose only line opens a new
          // conversation (spec 2026-10-14) fetches nothing, so a permanent
          // "Not updated yet" beside its name would be a time for nothing.
          ...(allApproved && reachesNetwork
            ? { refresh: this.deps.refreshState?.(id) ?? { at: null, failed: false } }
            : {}),
          // Only once everything is approved: a page still waiting for a yes
          // is already showing its approval card, which says more. A session
          // line's approval is not about the code (spec 2026-10-14, §3), so it
          // is left out of the comparison even if a record carries a hash.
          ...(allApproved && await this.codeMovedSince(dir, htmlStat.mtimeMs, Object.entries(approvals).filter(([cid]) => !notCodeIds.has(cid)).map(([, a]) => a.htmlHash))
            ? { codeChanged: true }
            : {}),
        });
      }
    }
    this.byId = next;
    this.lastListPossiblyIncomplete = incomplete;
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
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
  private async readManifest(dir: string): Promise<{ name: string; description: string; icon: PageIcon; customIcon?: import('../../shared/page-custom-icon').PageCustomIcon; connections: PageConnection[] } | null> {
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
    return { name, description, icon, ...(customIcon ? { customIcon } : {}), connections: parseConnections(o.connections) };
  }

  /** Where a page's approvals are filed. Project pages use the project's
   *  canonical path, never its display name (design review 1, finding 5). */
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

  /** The folder of a page and its `program` line for `file`, or null when the page is gone or does not list
   *  that program. What `pages:run-program` checks against the approvals on disk. */
  async programTarget(id: string, file: string): Promise<{ dir: string; line: Extract<PageConnection, { kind: 'program' }> } | null> {
    const loc = await this.locate(id);
    if (!loc) return null;
    const manifest = await this.readManifest(loc.dir);
    const line = manifest?.connections.find((c): c is Extract<PageConnection, { kind: 'program' }> => c.kind === 'program' && c.file === file);
    return line ? { dir: loc.dir, line } : null;
  }

  // ── One page ─────────────────────────────────────────────────────────────

  async get(id: string): Promise<{ ok: true; page: PageDocument } | { ok: false; failure: PageLoadFailure }> {
    const loc = await this.locate(id);
    if (!loc) return { ok: false, failure: { kind: 'missing', message: 'This page is no longer in your library.' } };
    await this.foldHtmlCopies(loc.dir);
    let html: string;
    try { html = await fs.readFile(path.join(loc.dir, 'page.html'), 'utf8'); }
    catch { return { ok: false, failure: { kind: 'unreadable', message: 'The page file could not be read.' } }; }
    const summaries = await this.list();
    const summary = summaries.find((s) => s.id === id);
    if (!summary) return { ok: false, failure: { kind: 'missing', message: 'This page is no longer in your library.' } };
    let data: unknown;
    // Not "no data": a page given nothing would save over what is there.
    try { data = await this.readData(loc.dir); }
    catch { return { ok: false, failure: { kind: 'unreadable', message: 'The page’s saved data could not be read.' } }; }
    return { ok: true, page: { ...summary, html, data } };
  }

  private async locate(id: string): Promise<Located | null> {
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
    const value = this.parsePageFile(file, raw, anyShape);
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

  async setPinned(id: string, pinned: boolean): Promise<PageSummary[]> {
    // The built-in Office page has no folder, but pins like any page when it is listed.
    const pinnable = (await this.locate(id)) !== null
      || (id === OFFICE_PAGE_ID && !!(await this.deps.officeListed?.().catch(() => false)));
    if (pinnable) {
      const target = this.pinsPath();
      this.deps.noteOwnWrite?.(target);
      await mutateFileUnderLock(target, (onDisk) => {
        const saved = this.parsePageFile(target, onDisk, (v) => isRecord(v) && Array.isArray(v.pinned));
        const cur: string[] = saved?.pinned.filter((x: unknown): x is string => typeof x === 'string') ?? [];
        const set = new Set(cur);
        if (pinned) {
          if (set.has(id)) return null;
          if (set.size >= MAX_PINNED_PAGES) return null; // the cap is enforced here too, not only in the UI
          set.add(id);
        } else {
          if (!set.has(id)) return null;
          set.delete(id);
        }
        return JSON.stringify({ pinned: [...set], updatedAt: new Date().toISOString() });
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
