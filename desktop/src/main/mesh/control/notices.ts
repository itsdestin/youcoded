// The notice rows of design 2.7 that the control entries and the roster can decide (the rest need facts only the device itself has).
// PURE. `noticesFor(decision, ctx)` says which rows apply to ONE viewing device; the decision it reads is the same on every device. No wording here
// (the owner approves wording on a deck); rows are named, with the data a sentence needs.
//
// Rows decide CAN produce (2.7 row -> name): "Host off, nothing missing" -> host-offline; "Host went off mid-reply" -> host-offline-mid-reply;
// "This device may be behind" -> maybe-behind; "known to be behind" -> known-behind (needs ctx.localLines); "You tap the chip, host is on" -> chip
// (needs ctx.hostOnline); "On the old host, when it returns" -> continued-elsewhere; "Two versions found" -> two-versions; "Host was removed" ->
// host-removed; "Older app version" -> update-needed (needs ctx.appVersion); "Phone just took over this chat" -> lost-race; and, from round 15 C-9,
// "Checking with Desktop before this chat can move" -> checking.
// Rows it CANNOT produce (they depend on this device's folders, sign-in, features, files or on which devices are online): files known to be behind,
// project folder not here, secrets or skipped folders, sign-in missing, features this device lacks, chat body on no device that is on.
import type { Decision } from './decide';

export type NoticeRow =
  | { row: 'checking'; lastKnownHost: string | null }
  | { row: 'update-needed'; minAppVersion: number }
  | { row: 'chip'; host: string }
  | { row: 'host-offline'; host: string }
  | { row: 'host-offline-mid-reply'; host: string }
  | { row: 'maybe-behind'; host: string }
  | { row: 'known-behind'; host: string; newerLines: number }
  | { row: 'host-removed'; host: string }
  | { row: 'continued-elsewhere'; by: string; discardedUnfinished: boolean }
  | { row: 'lost-race'; winner: string | null; by: string }
  | { row: 'two-versions'; versions: string[] };

export interface NoticeContext {
  /** The viewing device (hex). */
  self: string;
  /** Is the host reachable right now? null = not known. A link-layer fact, not a control fact. */
  hostOnline: boolean | null;
  /** Lines this device holds of the chat's main version; null = it holds none or does not know. */
  localLines: number | null;
  /** This device's app version (same scale as the `format` entry); null = not asked. */
  appVersion?: number | null;
}

export function noticesFor(d: Decision, ctx: NoticeContext): NoticeRow[] {
  const mv = d.versions[d.main];
  if (!mv || mv.deleted) return [];
  const rows: NoticeRow[] = [];
  // WHY an exclusive row: a device that is too old to read the chat cannot continue it, whatever else is true.
  if (d.minAppVersion !== null && ctx.appVersion != null && ctx.appVersion < d.minAppVersion) return [{ row: 'update-needed', minAppVersion: d.minAppVersion }];
  // Rule 5 / round 15 C-9: a chat that cannot settle shows "checking" and nothing else.
  if (mv.pending) return [{ row: 'checking', lastKnownHost: mv.lastKnownHost ?? null }];

  const host = mv.host;
  if (typeof host === 'string' && host !== 'pending' && host !== ctx.self) {
    if (ctx.hostOnline === true) rows.push({ row: 'chip', host });
    else if (ctx.hostOnline === false) {
      const s = d.control.summary;
      if (s && s.lines > s.replyEndLines) rows.push({ row: 'host-offline-mid-reply', host });
      else rows.push({ row: 'host-offline', host });
      if (ctx.localLines === null) rows.push({ row: 'maybe-behind', host });
      else if (s && ctx.localLines < s.lines) rows.push({ row: 'known-behind', host, newerLines: s.lines - ctx.localLines });
    }
  } else if (host === null && mv.hostRemoved) rows.push({ row: 'host-removed', host: mv.hostRemoved });

  for (const t of d.tails) {
    // WHY onLineage: a takeover that lost (or was superseded) never moved the chat, so the old host is told nothing about it (review F3a).
    if (t.owner === ctx.self && !t.loser && t.onLineage && t.by !== ctx.self && t.fate !== 'none') rows.push({ row: 'continued-elsewhere', by: t.by, discardedUnfinished: t.fate === 'unfinished' });
    // WHY the host check: a device that is the host now was not beaten, whatever an older takeover of its own did (review F3b).
    if (t.owner === ctx.self && t.loser && t.kind === 'takeover' && host !== ctx.self) rows.push({ row: 'lost-race', winner: typeof host === 'string' && host !== 'pending' ? host : null, by: t.by });
  }
  // 2.7 "Versions": a deliberate fork is an equal and raises no archive prompt.
  const live = Object.values(d.versions).filter((v) => !v.deleted && !v.deliberate && (!v.tail || v.id !== d.main));
  if (live.length > 1) rows.push({ row: 'two-versions', versions: live.map((v) => v.id).sort() });
  return rows;
}
