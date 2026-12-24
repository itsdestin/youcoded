// The fold: a chat's control entries -> the fields of its chat-list row (design 6.5: host, title, summary, flags, segment).
// PURE. No clock, no disk, no roster. The same SET of entries gives the same answer on every device, in any order and with any duplication
// (the permutation test in fold.test.ts is the guard; the function sorts by id before it does anything else).
//
// This is the Phase 2 subset of `decide` (design 5.4). The rules it keeps are 1 (order: an entry that had seen another is later, otherwise
// they are concurrent) and 14 (name, flags, segment: the latest entry of that kind, concurrent ones the lower id). Phase 5 extends this file
// with the host-change rules (takeover, relation and the roster); the shape `ChatControl` is what the chat list reads, and stays.
import { foldAt } from './clock';
import type { SignedEntry } from '../crypto/roster';
import { MAX_SEEN } from '../crypto/roster';
import { createHash } from 'node:crypto';
import type { ClaimBody, FlagBody, ParsedBody, RenamedBody, SegmentBody, SettingBody, SummaryBody } from './entries';
import { SETTING_FIELDS, fieldFits, type SettingValue } from './settings';

export interface ParsedEntry { entry: SignedEntry; idHex: string; seenHex: string[]; body: ParsedBody | null }

export interface ChatControl {
  chat: string;
  /** Device id (hex) of the host, or null when no claim is held. Phase 3 changes who is host only through `claim`; takeover is Phase 5. */
  host: string | null;
  hostEntry: string | null;
  /** True when claims name more than one device. Phase 5 turns this into "pending" with `relation` entries; Phase 2 only reports it and picks deterministically. */
  hostConflict: boolean;
  /** The name shown: the latest `renamed` beats the latest summary's title (6.5). */
  title: string | null;
  titleSource: 'renamed' | 'summary' | null;
  /** When the winning `renamed` entry was made; 0 for a generated name. */
  titleAt: number;
  summary: { title: string | null; projectId: string | null; projectDir?: string; projectRel?: string; projectName: string | null; lastLineAt: number; lines: number; replyEndLines: number; model: string | null } | null;
  /** Latest value of each flag ever set (`complete`, ...). A flag that was switched off reads false. */
  flags: Record<string, boolean>;
  /** The signed time of the entry behind each folded flag. */
  flagsAt: Record<string, number>;
  segment: { segment: number; previousHead: SegmentBody['previousHead'] } | null;
  /** The folded value of each setting field that has been set (settings.ts). A field this build does not know, or one that does not fit this key, is not here. */
  settings: Record<string, SettingValue>;
  /** The signed time of the entry each setting's value came from (for a sticky field, the earliest entry that said true). The one-time import compares a device's own field times with these. */
  settingsAt: Record<string, number>;
  /** Entries held but not yet counted because something they saw is missing. They count as soon as it arrives. */
  waiting: number;
  /** Entries of a kind this build does not read (kept, relayed, ignored). */
  unknownKinds: number;
  /** Distinct entries held, waiting ones included. */
  entryCount: number;
}

export const parseOrder = (a: ParsedEntry, b: ParsedEntry): number => (a.idHex < b.idHex ? -1 : a.idHex > b.idHex ? 1 : 0);

/** Order-independent fingerprint of the SET of entry ids, for "do we hold the same entries?" (sync). */
export function digestOf(ids: readonly string[]): string {
  const h = createHash('sha256');
  for (const id of [...new Set(ids)].sort()) h.update(Buffer.from(id, 'hex'));
  return h.digest('hex');
}

export interface Closed { list: ParsedEntry[]; index: Map<string, number>; anc: Uint32Array[]; waiting: number }

