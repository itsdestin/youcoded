// wall-registry.ts — the documents the app serves to untrusted frames (pages sharing task 18, design 4.2).
//
// WHY it exists: a page, or an HTML file's preview, used to be an `<iframe srcdoc>` that inherited the app's own policy
// and shared its renderer. Served from this registry under the `ycwall:` scheme (wall-protocol.ts) each document gets an
// origin of its own, its own headers, and a name nobody can guess.
//
// A token is 128 random bits, per open, and a capability: whoever holds it can fetch THAT document, nothing else. Two
// live tokens never serve each other's bytes. Unknown, closed, expired and wrong-path requests all answer the SAME 404,
// header for header, so probing tells an attacker nothing. A token is bound to the window that opened it, so one window
// cannot close (or learn about) another's.
import crypto from 'node:crypto';
import type { WallKind } from '../../shared/wall-types';
import { WALL_POLICIES, WALL_TOTAL_LIMITS, type WallPolicy } from './wall-policy';

export const WALL_SCHEME = 'ycwall';

interface Entry { bytes: Buffer; kind: WallKind; ownerKey: string; policy: WallPolicy; opened: number; fetched: boolean; peer?: string }

/** Who is asking, for the http transport (task 20). Both parts are optional so the `ycwall:` handler's plain call is unchanged. */
interface WallAsker {
  /** Serve only a token whose owner key starts with this (the http listener passes 'client:' so it can never hand out a computer window's document). */
  ownerPrefix?: string;
  /** The network address the request came from; checked against the address the opener was on, when the opener recorded one. */
  peer?: string;
}

type WallOpenResult =
  | { ok: true; token: string; url: string }
  | { ok: false; code: 'TOO_BIG' | 'TOO_MANY' | 'BAD_REQUEST'; message: string };

interface WallServed { status: number; headers: Record<string, string>; body: Buffer | string }

export interface WallRegistry {
  open(req: { kind: WallKind; document: string; ownerKey: string; peer?: string }): WallOpenResult;
  /** Closes one token, only if `ownerKey` opened it (when given). True when something was closed. */
  close(token: string, ownerKey?: string): boolean;
  /** Closes every token a window opened (window destroyed, reloaded, crashed). */
  closeOwner(ownerKey: string): number;
  /** What the `ycwall:` handler answers for this token and path. */
  serve(token: string, path?: string, asker?: WallAsker): WallServed;
  liveCount(ownerKey?: string): number;
}

export interface WallRegistryDeps {
  now?: () => number;
  /** Test seam: 128 bits as 32 lowercase hex characters. WHY hex lowercase: a standard scheme lowercases hostnames, and the token is the hostname. */
  newToken?: () => string;
  policies?: Readonly<Record<WallKind, WallPolicy>>;
  /** Test seam: the ceiling for every owner together. */
  limits?: { maxLive: number; maxBytes: number };
}

export function createWallRegistry(deps: WallRegistryDeps = {}): WallRegistry {
  const now = deps.now ?? Date.now;
  const newToken = deps.newToken ?? (() => crypto.randomBytes(16).toString('hex'));
  const policies = deps.policies ?? WALL_POLICIES;
  const limits = deps.limits ?? WALL_TOTAL_LIMITS;
  const docs = new Map<string, Entry>();

  /** Drops documents that were never fetched within their time. Lazy: runs on every open and serve, so no timer keeps the app alive. */
  const sweep = (): void => {
    const t = now();
    for (const [token, e] of docs) if (!e.fetched && t - e.opened > e.policy.unfetchedTtlMs) docs.delete(token);
  };

  // WHY identical for every kind of miss: a different status or header for "closed" vs "never existed" would let a probe tell them apart.
  const notFound = (): WallServed => ({ status: 404, headers: { ...WALL_POLICIES.page.headers, 'Content-Type': 'text/plain; charset=utf-8' }, body: 'not found' });

  return {
    open({ kind, document, ownerKey, peer }) {
      const policy = policies[kind];
      if (!policy || typeof document !== 'string' || !ownerKey) return { ok: false, code: 'BAD_REQUEST', message: 'The document could not be opened.' };
      const bytes = Buffer.from(document, 'utf8');
      if (bytes.length > policy.maxBytes) return { ok: false, code: 'TOO_BIG', message: 'This page is too large to open.' };
      sweep();
      if ([...docs.values()].filter((e) => e.ownerKey === ownerKey).length >= policy.maxLivePerOwner) return { ok: false, code: 'TOO_MANY', message: 'Too many pages are open in this window.' };
      // WHY a ceiling for everyone together (review 3, finding 7): the per-owner cap alone lets several phones each hold its full share.
      if (docs.size >= limits.maxLive) return { ok: false, code: 'TOO_MANY', message: 'Too many pages are open in this window.' };
      let held = 0;
      for (const e of docs.values()) held += e.bytes.length;
      if (held + bytes.length > limits.maxBytes) return { ok: false, code: 'TOO_BIG', message: 'This page is too large to open.' };
      let token = newToken();
      while (docs.has(token)) token = newToken();
      docs.set(token, { bytes, kind, ownerKey, policy, opened: now(), fetched: false, peer });
      return { ok: true, token, url: `${WALL_SCHEME}://${token}/` };
    },
    close(token, ownerKey) {
      const e = docs.get(token);
      if (!e || (ownerKey !== undefined && e.ownerKey !== ownerKey)) return false;
      docs.delete(token);
      return true;
    },
    closeOwner(ownerKey) {
      let n = 0;
      for (const [token, e] of docs) if (e.ownerKey === ownerKey) { docs.delete(token); n++; }
      return n;
    },
    serve(token, path = '/', asker) {
      sweep();
      const e = docs.get(token);
      // The document is the whole site: any other path (a favicon request, a probe) is a miss, and does not use up a fetch.
      if (!e || path !== '/') return notFound();
      // WHY these two extra misses (task 20): a network listener must not serve a computer window's document, and a token
      // that leaked to another device on the tailnet is useless there because it is bound to the opener's address. Both
      // answer the same 404 as an unknown token, so a probe learns nothing.
      if (asker?.ownerPrefix && !e.ownerKey.startsWith(asker.ownerPrefix)) return notFound();
      // WHY `!e.peer` is a miss too (review 3, finding 6): a document opened with no recorded address would otherwise be served to ANY device that learned
      // the token. The network listener is the only caller that passes `asker`, and a document it serves must have been bound to someone.
      if (asker && (!e.peer || !samePeer(e.peer, asker.peer))) return notFound();
      if (e.fetched && !e.policy.refetchWhileOpen) return notFound();
      e.fetched = true;
      return {
        status: 200,
        headers: { ...e.policy.headers, 'Content-Security-Policy': e.policy.csp, 'Content-Type': 'text/html; charset=utf-8' },
        body: e.bytes,
      };
    },
    liveCount(ownerKey) {
      sweep();
      return ownerKey === undefined ? docs.size : [...docs.values()].filter((e) => e.ownerKey === ownerKey).length;
    },
  };
}

/** An IPv4 address may arrive as ::ffff:100.1.2.3; compare without that prefix. */
const stripV4Mapping = (a: string): string => a.replace(/^::ffff:/i, '').toLowerCase();
function samePeer(a: string, b: string | undefined): boolean { return !!b && stripV4Mapping(a) === stripV4Mapping(b); }

let shared: WallRegistry | null = null;
/** The one registry of this process: the `ycwall:` handler and the wall:* channels both use it. */
export function getWallRegistry(): WallRegistry { return (shared ??= createWallRegistry()); }
