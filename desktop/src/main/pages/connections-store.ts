// What the person allowed a page to reach, and which saved key it uses, in
// <userData>/page-connections.json: per install, never synced (a key is machine-bound ciphertext).
// Only pointers live here; key values are in SecretsStore. A key is keyed by service AND address, so a
// second page cannot point your key at its own collector; a project page by its canonical path, so two
// clones named alike share no grant; an unknown `version` refuses everything.
// Freshness stays in memory (pages-service.ts), off this write path.
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { parseStoreText } from '../store-file';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import type { SecretsStore } from '../providers/secrets-store';
import type { PageHome } from '../../shared/pages-types';
import { cleanDeviceAddress } from '../../shared/page-device-address';

export const CONNECTIONS_FILE = 'page-connections.json';
const VERSION = 1;

/** What one approved connection recorded at the moment Allow was pressed. */
export interface PageApproval {
  /** page-connections.ts fingerprint(): the approval lapses when this moves. */
  fingerprint: string;
  approvedAt: string;
  /** Hash of page.html when allowed. A rewritten page shows "code changed"; it does not ask again. */
  htmlHash: string;
  /** Device connections: the address the person allowed. It, never the manifest's, is contacted. */
  address?: string;
  /** `program` lines: the file's SHA-256 when allowed. An edited program asks again. */
  programHash?: string;
}

/** Where a saved key lives and how the service takes it. */
export interface PageKeyRecord {
  secretRef: string;
  in: 'header' | 'query';
  /** The header name or the query-parameter name. */
  param: string;
  /** The word before the key in a header. Recorded at approval, like the
   *  placement, because what was approved is what is sent. */
  scheme: 'bearer' | 'token' | 'none';
  /** A recipe's multi-part sign-in: where each part goes, recorded at approval
   *  (design review 1, finding 8), so the value is only ever used by a line with
   *  the same layout. Absent for an ordinary single key. */
  parts?: Array<{ id: string; in: string; param?: string }>;
}

interface ConnectionsFile {
  version: number;
  pages: Record<string, Record<string, PageApproval>>;
  keys: Record<string, PageKeyRecord>;
  /** Per page: websites the person said it may open without asking (pages-finish
   *  step 1, "Open this website?"). Optional and unversioned on purpose: an older
   *  app ignores it, and at worst a site asks again. */
  openSites?: Record<string, string[]>;
  /** Per page, per files line at `folder` level: the folder the person chose (canonical
   *  real path), pages-finish step 2. Like a device's address, beside the approval. */
  folders?: Record<string, Record<string, string>>;
  /** Per page, per files line at `remember` level: the files picked there. The path
   *  stays on this computer; screens see the name only. */
  remembered?: Record<string, Record<string, RememberedFile[]>>;
}

/** One remembered file of a page (pages-finish step 2). */
export interface RememberedFile { id: string; name: string; path: string }
/** At most this many remembered files per line. */
const MAX_REMEMBERED = 200;

/** At most this many remembered sites per page. */
const MAX_OPEN_SITES = 50;

export const UNKNOWN_VERSION_MESSAGE =
  'The saved page connections on this computer were written by a newer version of YouCoded, so they cannot be read here. Nothing was changed.';

/** The file cannot be honoured as written; the caller shows the message. */
export class ConnectionsUnreadableError extends Error {}

/** A project page is keyed by its canonical path, not its folder name. */
export function approvalKey(home: PageHome, slug: string): string {
  return home.kind === 'project' ? `project@${canonicalize(home.path, null)}:${slug}` : `personal:${slug}`;
}

/** A saved key is identified by service AND address (finding 3). */
export function savedKeyId(service: string, address: string): string {
  return `${service}|${address}`;
}

export function hashHtml(html: string): string {
  return createHash('sha256').update(html, 'utf8').digest('hex');
}

/** Everything one read of the file answers, so a page listing reads it once
 *  rather than once per page. */
export interface ConnectionsSnapshot {
  pages: Record<string, Record<string, PageApproval>>;
  keys: Record<string, PageKeyRecord>;
  openSites: Record<string, string[]>;
  folders: Record<string, Record<string, string>>;
  remembered: Record<string, Record<string, RememberedFile[]>>;
}

