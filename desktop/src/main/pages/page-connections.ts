// What a page says it wants to reach, and what the app recorded about it.
//   1. Anything not listed and approved is blocked: parsing drops what it cannot vouch for, and a list
//      that contradicts itself is dropped whole.
//   2. "The whole internet" is never combined with a key or sign-in on one page, which could read
//      private information and send it anywhere.
// An approval is recorded against a fingerprint: widening access or changing the address asks again.
import type { KeyScheme, PageAccess, PageChatScope, PageConnection, VideoProfile } from '../../shared/pages-types';
import { PLAID_SERVICE, plaidAddress } from '../../shared/pages-types';
import { cleanDeviceAddress, urlMatchesDevice } from '../../shared/page-device-address';

/** A header by default: a key in a query string lands in the service's access logs. */
const DEFAULT_KEY_PLACEMENT = { in: 'header', param: 'authorization', scheme: 'bearer' } as const;

export interface KeyPlacement { in: 'header' | 'query'; param: string; scheme: KeyScheme; }

/** Where this connection wants its key. The default is `Authorization: Bearer <key>`: most services
 *  reject a bare key there. */
export function keyPlacement(c: PageConnection): KeyPlacement {
  if (c.kind !== 'key' && c.kind !== 'device') return { ...DEFAULT_KEY_PLACEMENT };
  const inQuery = !!c.keyParam && c.keyIn === 'query';
  const param = c.keyParam ?? DEFAULT_KEY_PLACEMENT.param;
  // A query parameter never carries a word; a header takes the author's word,
  // else "Bearer" for Authorization and nothing for any other header.
  const scheme: KeyScheme = inQuery ? 'none' : (c.keyScheme ?? (param === 'authorization' ? 'bearer' : 'none'));
  return { in: inQuery ? 'query' : 'header', param, scheme };
}

/** The saved key a connection stands on, as service + address, or null for a
 *  kind that holds no pasted key. One place, so approval, the settings list,
 *  pruning and deletion agree on which connections own a key. */
export function savedKeyTarget(c: PageConnection): { service: string; address: string } | null {
  if (c.kind === 'key') return { service: c.service, address: c.address };
  if (c.kind === 'device') return c.needsKey ? { service: c.service, address: c.address } : null;
  if (c.kind === 'plaid') return { service: PLAID_SERVICE, address: plaidAddress(c.environment) };
  return null;
}

/** The header value for a key under a scheme. */
export function applyScheme(scheme: KeyScheme, key: string): string {
  return scheme === 'bearer' ? `Bearer ${key}` : scheme === 'token' ? `token ${key}` : key;
}

/** Caps. A manifest is written by an assistant or a stranger, so every string
 *  is bounded before it reaches a screen or a request. */
const MAX_CONNECTIONS = 8;
const MAX_SERVICE = 40;
const MAX_ADDRESS = 253;   // the longest legal hostname
const MAX_STEPS = 6;
const MAX_STEP = 200;

/** A bare hostname: no scheme, port, path, wildcard, userinfo or space. Lower
 *  case is not required of the author but is what we store and compare. */
function cleanAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // `host.` and `host` are one host to DNS but two strings.
  const host = raw.trim().replace(/\.$/, '').toLowerCase();
  if (!host || host.length > MAX_ADDRESS) return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) return null;
  const labels = host.split('.');
  // Every label of a real hostname is at most 63 characters.
  if (labels.some((l) => l.length > 63)) return null;
  // A name, never an IP literal (no real top-level name is all digits), so the approval card never shows
  // a private address.
  if (/^\d+$/.test(labels[labels.length - 1])) return null;
  return host;
}

function cleanAccess(raw: unknown): PageAccess {
  // Anything unrecognised means look-up only: the narrower reading of an
  // unclear manifest is the safe one.
  return raw === 'full' ? 'full' : 'lookup';
}

/** A header name or query-parameter name: RFC 7230 token characters only, so
 *  nothing an author writes can smuggle a second header or a URL fragment in.
 *  Lower-cased, because it is compared against our own header allowlist. */
function cleanParam(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().toLowerCase();
  if (!name || name.length > 64 || !/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) return null;
  return name;
}