/** Entries whose causes are ALL held (transitively), in an order where causes come first; plus a bitset of each one's ancestors. */
export function close(sorted: ParsedEntry[]): Closed {
  const byId = new Map(sorted.map((e) => [e.idHex, e]));
  const missing = new Map<string, number>(); const dependents = new Map<string, string[]>();
  const ready: string[] = [];
  for (const e of sorted) {
    let m = 0;
    for (const s of new Set(e.seenHex)) { if (byId.has(s)) { m++; (dependents.get(s) ?? dependents.set(s, []).get(s)!).push(e.idHex); } else { m = Number.POSITIVE_INFINITY; } }
    missing.set(e.idHex, m);
    if (m === 0) ready.push(e.idHex);
  }
  const list: ParsedEntry[] = []; const index = new Map<string, number>();
  while (ready.length) {
    ready.sort((a, b) => (a < b ? 1 : -1));            // pop the lowest id first: the order is the same whatever the input order was
    const id = ready.pop() as string;
    index.set(id, list.length); list.push(byId.get(id) as ParsedEntry);
    for (const d of dependents.get(id) ?? []) { const left = (missing.get(d) as number) - 1; missing.set(d, left); if (left === 0) ready.push(d); }
  }
  // WHY a bitset per entry: "is A in B's past?" has to be asked for every pair of entries of one kind; one pass here makes each answer a bit test.
  const words = Math.ceil(list.length / 32);
  const anc = list.map(() => new Uint32Array(words));
  list.forEach((e, i) => { for (const s of new Set(e.seenHex)) { const j = index.get(s) as number; const a = anc[i]; const b = anc[j]; for (let w = 0; w < words; w++) a[w] |= b[w]; a[j >> 5] |= 1 << (j & 31); } });
  return { list, index, anc, waiting: sorted.length - list.length };
}
export const inPast = (c: Closed, older: number, newer: number): boolean => (c.anc[newer][older >> 5] & (1 << (older & 31))) !== 0;

/**
 * Of `candidates` (indexes), the winner: those no other candidate had seen (the latest), and among those either the lowest id (rule 14) or, with `byTime`, the one with the LATER signed time, the lower id only breaking an exact tie.
 * WHY byTime for names (two renames made without seeing each other used to resolve by entry id, which is random, so "my rename vanished" depended on luck): `at` is a tie-break for CONCURRENT edits only.
 * Correctness never rests on clocks: what an edit had seen is checked first, and the writer's hybrid clock (control-log.ts make: at is at least 1 more than every entry it saw) means a device with a wrong clock can win only races, never beat an edit made after seeing it.
 */
// WHY no format gate for the by-time rename tie-break (review: an older build breaks the same tie by entry id, so two builds could show different titles for two concurrent renames): the rule arrived with chat-name sync, in the same
// unreleased line as the whole control log, so no released build exists that lacks it; every build that can read a chat's names also applies it, and they all pick the same winner. Gating it on a `format` entry would also make
// older dev builds say "update needed" for a chat they could otherwise read. If a build WITHOUT this rule is ever released, the gate to add is a `format` entry (decide.ts already folds `minAppVersion`) written with the first rename.
function latest(c: Closed, candidates: number[], byTime = false): number | null {
  let best: number | null = null;
  for (const i of candidates) {
    if (candidates.some((j) => j !== i && inPast(c, i, j))) continue;
    if (best === null) { best = i; continue; }
    const a = foldAt(c.list[i].entry.at); const b = foldAt(c.list[best].entry.at);   // (a time past the fixed ceiling counts as none: a hostile value never wins a race by its time)
    if ((byTime && a !== b ? a > b : c.list[i].idHex < c.list[best].idHex)) best = i;
  }
  return best;
}

/**
 * `ignore` (Phase 5, decide.ts): ids of entries that are held but must not count (parked until their signer is known). They stay in the
 * causal order, so an entry that saw one is still ordered after it; they just never win a name, flag, summary or segment.
 */