/** A snapshot with nothing in it. */
function emptySnapshot(): ConnectionsSnapshot {
  return { pages: {}, keys: {}, openSites: {}, folders: {}, remembered: {} };
}

export class PageConnectionsStore {
  private readonly file: string;

  // Public: plaid.ts's bank list is built from these two.
  constructor(readonly userDataDir: string, readonly secrets: SecretsStore) {
    this.file = path.join(userDataDir, CONNECTIONS_FILE);
  }

  // ── Reading ──────────────────────────────────────────────────────────────

  /** Throws ConnectionsUnreadableError on an unknown version. A damaged file is set aside and reads as
   *  empty: the person approves again rather than a page getting a guessed grant. */
  async read(): Promise<ConnectionsSnapshot> {
    let raw: string;
    try { raw = await fs.readFile(this.file, 'utf8'); }
    catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return emptySnapshot();
      throw e;
    }
    return parseFile(this.file, raw);
  }

  /** The approvals recorded for one page, or {} when it has none. */
  async approvalsFor(pageKey: string): Promise<Record<string, PageApproval>> {
    return (await this.read()).pages[pageKey] ?? {};
  }

  async savedKey(service: string, address: string): Promise<PageKeyRecord | null> {
    return (await this.read()).keys[savedKeyId(service, address)] ?? null;
  }

  /** The key itself, decrypted. Null when the ref is gone (a key deleted on
   *  another window) — never a thrown crypto error carrying secret bytes. */
  async keyValue(record: PageKeyRecord): Promise<string | null> {
    return this.secrets.get(record.secretRef);
  }

  // ── Writing ──────────────────────────────────────────────────────────────

  /** Throws a showable message when there is no keychain; the caller must then record no approval. */
  async saveKey(service: string, address: string, plaintext: string, placement: { in: 'header' | 'query'; param: string; scheme: 'bearer' | 'token' | 'none' }, parts?: ReadonlyArray<{ id: string; in: string; param?: string }>): Promise<PageKeyRecord> {
    const id = savedKeyId(service, address);
    // Reuse the existing ref when there is one, so replacing a key rotates it
    // in place and every page pointing at it keeps working.
    const existing = (await this.read()).keys[id];
    const secretRef = await this.secrets.set(plaintext, existing?.secretRef);
    const record: PageKeyRecord = { secretRef, in: placement.in, param: placement.param, scheme: placement.in === 'query' ? 'none' : placement.scheme };
    if (parts?.length) record.parts = parts.map((p) => ({ id: p.id, in: p.in, ...(p.param ? { param: p.param } : {}) }));
    await this.mutate((cur) => { cur.keys[id] = record; return true; });
    return record;
  }

  /** Record every connection the person just allowed, merged into whatever the
   *  page already had. */
  async recordApprovals(pageKey: string, approvals: Record<string, PageApproval>): Promise<void> {
    if (Object.keys(approvals).length === 0) return;
    await this.mutate((cur) => {
      cur.pages[pageKey] = { ...(cur.pages[pageKey] ?? {}), ...approvals };
      return true;
    });
  }

  /** Sites one page may open without asking. */
  async openSitesFor(pageKey: string): Promise<string[]> {
    return (await this.read()).openSites[pageKey] ?? [];
  }

  /** Remember a site for a page ("Don't ask again"). The host is cleaned the same
   *  way every reader cleans it; a page at the cap keeps its first sites. */
  async addOpenSite(pageKey: string, site: string): Promise<void> {
    const host = cleanSite(site);
    if (!host) return;
    await this.mutate((cur) => {
      const list = (cur.openSites ??= {})[pageKey] ?? [];
      if (list.includes(host) || list.length >= MAX_OPEN_SITES) return false;
      cur.openSites[pageKey] = [...list, host];
      return true;
    });
  }

  /** Forget a site for a page: its links ask again. */
  async removeOpenSite(pageKey: string, site: string): Promise<void> {
    const host = cleanSite(site);
    await this.mutate((cur) => {
      const list = cur.openSites?.[pageKey];
      if (!host || !list?.includes(host)) return false;
      const rest = list.filter((s) => s !== host);
      if (rest.length) cur.openSites![pageKey] = rest; else delete cur.openSites![pageKey];
      return true;
    });
  }

  /** A page's chosen folders and remembered files, by line (pages-finish step 2). */
  async filesFor(pageKey: string): Promise<{ folders: Record<string, string>; remembered: Record<string, RememberedFile[]> }> {
    const cur = await this.read();
    return { folders: { ...cur.folders[pageKey] }, remembered: { ...cur.remembered[pageKey] } };
  }

  /** Record (or change) the folder a folder-level files line reaches. */
  async setFolder(pageKey: string, connectionId: string, folder: string): Promise<void> {
    if (!isCleanAbsolute(folder)) throw new Error('That folder could not be recorded.');
    await this.mutate((cur) => { ((cur.folders ??= {})[pageKey] ??= {})[connectionId] = folder; return true; });
  }

  /** Remember a picked file for a remember-level line; answers its id. The same path
   *  twice keeps the first id; a full list keeps its first files. */
  async rememberFile(pageKey: string, connectionId: string, name: string, filePath: string): Promise<string | null> {
    if (!isCleanAbsolute(filePath)) return null;
    let id: string | null = null;
    await this.mutate((cur) => {
      const list = ((cur.remembered ??= {})[pageKey] ??= {})[connectionId] ??= [];
      const had = list.find((f) => f.path === filePath);
      if (had) { id = had.id; return false; }
      if (list.length >= MAX_REMEMBERED) return false;
      id = randomBytes(8).toString('hex');
      list.push({ id, name: cleanName(name), path: filePath });
      return true;
    });
    return id;
  }

  /** Forget one remembered file; the page must ask for it again. */
  async forgetFile(pageKey: string, connectionId: string, fileId: string): Promise<void> {
    await this.mutate((cur) => {
      const list = cur.remembered?.[pageKey]?.[connectionId];
      if (!list?.some((f) => f.id === fileId)) return false;
      cur.remembered![pageKey][connectionId] = list.filter((f) => f.id !== fileId);
      return true;
    });
  }

  /** Stop future use of one connection; the page asks again next time. */
  async removeApproval(pageKey: string, connectionId: string): Promise<void> {
    await this.mutate((cur) => {
      const page = cur.pages[pageKey];
      if (!page || !(connectionId in page)) return false;
      delete page[connectionId];
      if (Object.keys(page).length === 0) delete cur.pages[pageKey];
      // Removing a files line forgets its folder and its remembered files too: a later
      // yes starts from nothing, never from what was allowed before (step 2).
      delete cur.folders?.[pageKey]?.[connectionId];
      delete cur.remembered?.[pageKey]?.[connectionId];
      return true;
    });
  }

  /** Delete a saved key and every approval standing on it: a page left "connected" would make
   *  unauthenticated requests. */
  async deleteSavedKey(service: string, address: string): Promise<void> {
    const id = savedKeyId(service, address);
    const record = (await this.read()).keys[id];
    const prefix = `key|${service}|${address}|`;
    // A device approval carries its address beside the fingerprint, not in it.
    const devicePrefix = `device|${service}|`;
    const stoodOnThisKey = (a: PageApproval) =>
      a.fingerprint.startsWith(prefix) || (a.fingerprint.startsWith(devicePrefix) && a.address === address);
    await this.mutate((cur) => {
      let changed = false;
      if (cur.keys[id]) { delete cur.keys[id]; changed = true; }
      for (const [pageKey, page] of Object.entries(cur.pages)) {
        for (const [connId, approval] of Object.entries(page)) {
          if (!stoodOnThisKey(approval)) continue;
          delete page[connId];
          changed = true;
        }
        if (Object.keys(page).length === 0) delete cur.pages[pageKey];
      }
      return changed;
    });
    if (record) await this.secrets.delete(record.secretRef).catch(() => { /* the pointer is gone; an undeletable blob is inert */ });
  }

  /**
   * Drop approvals whose page is gone and keys (with their secrets) nothing uses. The caller passes the
   * live sets and only after a listing it trusts: an empty list can be a momentarily absent sync root,
   * and pruning against it would revoke every grant.
   */
  async prune(livePageKeys: ReadonlySet<string>, usedKeyIds: ReadonlySet<string>): Promise<void> {
    const orphanedRefs: string[] = [];
    await this.mutate((cur) => {
      let changed = false;
      for (const pageKey of Object.keys(cur.pages)) {
        if (livePageKeys.has(pageKey)) continue;
        delete cur.pages[pageKey];
        changed = true;
      }
      for (const map of [cur.openSites, cur.folders, cur.remembered]) {
        for (const pageKey of Object.keys(map ?? {})) {
          if (livePageKeys.has(pageKey)) continue;
          delete (map as Record<string, unknown>)[pageKey];
          changed = true;
        }
      }
      for (const [id, record] of Object.entries(cur.keys)) {
        if (usedKeyIds.has(id)) continue;
        delete cur.keys[id];
        orphanedRefs.push(record.secretRef);
        changed = true;
      }
      return changed;
    });
    for (const ref of orphanedRefs) await this.secrets.delete(ref).catch(() => { /* inert without its pointer */ });
  }

  /** Read-modify-write under the cross-process lock. `mutate` returning false skips the write. */
  private async mutate(mutate: (cur: ConnectionsFile) => boolean): Promise<void> {
    let refused: string | null = null;
    const ok = await mutateFileUnderLock(this.file, (onDisk) => {
      let cur: ConnectionsFile;
      try { cur = onDisk === null ? toFile(emptySnapshot()) : toFile(parseFile(this.file, onDisk)); }
      catch (e) { if (!(e instanceof ConnectionsUnreadableError)) throw e; refused = e.message; return null; }
      return mutate(cur) ? JSON.stringify(cur, null, 2) : null;
    });
    if (refused) throw new ConnectionsUnreadableError(refused);
    if (!ok) throw new Error('The saved page connections file is busy; try again in a moment.');
  }
}

