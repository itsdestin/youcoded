// Inspect: look at a shared page BEFORE anything is added (pages sharing task 8, design 3.6).
//
// Fetch (never executes anything), validate with the same code every carrier uses, then describe what the
// page would connect to. Nothing is written to the library here; `add` (task 9) does that from the staged
// package held by the inspect id.
//
// Safety shape:
//  - A request NEVER carries a file path (a crafted call from a phone could otherwise make the computer read
//    and describe any file). A file arrives as an opaque token minted by main's own Open dialog, or as bytes.
//  - A link is parsed strictly to gist.github.com / api.github.com/gists, fetched anonymously (the recipient
//    needs no account), and only gist content hosts are ever fetched, with redirects refused.
//  - The package's declared content id is recomputed from the bytes; a listing's is also compared to the catalog's.
import crypto from 'node:crypto';
import { parsePackage, PackageError, ID_RE, type ValidatedPackage } from './package-format';
import { parseConnections } from '../page-connections';
import type { PageConnection } from '../../../shared/pages-types';
import { readGistPackage, GistError, type GistDeps } from './carrier-gist';

export type InspectErrorCode =
  | 'BAD_REQUEST' | 'LINK_BAD' | 'LINK_GONE' | 'LINK_OFFLINE' | 'RATE_LIMITED' | 'REVISION_CHANGED'
  | 'NEEDS_NEWER_APP' | 'TOO_BIG' | 'NOT_A_PAGE' | 'HASH_MISMATCH' | 'FILE_TOKEN_UNKNOWN' | 'LISTING_UNKNOWN';
export class InspectError extends Error {
  constructor(readonly code: InspectErrorCode, message: string, readonly packageCode?: string) { super(message); this.name = 'InspectError'; }
}

// ---- the link ------------------------------------------------------------------------------------------

const GIST_PAGE_RE = /^https:\/\/gist\.github\.com\/([A-Za-z0-9-]{1,39})\/([0-9a-f]{20,40})$/;
const GIST_API_RE = /^https:\/\/api\.github\.com\/gists\/([0-9a-f]{20,40})$/;

/** Strict parse of a pasted link. Anything else is LINK_BAD ("That doesn't look like a shared page link"). */
export function parseGistLink(raw: unknown): { gistId: string; owner: string | null } {
  if (typeof raw !== 'string') throw new InspectError('LINK_BAD', 'not a link');
  const text = raw.trim();
  const page = GIST_PAGE_RE.exec(text);
  if (page) return { owner: page[1], gistId: page[2] };
  const api = GIST_API_RE.exec(text);
  if (api) return { owner: null, gistId: api[1] };
  throw new InspectError('LINK_BAD', 'not a shared page link');
}

/** A raw fetcher that only ever talks to the allowed hosts, refuses redirects, and stops reading at a cap. */
export function makeRawFetcher(fetchFn: typeof fetch, allowedHosts: readonly string[], maxBytes = 9 * 1024 * 1024) {
  // Returns the text AND the exact bytes: a gist chunk is text, but a marketplace package.page is binary gzip.
  // WHY a per-call cap: a marketplace package.page can be about 20 MB of gzip, far over the 9 MB default that suits
  // small files (review 1, finding 10b); the caller that knows its file's real limit says so.
  // WHY headers / timeoutMs / etag (task 22): the marketplace list asks with If-None-Match, must not hang, and keeps the answer's ETag.
  return async (url: string, opts?: { maxBytes?: number; headers?: Record<string, string>; timeoutMs?: number }): Promise<{ status: number; text: string; bytes: Buffer; etag?: string }> => {
    const cap = opts?.maxBytes ?? maxBytes;
    let u: URL;
    try { u = new URL(url); } catch { throw new Error('bad url'); }
    if (u.protocol !== 'https:' || !allowedHosts.includes(u.hostname)) throw new Error('host not allowed');
    // WHY redirect:'error': a redirect could hand the app to any other host.
    const res = await fetchFn(u.toString(), { redirect: 'error', headers: { 'User-Agent': 'YouCoded', ...(opts?.headers ?? {}) }, ...(opts?.timeoutMs ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {}) });
    const etag = res.headers?.get?.('etag') ?? undefined;
    // WHY look at the declared length first: refuse an oversized body before reading a byte of it.
    const declared = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > cap) { try { await res.body?.cancel(); } catch { /* benign: already closing */ } throw new Error('response too large'); }
    const reader = res.body?.getReader();
    if (!reader) { const b = Buffer.from(await res.arrayBuffer()); if (b.length > cap) throw new Error('response too large'); return { status: res.status, text: b.toString('utf8'), bytes: b, ...(etag ? { etag } : {}) }; }
    const parts: Uint8Array[] = []; let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      // WHY stop while reading: a huge response must not be pulled into memory before the size check.
      if (n > cap) { await reader.cancel(); throw new Error('response too large'); }
      parts.push(value);
    }
    const all = Buffer.concat(parts);
    return { status: res.status, text: all.toString('utf8'), bytes: all, ...(etag ? { etag } : {}) };
  };
}

