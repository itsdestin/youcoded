// What a page says it wants to reach, and what the app recorded about it.
//   1. Anything not listed and approved is blocked: parsing drops what it cannot vouch for, and a list
//      that contradicts itself is dropped whole.
//   2. "The whole internet" is never combined with a key or sign-in on one page, which could read
//      private information and send it anywhere.
// An approval is recorded against a fingerprint: widening access or changing the address asks again.
// The rules for each KIND of line live in page-kinds.ts; this file keeps the names callers import and the
// rules that span a whole list (ids, the cap, never "open" beside private data).
import type { PageConnection } from '../../shared/pages-types';
import { cleanDeviceAddress } from '../../shared/page-device-address';
import { MAX_CONNECTIONS } from './page-connection-fields';
import { KINDS, kindOf } from './page-kinds';

export { applyScheme, keyPlacement, SOCKET_KEY_TOKEN } from './page-connection-fields';

/** The saved key a connection stands on, as service + address, or null for a
 *  kind that holds no pasted key. One place, so approval, the settings list,
 *  pruning and deletion agree on which connections own a key. */
export function savedKeyTarget(c: PageConnection): { service: string; address: string } | null {
  return kindOf(c).savedKeyTarget?.(c) ?? null;
}

/** Parse `connections` out of a page.json object. Never throws. An entry it
 *  cannot vouch for is dropped; a list that mixes `open` with a line holding
 *  private data is dropped WHOLE (rule 2 above). */
export function parseConnections(raw: unknown): PageConnection[] {
  const out = readLines(raw);
  const hasOpen = out.some((c) => c.kind === 'open');
  if (hasOpen && out.some(holdsPrivateData)) return [];
  return out;
}

/** How many lines of page.json's `connections` were not understood. WHY not "raw minus parseConnections": a set
 *  refused as a whole (any website beside private data) was understood, and must not be called a typo. */
export function unreadConnectionLines(raw: unknown): number {
  if (raw === undefined) return 0;
  return Array.isArray(raw) ? raw.length - readLines(raw).length : 1;
}

function readLines(raw: unknown): PageConnection[] {
  if (!Array.isArray(raw)) return [];
  const out: PageConnection[] = [];
  const ids = new Set<string>();
  for (const item of raw.slice(0, MAX_CONNECTIONS * 2)) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id.trim().slice(0, 40) : '';
    if (!id || ids.has(id)) continue;
    const def = typeof o.kind === 'string' && Object.hasOwn(KINDS, o.kind) ? KINDS[o.kind as PageConnection['kind']] : null;
    if (!def) continue;
    if (def.onePerPage && out.some((x) => x.kind === o.kind)) continue;
    const c = (def.parse as (o: Record<string, unknown>, id: string, sofar: readonly PageConnection[]) => PageConnection | null)(o, id, out);
    if (!c) continue;
    ids.add(id);
    out.push(c);
    if (out.length >= MAX_CONNECTIONS) break;
  }
  return out;
}

function holdsPrivateData(c: PageConnection): boolean {
  const p = kindOf(c).privateData;
  return typeof p === 'function' ? p(c) : p;
}

/** What an approval is recorded against: whatever widens reach. Not `keyHelp` or the id. */
export function fingerprint(c: PageConnection): string {
  return kindOf(c).fingerprint(c);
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
  return kindOf(c).covers(c, target);
}

/** Look-up only means the app sends look-ups only; this is the check that
 *  makes "Cannot change anything there" true rather than decorative.
 *  `pathname` is the request's own (already dot-normalised by URL parsing). */
export function methodAllowed(c: PageConnection, method: string, pathname = '/'): boolean {
  return kindOf(c).methodAllowed(c, method, pathname);
}