function toFile(snapshot: ConnectionsSnapshot): ConnectionsFile {
  return { version: VERSION, pages: snapshot.pages, keys: snapshot.keys, openSites: snapshot.openSites, folders: snapshot.folders, remembered: snapshot.remembered };
}

/** One parser, shared by read() and mutate(), so their tolerance cannot drift. */
function parseFile(file: string, raw: string): ConnectionsSnapshot {
  const parsed = parseStoreText(file, raw);
  if (!parsed) return emptySnapshot();
  const o = parsed as Partial<ConnectionsFile>;
  if (o.version !== VERSION) throw new ConnectionsUnreadableError(UNKNOWN_VERSION_MESSAGE);
  return { pages: cleanPages(o.pages), keys: cleanKeys(o.keys), openSites: cleanOpenSites(o.openSites), folders: cleanFolders(o.folders), remembered: cleanRemembered(o.remembered) };
}

/** A remembered site: a hostname, lower case, no trailing dot, plain characters.
 *  Re-checked on every read, so a hand-edited file cannot store anything else. */
function cleanSite(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const host = raw.trim().replace(/\.$/, '').toLowerCase();
  return host.length > 0 && host.length <= 253 && /^[a-z0-9.-]+$/.test(host) && !host.startsWith('.') ? host : null;
}