// ---- file tokens and staged inspections --------------------------------------------------------------

/** Opaque, door-bound, short-lived handles. Used for both file tokens (Open dialog / phone upload) and inspect ids. */
export class CapabilityStore<T> {
  private items = new Map<string, { owner: string; value: T; expires: number }>();
  constructor(private readonly ttlMs: number, private readonly now: () => number = Date.now, private readonly max = 32) {}
  issue(owner: string, value: T): string {
    this.sweep();
    if (this.items.size >= this.max) {
      const oldest = [...this.items.entries()].sort((a, b) => a[1].expires - b[1].expires)[0];
      if (oldest) this.items.delete(oldest[0]);
    }
    const token = crypto.randomBytes(16).toString('hex');
    this.items.set(token, { owner, value, expires: this.now() + this.ttlMs });
    return token;
  }
  /** Reads without removing. The owner must be the door that was given the token. */
  get(token: string, owner: string): T | null {
    this.sweep();
    const it = this.items.get(token);
    return it && it.owner === owner ? it.value : null;
  }
  take(token: string, owner: string): T | null { const v = this.get(token, owner); if (v !== null) this.items.delete(token); return v; }
  drop(token: string): void { this.items.delete(token); }
  clear(): void { this.items.clear(); }
  private sweep() { const t = this.now(); for (const [k, v] of this.items) if (v.expires <= t) this.items.delete(k); }
}

// ---- the request ------------------------------------------------------------------------------------

/** The same ceiling an upload has: above the 20 MB a package may hold. */
const MAX_INSPECT_BYTES = 25 * 1024 * 1024;

export type InspectSource =
  | { link: string } | { fileToken: string } | { bytes: Uint8Array } | { listingId: string };

/** Exactly one of link / fileToken / bytes / listingId, and no other key at all (so never a `path`). */
export function validateSource(raw: unknown): InspectSource {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InspectError('BAD_REQUEST', 'bad request');
  const keys = Object.keys(raw);
  const allowed = ['link', 'fileToken', 'bytes', 'listingId'];
  if (keys.length !== 1 || !allowed.includes(keys[0])) throw new InspectError('BAD_REQUEST', 'bad request');
  const o = raw as Record<string, unknown>;
  const k = keys[0];
  if (k === 'bytes') { if (!(o.bytes instanceof Uint8Array) || o.bytes.length > MAX_INSPECT_BYTES) throw new InspectError('BAD_REQUEST', 'bad request'); } // WHY the size (code review, finding 15): the parser caps what it inflates, but nothing capped what a window could hand it
  else if (typeof o[k] !== 'string' || !(o[k] as string)) throw new InspectError('BAD_REQUEST', 'bad request');
  return raw as InspectSource;
}

/** A listing's package.page is gzip of up to 20 MB of content: the 9 MB default cap would make a legitimate large page
 *  impossible to install (review 1, finding 10b). 40 MB leaves room without being unbounded. */
export const LISTING_MAX_BYTES = 40 * 1024 * 1024;

/**
 * The raw URL of a listing's package, built only from parts that match their expected shape.
 * WHY (review 1, finding 10a): the host check passes for ANY path on raw.githubusercontent.com, and URL() normalises
 * "../", so a crafted row id or commit could point into another repository. The catalog hash check would catch
 * wrong bytes only if the catalog row itself were honest.
 */
