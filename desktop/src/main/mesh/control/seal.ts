// Reading seals (one writer per chat). PURE, like decide.ts: a seal is a plain control entry; this file says which one counts.
//
// The rules: a seal belongs to ONE lease (a host entry, claim or takeover). It counts only if (1) that lease is a host entry we hold, (2) the seal
// was signed by the device that holds the lease (so no other device can make a taker wait for, or accept, a head the holder never claimed), and
// (3) the caller does not list it as void (decide's `void`/`parked`). Of the seals that count, the newest wins: one that a later seal of the same
// lease had seen is older; two the holder wrote without seeing each other (a crash between writing and hearing it back) take the longer, then the lower id.
// A seal NEVER changes who hosts: decide.ts does not read it (tested in seal.test.ts).
import type { SealBody } from './entries';
import type { Decision } from './decide';
import { close, inPast, parseOrder, type ParsedEntry } from './fold';

export interface SealInfo { entry: string; lease: string; lines: number; hash: string; replyEndLines: number }

const hostDevice = (e: ParsedEntry): string | null => (e.body?.kind === 'claim' ? e.body.host : e.body?.kind === 'takeover' ? e.body.to : null);

/** The seal that counts for `lease`, or null. `exclude` = entry ids that must not be used (void or parked entries from decide). */
export function sealOf(entries: readonly ParsedEntry[], lease: string, exclude?: ReadonlySet<string>): SealInfo | null {
  const distinct = new Map<string, ParsedEntry>();
  for (const e of entries) if (!distinct.has(e.idHex)) distinct.set(e.idHex, e);
  const holder = distinct.get(lease);
  const who = holder && !exclude?.has(lease) ? hostDevice(holder) : null;
  if (!who) return null;
  const c = close([...distinct.values()].sort(parseOrder));
  const seals = c.list.flatMap((e, i) => (e.body?.kind === 'seal' && e.body.lease === lease && !exclude?.has(e.idHex) && e.entry.device.toString('hex') === who ? [i] : []));
  // Newest = one no other counting seal came after.
  const tips = seals.filter((i) => !seals.some((j) => j !== i && inPast(c, i, j)));
  if (!tips.length) return null;
  tips.sort((x, y) => ((c.list[y].body as SealBody).lines - (c.list[x].body as SealBody).lines) || parseOrder(c.list[x], c.list[y]));
  const e = c.list[tips[0]]; const b = e.body as SealBody;
  return { entry: e.idHex, lease, lines: b.lines, hash: b.hash, replyEndLines: b.replyEndLines };
}

/** The seal of the lease that hosts the chat's main version now (null while the host is pending or unknown, or the current host has not sealed). */
export function currentSeal(entries: readonly ParsedEntry[], d: Decision): SealInfo | null {
  const lease = d.versions[d.main]?.hostEntry ?? null;
  return lease ? sealOf(entries, lease, new Set([...d.void, ...d.parked])) : null;
}
