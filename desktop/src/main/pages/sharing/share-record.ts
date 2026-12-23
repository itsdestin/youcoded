// A page's share record and the sharer's version counter (pages sharing task 5, design 2.3 and 2.4).
//
// `<page folder>/.share/record.json` says where a page came from (installed copies) and what THIS person
// published (the sharer). It syncs with the folder so every computer agrees, which is why it holds no
// absolute path. WHY the record is written LAST in every file swap: files and record can arrive on another
// computer in either order; a record that always lands after the files means "the record says X" is only
// ever read when the files for X are already there (or `pending` says an update was in progress).
import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWrite } from '../../atomic-write';

const SHARE_DIR = '.share';
const RECORD_FILE = 'record.json';

export type RecordOrigin = 'local' | 'catalog' | 'link' | 'file' | 'builtin';
export type RecordSource =
  | { kind: 'catalog'; id: string }
  | { kind: 'gist'; id: string; owner: string }
  | { kind: 'file' }
  | { kind: 'plugin'; pluginId: string; part: string };

export interface ShareState {
  /** The number the app gives this page's shared copies. */
  version: number;
  lastContentId: string;
  /** Every content id this page has been shared as, with its number. WHY (a small addition to the design's
   *  record): "a page whose only change was reverted gets its old number back" needs more than the last id. */
  history?: Record<string, number>;
  /** The page's files (as on disk) when they were last shared; the Sharing row compares it to say "changed since". */
  sharedDiskId?: string;
  mode: 'link' | 'public';
  link?: { gistId: string; url: string };
  listing?: { id: string; url: string; sourceCommit?: string };
}

/** WHY (two-install proof, 2026-12-11): a page saved as a file has a hidden id and numbered versions but is NOT shared
 *  (no link, no listing), so it cannot live in `share` (any `share` makes the page read as shared). This is only the
 *  page's identity memory: the version each content fingerprint was given. Nothing draws it. */
interface PackagedState { version: number; lastContentId: string; history: Record<string, number> }

export interface ShareRecord {
  v: 1;
  packageId: string;
  origin: RecordOrigin;
  source: RecordSource | null;
  contentId: string;
  displayVersion?: number;
  installedAt?: string;
  basedOn?: { id: string; version: number; contentId: string };
  /** "Keep mine" for that version. */
  dismissed?: string;
  /** An update swap in progress (design 3.9). */
  /** `displayVersion` is the number the finished record will carry, so recovery can finish a swap whose files all landed. */
  pending?: { contentId: string; checkpointAt: string; displayVersion?: number; /** the new package's file paths, so a rollback can remove the ones it had added */ files?: string[] };
  /** WHY (review 1, finding 2): "Create your own" of a stranger's page is `origin: 'local'` (it is the person's page
   *  to publish), but its CODE is still the stranger's until the person has gone through the first-open program
   *  approval. true = every stranger protection stays on (acknowledgement, scrubbed environment); the approval
   *  sets it to false. Lineage (`basedOn`) also keeps the program-set hash, so clearing this never re-asks. */
  foreign?: boolean;
  /** page.md came with someone else's page: kept out of the assistant's instructions until the person allows it. */
  notes?: 'withheld' | 'allowed' | 'declined';
  /** WHY: the person's answer about notes belongs to the EXACT notes they saw. This is the fingerprint of that page.md;
   *  an answer with no fingerprint, or one that no longer matches the file, counts as "withheld". */
  notesHash?: string;
  share?: ShareState;
  /** Identity memory of a page that was packaged (saved as a file) before, or without, being shared. See PackagedState. */
  packaged?: PackagedState;
}

const recordPath = (pageDir: string) => path.join(pageDir, SHARE_DIR, RECORD_FILE);
// A sync engine's conflict copy of the record: "record (from Laptop, 2026-12-10).json".
const COPY_RE = /^record \(from .+, \d{4}-\d{2}-\d{2}\)\.json$/;

/** A record must carry no absolute path: it syncs between computers. */
export function absolutePathIn(value: unknown): string | null {
  if (typeof value === 'string') return /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(value) || /(?:^|\s)~[\\/]/.test(value) ? value : null;
  if (Array.isArray(value)) { for (const v of value) { const r = absolutePathIn(v); if (r) return r; } return null; }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) {
      // URLs are not paths even though a naive "starts with /" never matches them; only raw strings are checked.
      const r = absolutePathIn(v); if (r) return r;
    }
  }
  return null;
}

