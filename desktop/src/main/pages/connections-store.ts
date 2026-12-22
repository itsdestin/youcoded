// What the person allowed a page to reach, and which saved key it uses, in
// <userData>/page-connections.json: per install, never synced (a key is machine-bound ciphertext).
// Only pointers live here; key values are in SecretsStore. A key is keyed by service AND address, so a
// second page cannot point your key at its own collector; a project page by its canonical path, so two
// clones named alike share no grant; an unknown `version` refuses everything.
// Freshness stays in memory (pages-service.ts), off this write path.
import { createHash } from 'node:crypto';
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
}

interface ConnectionsFile {
  version: number;
  pages: Record<string, Record<string, PageApproval>>;
  keys: Record<string, PageKeyRecord>;
}

export const UNKNOWN_VERSION_MESSAGE =
  'The saved page connections on this computer were written by a newer version of YouCoded, so they cannot be read here. Nothing was changed.';

/** The file cannot be honoured as written; the caller shows the message. */
export class ConnectionsUnreadableError extends Error {}

const EMPTY: ConnectionsFile = { version: VERSION, pages: {}, keys: {} };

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
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { pages: {}, keys: {} };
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
  async saveKey(service: string, address: string, plaintext: string, placement: { in: 'header' | 'query'; param: string; scheme: 'bearer' | 'token' | 'none' }): Promise<PageKeyRecord> {
    const id = savedKeyId(service, address);
    // Reuse the existing ref when there is one, so replacing a key rotates it
    // in place and every page pointing at it keeps working.
    const existing = (await this.read()).keys[id];
    const secretRef = await this.secrets.set(plaintext, existing?.secretRef);
    const record: PageKeyRecord = { secretRef, in: placement.in, param: placement.param, scheme: placement.in === 'query' ? 'none' : placement.scheme };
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

  /** Stop future use of one connection; the page asks again next time. */
  async removeApproval(pageKey: string, connectionId: string): Promise<void> {
    await this.mutate((cur) => {
      const page = cur.pages[pageKey];
      if (!page || !(connectionId in page)) return false;
      delete page[connectionId];
      if (Object.keys(page).length === 0) delete cur.pages[pageKey];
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
      try { cur = onDisk === null ? { version: VERSION, pages: {}, keys: {} } : toFile(parseFile(this.file, onDisk)); }
      catch (e) { if (!(e instanceof ConnectionsUnreadableError)) throw e; refused = e.message; return null; }
      return mutate(cur) ? JSON.stringify(cur, null, 2) : null;
    });
    if (refused) throw new ConnectionsUnreadableError(refused);
    if (!ok) throw new Error('The saved page connections file is busy; try again in a moment.');
  }
}

function toFile(snapshot: ConnectionsSnapshot): ConnectionsFile {
  return { version: VERSION, pages: snapshot.pages, keys: snapshot.keys };
}

/** One parser, shared by read() and mutate(), so their tolerance cannot drift. */
function parseFile(file: string, raw: string): ConnectionsSnapshot {
  const parsed = parseStoreText(file, raw);
  if (!parsed) return { pages: {}, keys: {} };
  const o = parsed as Partial<ConnectionsFile>;
  if (o.version !== VERSION) throw new ConnectionsUnreadableError(UNKNOWN_VERSION_MESSAGE);
  return { pages: cleanPages(o.pages), keys: cleanKeys(o.keys) };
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
  }
  return out;
}

/** `service|address` split back apart for the Settings list. */
export function splitSavedKeyId(id: string): { service: string; address: string } | null {
  const i = id.lastIndexOf('|');
  if (i <= 0 || i === id.length - 1) return null;
  return { service: id.slice(0, i), address: id.slice(i + 1) };
}