export function fold(chat: string, entries: readonly ParsedEntry[], ignore?: ReadonlySet<string>): ChatControl {
  const distinct = new Map<string, ParsedEntry>();
  for (const e of entries) if (!distinct.has(e.idHex)) distinct.set(e.idHex, e);
  const sorted = [...distinct.values()].sort(parseOrder);
  const c = close(sorted);
  const of = (kind: string): number[] => c.list.flatMap((e, i) => (e.body?.kind === kind && !ignore?.has(e.idHex) ? [i] : []));
  const body = <T extends ParsedBody>(i: number | null): T | null => (i === null ? null : (c.list[i].body as T));

  // host: claims. Phase 2 has no takeover, so every claim is a tip; the winner is the claim marked ran-here, then the lower id (rule 6), and a second
  // device claiming is reported, not hidden.
  const claims = of('claim');
  let hostIdx: number | null = null;
  for (const i of claims) {
    const bi = c.list[i].body as ClaimBody;
    if (hostIdx === null) { hostIdx = i; continue; }
    const bh = c.list[hostIdx].body as ClaimBody;
    const iRan = bi.ranHere !== null; const hRan = bh.ranHere !== null;
    if ((iRan && !hRan) || (iRan === hRan && c.list[i].idHex < c.list[hostIdx].idHex)) hostIdx = i;
  }
  const hostBody = body<ClaimBody>(hostIdx);

  const summary = body<SummaryBody>(latest(c, of('summary')));
  const renamedIdx = latest(c, of('renamed'), true);   // WHY by time: see latestByTime
  const renamed = body<RenamedBody>(renamedIdx);
  const segment = body<SegmentBody>(latest(c, of('segment')));

  const flags: Record<string, boolean> = {};
  const byName = new Map<string, number[]>();
  for (const i of of('flag')) { const n = (c.list[i].body as FlagBody).name; (byName.get(n) ?? byName.set(n, []).get(n)!).push(i); }
  const flagsAt: Record<string, number> = {};
  for (const name of [...byName.keys()].sort()) { const w = latest(c, byName.get(name) as number[])!; flags[name] = body<FlagBody>(w)!.on; flagsAt[name] = foldAt(c.list[w].entry.at); }

  // settings: per field, the newest edit wins (what a later edit had seen first, then the later signed time, then the lower id); a 'sticky' field is true once any device said so.
  // WHY an unfitting field is skipped: a `label` written under a project's key means nothing there, and must not be able to change what the project reads.
  const settings: Record<string, SettingValue> = {}; const settingsAt: Record<string, number> = {};
  const byField = new Map<string, number[]>();
  for (const i of of('setting')) { const b = c.list[i].body as SettingBody; if (b.known && fieldFits(b.field, chat)) (byField.get(b.field) ?? byField.set(b.field, []).get(b.field)!).push(i); }
  for (const f of [...byField.keys()].sort()) {
    const idx = byField.get(f) as number[];
    if (SETTING_FIELDS[f].merge === 'sticky') {
      const yes = idx.filter((i) => (c.list[i].body as SettingBody).value === true);
      settings[f] = yes.length > 0; settingsAt[f] = Math.min(...(yes.length > 0 ? yes : idx).map((i) => foldAt(c.list[i].entry.at)));
    } else { const w = latest(c, idx, true)!; settings[f] = body<SettingBody>(w)!.value as SettingValue; settingsAt[f] = foldAt(c.list[w].entry.at); }
  }

  const title = renamed ? renamed.title : summary?.title ?? null;
  return {
    chat,
    host: hostBody ? hostBody.host : null,
    hostEntry: hostIdx === null ? null : c.list[hostIdx].idHex,
    hostConflict: new Set(claims.map((i) => (c.list[i].body as ClaimBody).host)).size > 1,
    title,
    titleSource: renamed ? 'renamed' : summary?.title ? 'summary' : null,
    titleAt: renamedIdx === null ? 0 : foldAt(c.list[renamedIdx].entry.at),
    summary: summary ? { title: summary.title, projectId: summary.projectId, ...(summary.projectDir === undefined ? {} : { projectDir: summary.projectDir, projectRel: summary.projectRel ?? '' }), projectName: summary.projectName, lastLineAt: summary.lastLineAt, lines: summary.lines, replyEndLines: summary.replyEndLines, model: summary.model } : null,
    flags, flagsAt,
    segment: segment ? { segment: segment.segment, previousHead: segment.previousHead } : null,
    settings, settingsAt,
    waiting: c.waiting,
    unknownKinds: c.list.filter((e) => e.body === null && !ignore?.has(e.idHex)).length,
    entryCount: sorted.length,
  };
}

/**
 * The ids a NEW entry should list in `seen`: the entries no other held entry has seen (the log's tips). Listing them is what makes the new entry
 * later than all of them, so a rename made after seeing a rename wins over it instead of racing it. Only entries whose causes are all held are listed.
 */
export function headsOf(entries: readonly ParsedEntry[]): Buffer[] {
  const sorted = [...new Map(entries.map((e) => [e.idHex, e])).values()].sort(parseOrder);
  const c = close(sorted);
  const seenBy = new Set<string>();
  for (const e of c.list) for (const s of e.seenHex) seenBy.add(s);
  // WHY capped at MAX_SEEN (64): the roster's own limit on one entry. More than 64 simultaneous tips needs 64 devices writing at once; the lowest ids are kept.
  return c.list.filter((e) => !seenBy.has(e.idHex)).slice(0, MAX_SEEN).map((e) => Buffer.from(e.idHex, 'hex'));
}