/** Sanity check of a parsed record; null when it is not one. */
function parseRecord(text: string): ShareRecord | null {
  let j: unknown;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const r = j as Record<string, unknown>;
  if (r.v !== 1 || typeof r.packageId !== 'string' || typeof r.contentId !== 'string' || typeof r.origin !== 'string') return null;
  // WHY the share state is cleaned (review 1, finding 6): the file syncs and can hold anything; a non-number in
  // `history` made the next version NaN. Keep only whole positive numbers; a share block without a usable version
  // is dropped rather than trusted.
  if (r.share !== undefined) {
    const sh = r.share as Record<string, unknown> | null;
    if (!sh || typeof sh !== 'object' || !Number.isInteger(sh.version) || (sh.version as number) < 1 || typeof sh.lastContentId !== 'string') delete r.share;
    else if (sh.history !== undefined) {
      const clean: Record<string, number> = {};
      if (sh.history && typeof sh.history === 'object') for (const [k, v] of Object.entries(sh.history)) if (Number.isInteger(v) && (v as number) >= 1) clean[k] = v as number;
      sh.history = clean;
    }
  }
  // WHY cleaned like `share`: the record syncs and can hold anything; a bad block is dropped, never trusted.
  if (r.packaged !== undefined) {
    const pk = r.packaged as Record<string, unknown> | null;
    if (!pk || typeof pk !== 'object' || !Number.isInteger(pk.version) || (pk.version as number) < 1 || typeof pk.lastContentId !== 'string') delete r.packaged;
    else {
      const clean: Record<string, number> = {};
      if (pk.history && typeof pk.history === 'object') for (const [k, v] of Object.entries(pk.history)) if (Number.isInteger(v) && (v as number) >= 1) clean[k] = v as number;
      pk.history = clean;
    }
  }
  return r as unknown as ShareRecord;
}

/** Everything known about the numbers this page's packages were given, whichever way they left (file, link, listing). */
export function versionSeed(record: ShareRecord | null): { version: number; lastContentId: string; history: Record<string, number> } | undefined {
  const a = record?.share; const b = record?.packaged;
  if (!a && !b) return undefined;
  const history: Record<string, number> = {};
  for (const src of [b, a]) {
    if (!src) continue;
    for (const [k, v] of Object.entries(src.history ?? {})) history[k] = Math.max(history[k] ?? 0, v);
    history[src.lastContentId] = Math.max(history[src.lastContentId] ?? 0, src.version);
  }
  const top = a ?? b!;
  return { version: Math.max(a?.version ?? 0, b?.version ?? 0), lastContentId: top.lastContentId, history };
}

/** What the program rules need to know about a page's code. */
export interface PageTrust {
  /** Stranger protections apply: the acknowledgement for a program line, and the scrubbed environment. */
  foreign: boolean;
  /** The program-SET hash is used (any page whose code has outside lineage), so a changed helper is noticed. */
  setHash: boolean;
}
const OWN_TRUST: PageTrust = { foreign: false, setHash: false };
const FOREIGN_TRUST: PageTrust = { foreign: true, setHash: true };

/**
 * Decide the trust of a page from its record.
 * WHY a record that exists but cannot be read is FOREIGN (review 1, finding 13): the file syncs, so it can be
 * half-written or corrupt, and "unreadable means own" would switch off the acknowledgement and the scrubbed
 * environment for a stranger's page. Only "no .share folder at all" means the person's own page.
 */
export async function pageTrust(pageDir: string): Promise<PageTrust> {
  let text: string;
  try { text = await fs.readFile(recordPath(pageDir), 'utf8'); }
  catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return FOREIGN_TRUST;
    // No record file: own only when there is no .share folder either (a folder with no record is a sync in progress).
    const hasFolder = await fs.stat(path.join(pageDir, SHARE_DIR)).then(() => true, () => false);
    return hasFolder ? FOREIGN_TRUST : OWN_TRUST;
  }
  const r = parseRecord(text);
  if (!r) return FOREIGN_TRUST;
  if (r.origin !== 'local') return FOREIGN_TRUST;
  const foreign = r.foreign === true;
  return { foreign, setHash: foreign || r.foreign === false || !!r.basedOn };
}

/** True when someone ELSE's changes can reach this page's code (it was added from them and still follows them). A
 *  "Create your own" copy is not: only the person's own edits change it. */