export function listingPackageUrl(row: { id: string; sourceCommit: string }): string {
  if (!/^[0-9a-f]{40}$/.test(String(row.sourceCommit)) || !ID_RE.test(String(row.id))) throw new InspectError('LISTING_UNKNOWN', 'This page is not in the marketplace.');
  return `https://raw.githubusercontent.com/itsdestin/wecoded-marketplace/${row.sourceCommit}/pages/${row.id}/package.page`;
}

/** A marketplace row for a page, as the catalog's pages source will list it. */
export interface ListingRow { id: string; contentId: string; sourceCommit: string; owner: string; fileHashes: Record<string, string> }

export interface InspectDeps {
  gist: GistDeps;
  /** Plain raw GET for listings (raw.githubusercontent.com only; see makeRawFetcher). Bytes, not text: a package is binary. */
  fetchRaw: (url: string, opts?: { maxBytes?: number }) => Promise<{ status: number; bytes: Buffer }>;
  fileTokens: CapabilityStore<Buffer>;
  inspections: CapabilityStore<StagedInspection>;
  lookupListing: (id: string) => Promise<ListingRow | null>;
  /** The page already in the library with this package id, if any. */
  findByPackageId: (packageId: string) => Promise<{ pageId: string; contentId: string; displayVersion?: number } | null>;
  appVersion: string;
}

export interface StagedInspection {
  validated: ValidatedPackage;
  /** The package exactly as received: kept as the pristine base for later updates (page-bases). */
  bytes: Buffer;
  source: { kind: 'gist'; id: string; owner: string } | { kind: 'catalog'; id: string } | { kind: 'file' } | { kind: 'plugin'; pluginId: string; part: string };
  author: string | null;
}

export interface InspectResult {
  inspectId: string;
  name: string; description: string; version: number;
  notReviewed: true;
  /** From GitHub (gist owner, PR author), never from the package; null for a file. */
  author: string | null;
  connects: PageConnection[];
  programs: Array<{ id: string; file: string }>;
  automations: Array<{ name: string }>;
  minApp: string;
  packageId: string;
  contentId: string;
  hasStarterData: boolean;
  existing?: { pageId: string; relation: 'same-content' | 'older' | 'newer' | 'different' };
}

function mapGist(e: unknown): never {
  if (e instanceof GistError) {
    const code = e.code === 'NO_GITHUB' || e.code === 'PUBLISH_FAILED' ? 'LINK_OFFLINE' : e.code;
    throw new InspectError(code as InspectErrorCode, e.message);
  }
  throw new InspectError('LINK_OFFLINE', 'GitHub could not be reached.');
}

const sha256Hex = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');