/** An absolute path in the app's canonical spelling (forward slashes, no `..`).
 *  Anything else in the file is dropped on read: a hand-edited file must not widen
 *  what a page reaches. */
function isCleanAbsolute(p: unknown): p is string {
  return typeof p === 'string' && p.length > 0 && p.length <= 4096 && (p.startsWith('/') || /^[a-z]:\//i.test(p))
    && !p.split('/').some((seg) => seg === '..' || seg === '.') && !p.includes('\0');
}

/** A file's display name: one line, at most 255 characters. */
function cleanName(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/[\r\n]/g, ' ').slice(0, 255) : '';
}

function cleanFolders(raw: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [pageKey, lines] of Object.entries(raw as Record<string, unknown>)) {
    if (!lines || typeof lines !== 'object') continue;
    const kept: Record<string, string> = {};
    for (const [id, folder] of Object.entries(lines as Record<string, unknown>)) if (isCleanAbsolute(folder)) kept[id] = folder;
    if (Object.keys(kept).length) out[pageKey] = kept;
  }
  return out;
}

function cleanRemembered(raw: unknown): Record<string, Record<string, RememberedFile[]>> {
  const out: Record<string, Record<string, RememberedFile[]>> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [pageKey, lines] of Object.entries(raw as Record<string, unknown>)) {
    if (!lines || typeof lines !== 'object') continue;
    const kept: Record<string, RememberedFile[]> = {};
    for (const [id, list] of Object.entries(lines as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const files = list.filter((f): f is RememberedFile => !!f && typeof f.id === 'string' && /^[0-9a-f]{16}$/.test(f.id) && isCleanAbsolute(f.path))
        .map((f) => ({ id: f.id, name: cleanName(f.name), path: f.path })).slice(0, MAX_REMEMBERED);
      if (files.length) kept[id] = files;
    }
    if (Object.keys(kept).length) out[pageKey] = kept;
  }
  return out;
}