export async function pageFollowsSomeoneElse(pageDir: string): Promise<boolean> {
  if (!(await pageTrust(pageDir)).foreign) return false;
  const r = await readRecord(pageDir).catch(() => null);
  return !r || r.origin !== 'local';
}

/**
 * True for a page whose package id is someone else's, so publishing it would be impersonation (Share button hidden, publish
 * answers NOT_YOURS).
 * WHY here, built on `pageTrust` (review 3, finding 1): "from someone else" must be ONE decision. This can only be true for a page
 * `pageTrust` also calls foreign; the one difference is a "Create your own" copy, which is foreign (its code is still the
 * stranger's) yet publishable (its id is the person's own).
 */
export async function pageNotYours(pageDir: string, record: ShareRecord | null): Promise<boolean> {
  if (!(await pageTrust(pageDir)).foreign) return false;
  if (record) return record.origin !== 'local' && !record.basedOn;
  return true;
}

/** The fingerprint an answer about page.md is tied to. */
export const notesFingerprint = (bytes: Uint8Array): string => `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;

/**
 * May this page's page.md be put in front of the assistant? Default-deny: the one place that decides.
 * WHY (code review, finding 1): `notes: 'withheld'` was written by Add but nothing read it, so a stranger's notes
 * reached the assistant on first open. Only these cases pass: the person's own page (no .share folder at all), a record
 * that never had stranger notes, or an Allow whose fingerprint matches the notes now in the folder. A record that
 * is missing from an existing .share folder, unreadable, withheld or declined never passes.
 */
export async function notesMayReachAssistant(pageDir: string, pageMd: Uint8Array): Promise<boolean> {
  let text: string;
  try { text = await fs.readFile(recordPath(pageDir), 'utf8'); }
  catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    return !(await fs.stat(path.join(pageDir, SHARE_DIR)).then(() => true, () => false));
  }
  const r = parseRecord(text);
  if (!r) return false;
  if (r.notes === undefined) return true;
  return r.notes === 'allowed' && r.notesHash === notesFingerprint(pageMd);
}

export async function readRecord(pageDir: string): Promise<ShareRecord | null> {
  try { return parseRecord(await fs.readFile(recordPath(pageDir), 'utf8')); } catch { return null; }
}

/** Write the record. Throws when it would hold an absolute path (it would leak the sharer's folders and
 *  mean nothing on another computer). */
export async function writeRecord(pageDir: string, record: ShareRecord): Promise<void> {
  const bad = absolutePathIn(record);
  if (bad) throw new Error('a share record must not hold an absolute path');
  await atomicWrite(recordPath(pageDir), JSON.stringify(record, null, 2) + '\n');
}

/** Run the file changes, and only if they all succeed write the record. The record-last rule in one place. */
export async function writeFilesThenRecord(pageDir: string, writeFiles: () => Promise<void>, record: ShareRecord): Promise<void> {
  await writeFiles();
  await writeRecord(pageDir, record);
}

/** The version number for what is being shared now. Same content -> same number; new content -> the next number
 *  after every number ever used; content shared before -> its old number. */
export function nextShareVersion(share: ShareState | PackagedState | undefined, contentId: string): { version: number; history: Record<string, number> } {
  const history: Record<string, number> = { ...(share?.history ?? {}) };
  // A record written before `history` existed knows only its last id.
  if (share && history[share.lastContentId] === undefined) history[share.lastContentId] = share.version;
  const known = history[contentId];
  if (known !== undefined) return { version: known, history };
  // Only real numbers count (a record from elsewhere may hold junk): Math.max over a non-number would be NaN.
  const version = Math.max(0, share?.version ?? 0, ...Object.values(history).filter((n) => Number.isInteger(n))) + 1;
  history[contentId] = version;
  return { version, history };
}

export type RecordStatus =
  /** The record's files are the ones on disk (or the update in progress). */
  | 'agree'
  /** One record, but the files differ: the copy was changed, or files and record are still syncing. */
  | 'differ'
  /** Several copies and none matches the files: dropped, derived again from the files. */
  | 'rederived'
  | 'none';

/**
 * Read the record, resolving sync conflict copies of it (design 2.4). `filesContentId` is the content id of the
 * page's files as they are now. Of several records the one whose contentId (or pending.contentId) matches the
 * files wins; copies are removed. If none matches, all are dropped and a plain local record is derived from the files
 * rather than guessing. A single record is never dropped: a mismatch there only means the copy changed or is syncing.
 */
export async function resolveRecord(pageDir: string, filesContentId: string, derive: { packageId: string }): Promise<{ record: ShareRecord | null; status: RecordStatus }> {
  const dir = path.join(pageDir, SHARE_DIR);
  let names: string[] = [];
  try { names = await fs.readdir(dir); } catch { /* no .share folder */ } // benign: a page with no .share folder simply has no record or copies
  const copyFiles = names.filter((n) => COPY_RE.test(n));
  const candidates: Array<{ file: string; record: ShareRecord }> = [];
  const main = await readRecord(pageDir);
  if (main) candidates.push({ file: recordPath(pageDir), record: main });
  for (const n of copyFiles) {
    try { const r = parseRecord(await fs.readFile(path.join(dir, n), 'utf8')); if (r) candidates.push({ file: path.join(dir, n), record: r }); } catch { /* unreadable copy: leave it */ } // benign: an unreadable conflict copy is skipped and left for the next look
  }
  if (candidates.length === 0) return { record: null, status: 'none' };
  const matches = (r: ShareRecord) => r.contentId === filesContentId || r.pending?.contentId === filesContentId;
  // WHY only copies that were READ as records are removed (review 1, finding 6a): a copy that failed to parse may be
  // a sync still in flight, and deleting it could destroy the only good record.
  const parsedCopies = new Set(candidates.filter((c) => c.file !== recordPath(pageDir)).map((c) => c.file));
  const removeCopies = async () => { for (const f of parsedCopies) await fs.rm(f, { force: true }).catch(() => {}); }; // benign: a conflict copy that cannot be removed now is removed on the next read
  if (candidates.length === 1) {
    // WHY write it first: if the lone valid record is a copy (record.json missing or half-synced), removing it
    // without writing it left the page with no record at all.
    if (candidates[0].file !== recordPath(pageDir)) await writeRecord(pageDir, candidates[0].record);
    await removeCopies();
    return { record: candidates[0].record, status: matches(candidates[0].record) ? 'agree' : 'differ' };
  }
  const winner = candidates.find((c) => matches(c.record));
  if (winner) {
    // WHY copy it over the canonical name: later reads look at record.json only.
    if (winner.file !== recordPath(pageDir)) await writeRecord(pageDir, winner.record);
    await removeCopies();
    return { record: winner.record, status: 'agree' };
  }
  // None matches the files: the content id is derived again from the files, but nothing else that matters is
  // thrown away. WHY (review 1, finding 6b): the sharer's link (so the next Share updates the SAME gist) and the
  // version history survive; and where the page came from stays (a stranger's page must not become "mine").
  const all = candidates.map((c) => c.record);
  const pick = all.find((r) => r.origin !== 'local') ?? all.find((r) => r.foreign || r.basedOn) ?? null;
  const sharing = all.filter((r) => r.share).map((r) => r.share as ShareState).sort((x, y) => y.version - x.version);
  const fresh: ShareRecord = {
    v: 1, packageId: derive.packageId, origin: pick?.origin ?? 'local', source: pick?.source ?? null, contentId: filesContentId,
    ...(pick?.basedOn ? { basedOn: pick.basedOn } : {}), ...(pick?.foreign !== undefined ? { foreign: pick.foreign } : {}),
    ...(pick?.notes ? { notes: pick.notes } : {}), ...(pick?.notesHash ? { notesHash: pick.notesHash } : {}), ...(pick?.displayVersion !== undefined ? { displayVersion: pick.displayVersion } : {}),
    ...(pick?.installedAt ? { installedAt: pick.installedAt } : {}),
  };
  // WHY the identity memory survives too: dropping it would give the page a new numbering after a sync mix-up.
  const packaged = all.find((r) => r.packaged)?.packaged;
  if (packaged) fresh.packaged = packaged;
  if (sharing.length) {
    const history: Record<string, number> = {};
    for (const sh of sharing) for (const [k, v] of Object.entries(sh.history ?? {})) history[k] = Math.max(history[k] ?? 0, v);
    for (const sh of sharing) history[sh.lastContentId] = Math.max(history[sh.lastContentId] ?? 0, sh.version);
    const top = sharing[0];
    const link = sharing.find((sh) => sh.link)?.link;
    const listing = sharing.find((sh) => sh.listing)?.listing;
    fresh.share = { ...top, history, ...(link ? { link } : {}), ...(listing ? { listing } : {}) };
  }
  await writeRecord(pageDir, fresh);
  await removeCopies();
  return { record: fresh, status: 'rederived' };
}