/** A path on a device where its key is made (Home Assistant:
 *  `/profile/security`). Plain path characters only, so the Open button can
 *  never be pointed anywhere but the allowed device. */
function cleanKeyPage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const p = raw.trim();
  return /^(\/[A-Za-z0-9_.-]+)+\/?$/.test(p) && p.length <= 120 && !p.includes('..') ? p : undefined;
}

/** A device's socket greeting. The key token appears at most once: the only place a key enters a
 *  socket. A rule breaker is dropped whole, never trimmed. */
const MAX_SOCKET_HELLO = 512;
export const SOCKET_KEY_TOKEN = '{{key}}';
function cleanSocketHello(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_SOCKET_HELLO) return undefined;
  return raw.split(SOCKET_KEY_TOKEN).length <= 2 ? raw : undefined;
}

/** Device-profile strings are short and plain so none can become a pattern main runs; a rule breaker
 *  is dropped, never trimmed. */
const MAX_PROFILE_WORD = 64;
const MAX_VIDEO_SEND = 2048;
const MAX_SOCKET_DENY = 16;
/** A reply type, e.g. `auth_ok`. */
function cleanReplyType(raw: unknown): string | undefined {
  return typeof raw === 'string' && /^[A-Za-z0-9_./-]{1,64}$/.test(raw) ? raw : undefined;
}
/** The manifest's extra denied message-type prefixes, normalized so order never changes the
 *  fingerprint. The card shows this list and main enforces it, so an invalid one returns null and the
 *  WHOLE connection is dropped (`undefined`: none given). */
function cleanSocketDeny(raw: unknown): string[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_SOCKET_DENY) return null;
  const out = new Set<string>();
  for (const p of raw) {
    const v = typeof p === 'string' ? p.trim().toLowerCase() : '';
    if (!/^[a-z0-9_./-]{1,64}$/.test(v)) return null;
    out.add(v);
  }
  return out.size ? [...out].sort() : undefined;
}
/** A dotted path into a reply (`event.answer`). */
function cleanDotted(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.length <= MAX_PROFILE_WORD && /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/.test(raw) ? raw : undefined;
}
function cleanVideoProfile(raw: unknown): VideoProfile | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  // Must end with ".": a bare word would widen "a camera" to anything the device has.
  const targetPrefix = typeof o.targetPrefix === 'string' && /^[a-z0-9_.]{1,64}$/.test(o.targetPrefix) && o.targetPrefix.endsWith('.') ? o.targetPrefix : undefined;
  // Where main opens ITS OWN socket for a video; absent means the Home Assistant path.
  const socketPath = typeof o.socketPath === 'string' && /^\/[A-Za-z0-9_./-]{0,127}$/.test(o.socketPath) && !o.socketPath.includes('..') ? o.socketPath : undefined;
  // WHY no {{key}}: the key may enter a socket only through the greeting.
  const send = typeof o.send === 'string' && o.send.length > 0 && Buffer.byteLength(o.send) <= MAX_VIDEO_SEND
    && !o.send.includes(SOCKET_KEY_TOKEN) ? o.send : undefined;
  const answer = cleanDotted(o.answer);
  const candidate = cleanDotted(o.candidate);
  const failed = cleanDotted(o.failed);
  if (!targetPrefix || !send || !answer || !candidate || !failed) return undefined;
  return { targetPrefix, ...(socketPath ? { socketPath } : {}), send, answer, candidate, failed };
}

function cleanSteps(raw: unknown): { steps: string[] } | undefined {
  const list = (raw as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(list)) return undefined;
  const steps = list.filter((s): s is string => typeof s === 'string')
    .map((s) => s.trim().slice(0, MAX_STEP)).filter(Boolean).slice(0, MAX_STEPS);
  return steps.length ? { steps } : undefined;
}

/** Places on YouCoded's own service a page may change: plain paths only (nothing encoded, no `..`),
 *  sorted so order never changes the fingerprint. */
function cleanWritePaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const p of raw) {
    if (typeof p !== 'string') continue;
    const path = p.trim().replace(/\/+$/, '');
    if (!/^(\/[A-Za-z0-9_-]+)+$/.test(path) || path.length > 120) continue;
    out.add(path);
    if (out.size >= 4) break;
  }
  return [...out].sort();
}