function cleanOpenSites(raw: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [pageKey, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const kept = [...new Set(list.map(cleanSite).filter((s): s is string => !!s))].slice(0, MAX_OPEN_SITES);
    if (kept.length) out[pageKey] = kept;
  }
  return out;
}

function cleanPages(raw: unknown): Record<string, Record<string, PageApproval>> {
  const out: Record<string, Record<string, PageApproval>> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [pageKey, page] of Object.entries(raw as Record<string, unknown>)) {
    if (!page || typeof page !== 'object') continue;
    const kept: Record<string, PageApproval> = {};
    for (const [connId, entry] of Object.entries(page as Record<string, unknown>)) {
      const e = entry as Partial<PageApproval> | null;
      if (!e || typeof e.fingerprint !== 'string' || !e.fingerprint) continue;
      kept[connId] = {
        fingerprint: e.fingerprint,
        approvedAt: typeof e.approvedAt === 'string' ? e.approvedAt : '',
        htmlHash: typeof e.htmlHash === 'string' ? e.htmlHash : '',
      };
      // Re-checked on every read: a hand-edited file must not be able to turn
      // a device approval into one for a website.
      const address = cleanDeviceAddress(e.address);
      if (address) kept[connId].address = address;
      // A 64-character hex digest or nothing: anything else reads as "no hash", i.e. not approved.
      if (typeof e.programHash === 'string' && /^[0-9a-f]{64}$/.test(e.programHash)) kept[connId].programHash = e.programHash;
    }
    if (Object.keys(kept).length) out[pageKey] = kept;
  }
  return out;
}

function cleanKeys(raw: unknown): Record<string, PageKeyRecord> {
  const out: Record<string, PageKeyRecord> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    const e = entry as Partial<PageKeyRecord> | null;
    if (!e || typeof e.secretRef !== 'string' || !e.secretRef || typeof e.param !== 'string' || !e.param) continue;
    // A record from before schemes existed sent the bare value, so it stays 'none', not Bearer.
    const scheme = e.scheme === 'bearer' || e.scheme === 'token' ? e.scheme : 'none';
    out[id] = { secretRef: e.secretRef, in: e.in === 'query' ? 'query' : 'header', param: e.param, scheme: e.in === 'query' ? 'none' : scheme };
    // A parts layout of plain words only; anything odd reads as no layout, which
    // no recipe line will then use (it asks for the sign-in again).
    if (Array.isArray(e.parts)) {
      const parts = e.parts.filter((p): p is { id: string; in: string; param?: string } =>
        !!p && typeof p.id === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(p.id) && typeof p.in === 'string' && /^[a-z-]{1,20}$/.test(p.in)
        && (p.param === undefined || (typeof p.param === 'string' && /^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(p.param))));
      if (parts.length === e.parts.length && parts.length) out[id].parts = parts.map((p) => ({ id: p.id, in: p.in, ...(p.param ? { param: p.param } : {}) }));
    }
  }
  return out;
}

/** `service|address` split back apart for the Settings list. */
export function splitSavedKeyId(id: string): { service: string; address: string } | null {
  const i = id.lastIndexOf('|');
  if (i <= 0 || i === id.length - 1) return null;
  return { service: id.slice(0, i), address: id.slice(i + 1) };
}