export async function inspect(deps: InspectDeps, rawSource: unknown, owner: string): Promise<InspectResult> {
  const source = validateSource(rawSource);
  let bytes: Buffer;
  let staged: StagedInspection['source'];
  let author: string | null = null;
  let expectedContentId: string | null = null;
  let manifestContentId: string | undefined;

  if ('link' in source) {
    const { gistId } = parseGistLink(source.link);
    try {
      const got = await readGistPackage(deps.gist, gistId);
      bytes = got.bytes; author = got.owner || null; manifestContentId = got.contentId;
      staged = { kind: 'gist', id: gistId, owner: got.owner };
    } catch (e) { mapGist(e); }
  } else if ('fileToken' in source) {
    // The token came from main's own Open dialog (or a phone's upload channel), bound to this door.
    const b = deps.fileTokens.take(source.fileToken, owner);
    if (!b) throw new InspectError('FILE_TOKEN_UNKNOWN', 'That file is no longer available. Choose it again.');
    bytes = b; staged = { kind: 'file' };
  } else if ('bytes' in source) {
    bytes = Buffer.from(source.bytes); staged = { kind: 'file' };
  } else {
    const row = await deps.lookupListing(source.listingId);
    if (!row) throw new InspectError('LISTING_UNKNOWN', 'This page is not in the marketplace.');
    let r: { status: number; bytes: Buffer };
    const url = listingPackageUrl(row);
    try { r = await deps.fetchRaw(url, { maxBytes: LISTING_MAX_BYTES }); }
    catch (e) {
      // The fetcher stops reading at the cap and says so: that is "too big", not "could not be reached".
      if (/too large/i.test(String((e as Error)?.message))) throw new InspectError('TOO_BIG', 'This is larger than a page can be.');
      throw new InspectError('LINK_OFFLINE', 'The marketplace could not be reached.');
    }
    if (r.status === 404) throw new InspectError('LINK_GONE', 'This page is no longer shared.');
    if (r.status !== 200) throw new InspectError('LINK_OFFLINE', 'The marketplace could not be reached.');
    bytes = r.bytes;
    // Per-file hash from the catalog row, then (below) the whole against the row's content id.
    if (sha256Hex(bytes) !== row.fileHashes['package.page']) throw new InspectError('HASH_MISMATCH', 'The page does not match what the marketplace listed.');
    author = row.owner; staged = { kind: 'catalog', id: row.id }; expectedContentId = row.contentId;
  }

  let validated: ValidatedPackage;
  try { validated = parsePackage(bytes, { appVersion: deps.appVersion }); }
  catch (e) {
    if (e instanceof PackageError) {
      if (e.code === 'NEEDS_NEWER_APP') throw new InspectError('NEEDS_NEWER_APP', 'This page needs a newer YouCoded.', e.code);
      if (e.code === 'TOO_BIG' || e.code === 'TOO_MANY_FILES' || e.code === 'HTML_TOO_BIG') throw new InspectError('TOO_BIG', 'This is larger than a page can be.', e.code);
      throw new InspectError('NOT_A_PAGE', 'This is not a page YouCoded can open.', e.code);
    }
    throw e;
  }
  // WHY: the gist's manifest names the content id it was published with. A package that disagrees means the read
  // landed on a mix or the gist lies; one more read settles the first, and a second mismatch is "not a page".
  if (manifestContentId && validated.contentId !== manifestContentId && 'link' in source) {
    const again = await readGistPackage(deps.gist, parseGistLink(source.link).gistId).catch((e) => mapGist(e));
    let v2: ValidatedPackage | null = null;
    try { v2 = parsePackage(again.bytes, { appVersion: deps.appVersion }); } catch { /* benign: judged just below */ }
    if (!v2 || !again.contentId || v2.contentId !== again.contentId) throw new InspectError('NOT_A_PAGE', 'This is not a page YouCoded can open.');
    bytes = again.bytes; validated = v2;
  }
  if (expectedContentId && validated.contentId !== expectedContentId) throw new InspectError('HASH_MISMATCH', 'The page does not match what the marketplace listed.');

  const connections = parseConnections(validated.pageJson.connections);
  const autos = Array.isArray(validated.pageJson.suggestedAutomations) ? validated.pageJson.suggestedAutomations : [];
  const existingRow = await deps.findByPackageId(validated.pkg.id);
  let existing: InspectResult['existing'];
  if (existingRow) {
    const relation = existingRow.contentId === validated.contentId ? 'same-content'
      : existingRow.displayVersion === undefined ? 'different'
      : validated.pkg.version > existingRow.displayVersion ? 'newer'
      : validated.pkg.version < existingRow.displayVersion ? 'older' : 'different';
    existing = { pageId: existingRow.pageId, relation };
  }
  const inspectId = deps.inspections.issue(owner, { validated, bytes, source: staged, author });
  return {
    inspectId, name: validated.pkg.name, description: validated.pkg.description ?? '', version: validated.pkg.version,
    notReviewed: true, author,
    connects: connections.filter((c) => c.kind !== 'program'),
    programs: connections.filter((c): c is Extract<PageConnection, { kind: 'program' }> => c.kind === 'program').map((c) => ({ id: c.id, file: c.file })),
    automations: autos.filter((a): a is { name: string } => !!a && typeof (a as { name?: unknown }).name === 'string').map((a) => ({ name: a.name.slice(0, 80) })),
    minApp: validated.pkg.minApp ?? '1.0.0', packageId: validated.pkg.id, contentId: validated.contentId,
    hasStarterData: validated.pkg.starterData !== undefined,
    ...(existing ? { existing } : {}),
  };
}