/** Parse `connections` out of a page.json object. Never throws. An entry it
 *  cannot vouch for is dropped; a list that mixes `open` with a credentialled
 *  connection is dropped WHOLE (rule 2 above). */
export function parseConnections(raw: unknown): PageConnection[] {
  if (!Array.isArray(raw)) return [];
  const out: PageConnection[] = [];
  const ids = new Set<string>();
  for (const item of raw.slice(0, MAX_CONNECTIONS * 2)) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id.trim().slice(0, 40) : '';
    if (!id || ids.has(id)) continue;
    let c: PageConnection | null = null;
    switch (o.kind) {
      case 'youcoded': {
        c = { id, kind: 'youcoded' };
        const writePaths = cleanWritePaths(o.writePaths);
        if (writePaths.length) c.writePaths = writePaths;
        break;
      }
      case 'open': c = { id, kind: 'open' }; break;
      case 'github': c = { id, kind: 'github', access: cleanAccess(o.access) }; break;
      case 'public': {
        const address = cleanAddress(o.address);
        if (address) c = { id, kind: 'public', address };
        break;
      }
      case 'key': {
        const address = cleanAddress(o.address);
        const service = typeof o.service === 'string' ? o.service.trim().slice(0, MAX_SERVICE) : '';
        if (address && service) {
          c = { id, kind: 'key', service, address, access: cleanAccess(o.access), keyHelp: cleanSteps(o.keyHelp) };
          // A bad name is dropped, not corrected, so the default header applies: the key fails to
          // authenticate rather than leaking somewhere else.
          const param = cleanParam(o.keyParam);
          if (param) { c.keyIn = o.keyIn === 'query' ? 'query' : 'header'; c.keyParam = param; }
          if (o.keyScheme === 'bearer' || o.keyScheme === 'token' || o.keyScheme === 'none') c.keyScheme = o.keyScheme;
        }
        break;
      }
      // The address is only a suggestion the person may change; a non-home one is dropped.
      case 'device': {
        const address = cleanDeviceAddress(o.address);
        const service = typeof o.service === 'string' ? o.service.trim().slice(0, MAX_SERVICE) : '';
        if (address && service) {
          c = { id, kind: 'device', service, address, access: cleanAccess(o.access), needsKey: o.needsKey !== false, keyHelp: cleanSteps(o.keyHelp) };
          const keyPage = cleanKeyPage(o.keyPage);
          if (keyPage) c.keyPage = keyPage;
          const param = cleanParam(o.keyParam);
          if (param) { c.keyIn = o.keyIn === 'query' ? 'query' : 'header'; c.keyParam = param; }
          if (o.keyScheme === 'bearer' || o.keyScheme === 'token' || o.keyScheme === 'none') c.keyScheme = o.keyScheme;
          const hello = cleanSocketHello(o.socketHello);
          if (hello) c.socketHello = hello;
          // Strict: a silently dropped socketAuthFailed meant a wrong key retried logins for minutes, and Home
          // Assistant bans an address for that.
          const ready = cleanReplyType(o.socketReady);
          if (o.socketReady !== undefined && !ready) { c = null; break; }
          if (ready) c.socketReady = ready;
          const authFailed = cleanReplyType(o.socketAuthFailed);
          if (o.socketAuthFailed !== undefined && !authFailed) { c = null; break; }
          if (authFailed) c.socketAuthFailed = authFailed;
          const deny = cleanSocketDeny(o.socketDeny);
          if (deny === null) { c = null; break; }
          if (deny) c.socketDeny = deny;
          const video = cleanVideoProfile(o.videoProfile);
          if (video) c.videoProfile = video;
        }
        break;
      }
      // Plaid bank balances, one per page; the environment picks the saved key and host.
      case 'plaid': {
        if (out.some((x) => x.kind === 'plaid')) break;
        const environment = o.environment === 'production' ? 'production' : o.environment === 'sandbox' ? 'sandbox' : null;
        if (environment) c = { id, kind: 'plaid', environment, keyHelp: cleanSteps(o.keyHelp) };
        break;
      }
      // Open a new conversation with a message waiting. One per page.
      case 'session': {
        if (out.some((x) => x.kind === 'session')) break;
        c = { id, kind: 'session' };
        break;
      }
      // Read or change chats. One per page; a bad scope drops the line rather than widening to "all".
      case 'chats': {
        if (out.some((x) => x.kind === 'chats')) break;
        const scope = cleanChatScope(o.scope);
        if (scope) c = { id, kind: 'chats', access: cleanAccess(o.access), scope };
        break;
      }
      // A program: a bare file name in the page's own folder, so "Run <file>" names all that can run.
      case 'program': {
        const file = cleanProgramFile(o.file);
        if (file && !out.some((x) => x.kind === 'program' && x.file === file)) c = { id, kind: 'program', file };
        break;
      }
      default: break;
    }
    if (!c) continue;
    ids.add(id);
    out.push(c);
    if (out.length >= MAX_CONNECTIONS) break;
  }
  const hasOpen = out.some((c) => c.kind === 'open');
  // A device or chat access counts as credentialled: a page that could read it AND send anywhere is
  // the bridge the block exists to stop.
  const hasCredential = out.some((c) => c.kind === 'key' || c.kind === 'youcoded' || c.kind === 'github' || c.kind === 'device' || c.kind === 'plaid' || c.kind === 'chats');
  if (hasOpen && hasCredential) return [];
  return out;
}

/** The cleaned device profile as JSON with sorted keys (so key order in the
 *  manifest never matters), or '' when the connection has none. */
function profileSegment(c: Extract<PageConnection, { kind: 'device' }>): string {
  const profile: Record<string, unknown> = {};
  if (c.socketHello) profile.socketHello = c.socketHello;
  if (c.socketReady) profile.socketReady = c.socketReady;
  if (c.socketAuthFailed) profile.socketAuthFailed = c.socketAuthFailed;
  if (c.socketDeny?.length) profile.socketDeny = c.socketDeny;
  if (c.videoProfile) profile.videoProfile = c.videoProfile;
  if (!Object.keys(profile).length) return '';
  const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
  return `|profile:${JSON.stringify(sorted(profile))}`;
}

/** What an approval is recorded against: whatever widens reach. Not `keyHelp` or the id. */
export function fingerprint(c: PageConnection): string {
  switch (c.kind) {
    // Adding or changing a place the page may make changes asks again; a
    // look-up-only YouCoded connection keeps its original fingerprint.
    case 'youcoded': return c.writePaths?.length ? `youcoded|write:${c.writePaths.join(',')}` : 'youcoded';
    case 'open': return 'open';
    case 'github': return `github|${c.access}`;
    case 'public': return `public|${c.address}`;
    case 'key': {
      // Placement is included only when not the default, so ordinary approvals keep their string. Moving a
      // key into the URL changes who sees it, so it asks again.
      const p = keyPlacement(c);
      const moved = p.in === DEFAULT_KEY_PLACEMENT.in && p.param === DEFAULT_KEY_PLACEMENT.param
        ? '' : `|${p.in}:${p.param}`;
      return `key|${c.service}|${c.address}|${c.access}${moved}`;
    }
    // No address: the person chose it, recorded beside the approval (withApprovedAddress).
    case 'device': {
      const p = keyPlacement(c);
      const moved = p.in === DEFAULT_KEY_PLACEMENT.in && p.param === DEFAULT_KEY_PLACEMENT.param ? '' : `|${p.in}:${p.param}`;
      // The profile decides what the page can do through the socket, so any change asks again. Appended only
      // when present, keeping older fingerprints.
      return `device|${c.service}|${c.access}|${c.needsKey ? 'key' : 'nokey'}${moved}${profileSegment(c)}`;
    }
    // Switching practice → real banks changes which money the page can see, so
    // it asks again.
    case 'plaid': return `plaid|${c.environment}`;
    // A constant: no edit to the page makes a session line ask again.
    case 'session': return 'session';
    // Widening read → change, or the chats covered, asks again (deck Q-1/Q-2).
    case 'chats': return `chats|${c.access}|${chatScopeKey(c.scope)}`;
    // Manifest only; the program file's hash is checked beside the approval.
    case 'program': return `program|${c.file}`;
  }
}

/** Projects sorted, so manifest order never re-asks. */
function chatScopeKey(s: PageChatScope): string {
  return 'all' in s ? 'all' : 'projects' in s ? `projects:${[...s.projects].sort().join(',')}` : `tag:${s.tag}`;
}

const MAX_SCOPE_ITEMS = 10;
const MAX_SCOPE_NAME = 80;

/** `"all"`, absent, `{ projects: [...] }` or `{ tag: "..." }`; anything else is
 *  null so the line is dropped (a typo must never read as "every chat"). */
function cleanChatScope(raw: unknown): PageChatScope | null {
  if (raw === undefined || raw === 'all') return { all: true };
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (Array.isArray(o.projects)) {
    const projects = [...new Set(o.projects.filter((p): p is string => typeof p === 'string').map((p) => p.trim()).filter((p) => p && p.length <= MAX_SCOPE_NAME))];
    return projects.length && projects.length <= MAX_SCOPE_ITEMS ? { projects } : null;
  }
  if (typeof o.tag === 'string' && o.tag.trim() && o.tag.trim().length <= MAX_SCOPE_NAME) return { tag: o.tag.trim() };
  return null;
}

/** A bare file name inside the page's folder: letters, digits, dot, dash and
 *  underscore; not hidden; not page.html/page.json/data.json (the page's own
 *  files are never programs). */
function cleanProgramFile(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const f = raw.trim();
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}$/.test(f) || f.includes('..')) return null;
  return ['page.html', 'page.json', 'data.json'].includes(f.toLowerCase()) ? null : f;
}

/** A device connection with the address the person ALLOWED in place of the manifest's suggestion.
 *  Every reader deciding what a page may reach goes through this. */
export function withApprovedAddress(c: PageConnection, approvedAddress: string | undefined): PageConnection {
  if (c.kind !== 'device' || !approvedAddress) return c;
  const address = cleanDeviceAddress(approvedAddress);
  return address ? { ...c, address } : c;
}

/** EXACT match, never a suffix (`api.example.com.attacker.test`). */
export function covers(c: PageConnection, target: string | URL): boolean {
  const hostname = typeof target === 'string' ? target : target.hostname;
  const host = hostname.trim().replace(/\.$/, '').toLowerCase();
  switch (c.kind) {
    // A device is host AND port, so a bare hostname never matches.
    case 'device': return typeof target !== 'string' && urlMatchesDevice(target, c.address);
    case 'open': return true;
    case 'public': return c.address === host;
    case 'key': return c.address === host;
    case 'youcoded': return host === YOUCODED_HOST;
    case 'github': return host === GITHUB_HOST;
    // Only main calls Plaid: a page must not aim those keys at an address.
    case 'plaid': return false;
    // App abilities, never a network destination.
    case 'session':
    case 'chats':
    case 'program':
      return false;
  }
}

/** The one address each built-in sign-in may be used with. Fixed here, never
 *  taken from the manifest, so a page cannot point the app's own credential at
 *  a host of its choosing. */
const YOUCODED_HOST = 'api.youcoded.ai';
const GITHUB_HOST = 'api.github.com';

/** Look-up only sends look-ups only. A YouCoded connection changes things only at a listed path, matched
 *  exactly or at a `/` boundary, never through an encoded path. */
export function methodAllowed(c: PageConnection, method: string, pathname = '/'): boolean {
  const m = method.toUpperCase();
  // Said here too: these kinds must not read as "every method allowed".
  if (c.kind === 'session' || c.kind === 'chats' || c.kind === 'program') return false;
  if (c.kind === 'youcoded') {
    if (m === 'GET' || m === 'HEAD') return true;
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(m) || pathname.includes('%')) return false;
    return (c.writePaths ?? []).some((p) => pathname === p || pathname.startsWith(p + '/'));
  }
  const lookupOnly = c.kind === 'public'
    || ((c.kind === 'key' || c.kind === 'github' || c.kind === 'device') && c.access === 'lookup');
  if (!lookupOnly) return ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(m);
  return m === 'GET' || m === 'HEAD';
}
