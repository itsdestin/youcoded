// decide: the host-change rules of design 5.4 (Phase 5), as ONE pure function.
//
//   decide(chat, entries, roster) -> who hosts the chat, whether a takeover is settled or pending, which version is "the chat" and which are
//   "second versions", who still owes what tail, whether the chat is deleted, and the chat-list row (fold.ts) with the host fields overridden.
//
// PURE: no clock, no disk, no network. The same SET of entries and the same roster give the same answer on every device, in any arrival order and with
// any duplication (decide.test.ts sorts and shuffles; decide-fuzz.test.ts runs the Phase 0 fuzzer against THIS function). An entry's `at` is never read.
//
// This is a port of the Phase 0 prototype `T12b/decide.mjs` (closed in simulation, 0 lost replies in 340,000 runs) with every T12b rule switched ON
// ("FIXED" profile) and the prototype's experiment switches deleted. A builder must keep every rule, including the ones that look redundant
// (design 5.4: "several rules rest on one to three simulator seeds each"). The numbers below are the rule numbers of 5.4.
//
// WHAT CHANGED FROM THE PROTOTYPE, and why (each is listed in the Phase 5 report):
//  * Rule 2 (the roster replay: tenure, mutual removals, cycles) is NOT here. crypto/roster.ts (RosterVerifier) already settles which removals stand,
//    the same on every device; decide takes its answer through `DecideRoster`.
//  * A REMOVED DEVICE'S PAST (2026-12-22, replaces rule 2's cut-off and rule 3's "vouched for"): every chat entry it wrote that a member device holds
//    counts, for ever. Removing an old laptop must not take away the titles and history of what was done on it. Nothing ever wrote the cut-off, so the
//    old rule voided everything. What a removed device writes AFTERWARDS is stopped where it arrives: entries are only accepted from current devices.
//  * The one thing removal changes here: a split never WAITS for a removed device (rule 5 below).
//  * A removed device is never "re-added" under the same id (the roster refuses a second add of one key). Re-pairing makes a NEW device id, so the
//    prototype's "readded" exception is gone.
//  * Control entries cite only control entries (the real ControlLog writes `seen` from the control log alone), so there is one DAG here, not the
//    prototype's mixed roster+control one.
//  * The real entry envelope has no `version` field. The two per-version kinds that need one (`deleted`, `talk-only`) carry an optional `version` in
//    their body; null means the chat's main version. `restored` takes its version from the `deleted` entry it names.
//  * Deliberate forks: a takeover with `knowing: true` marks the version(s) it leads to as `deliberate` (2.7 "Versions": both stay, no archive prompt).
import { createHash } from 'node:crypto';
import type { ClaimBody, DeletedBody, FormatBody, BoundBody, RelationBody, ReleasedBody, RestoredBody, TakeoverBody, TalkOnlyBody } from './entries';
import { acceptsCombineRelation, combineOf, orderPair } from './combine';
import { close, fold, inPast, parseOrder, type ChatControl, type Closed, type ParsedEntry } from './fold';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
// WHY a separator and a label: version ids are hashes of strings built from other ids; the label keeps them from colliding with any other hash in the Mesh.
export const rootVersionId = (chat: string, root: string): string => sha(`youcoded-mesh/v1/version\0${chat}\0v\0${root}`);
export const tailVersionId = (chat: string, takeover: string): string => sha(`youcoded-mesh/v1/version\0${chat}\0${takeover}\0tail`);

// ---------------------------------------------------------------------------------------------------------------- the roster, as decide needs it
export interface DecideRoster {
  /** Every device the roster introduced, member or removed (hex). */
  devices(): string[];
  /** Introduced by an effective add. An entry by a device that is not known is PARKED (rule 1), never dropped. */
  isKnown(device: string): boolean;
  /** Removed by an effective removal. */
  isRemoved(device: string): boolean;
}

// ---------------------------------------------------------------------------------------------------------------- the answer
export interface VersionInfo {
  id: string;
  /** Device id (hex); `'pending'` when the chat cannot be settled yet (rule 5); null when the version has no host (none yet, or the host was removed, rule 7). */
  host: string | 'pending' | null;
  hostEntry: string | null;
  pending: boolean;
  /** Pending only: the tips that still need a `relation`. */
  candidates?: string[];
  /** Pending only: the host before the split, which a message typed here still goes to (rule 5). */
  lastKnownHost?: string | null;
  /** The entries that DEFINE this version (rule 8): the first host entry of its line, one per branch it came from. A shown id is `rootVersionId(chat, one of these)`. */
  roots?: string[];
  /** An id that always names THIS branch, even for the main version (whose `id` is the chat id). A writer of `deleted` / `talk-only` names this, never the chat id (design 5.4 rule 13, review F2b). */
  stableId?: string;
  hostRemoved?: string;
  /** A second version that lost to a person's "Continue here" (the order rule). Its lines are kept whole on whoever holds them. */
  passedOver?: boolean;
  /** Main version only: host entries that are settled by the order rule but not yet compared by a relation. */
  compare?: string[];
  /** A version made out of a finished tail (rule 10). */
  tail?: boolean;
  rel?: string;
  from?: string;
  atLines?: number;
  upTo?: number | null;
  fromSplit?: string[];
  deleted: boolean;
  talkOnly: boolean;
  /** Made by "Continue from here as a new version" (takeover `knowing`): both stay, no archive prompt (2.7). */
  deliberate: boolean;
}
export interface TailInfo {
  /** The takeover (or losing host entry) the tail hangs on. */
  entry: string;
  /** The device that wrote the takeover (or losing claim) the tail hangs on, and which kind of entry it is. */
  by: string;
  kind: 'claim' | 'takeover';
  /** Whose lines they are (device hex), or null when the takeover named no parent. */
  owner: string | null;
  /** True: the owner's own losing host entry (role `self`); false: lines beyond a takeover point (role `parent`). */
  loser: boolean;
  /** The entry is on the winning lineage of its version (the host entry or one of its ancestors). A takeover that is not never moved the chat, so no "continued on X" is shown for it. */
  onLineage: boolean;
  /** none: nothing to keep. waiting: the owner has not said yet. unfinished: only an unfinished reply (set aside). version: a finished reply, kept as a version. removed-with-version: the chat was deleted. */
  fate: 'none' | 'waiting' | 'unfinished' | 'version' | 'removed-with-version';
  version: string | null;
  release: string | null;
}
export interface Decision {
  chat: string;
  /** The id of the main version. It IS the chat id (round 15, C-12: "leave as is"); the other versions are named by the first entry of their branch (rule 8). Which branch is main is the one with the lowest root, then the lowest branch entry: content that later entries cannot change. */
  main: string;
  versions: Record<string, VersionInfo>;
  /** Every root names its version for ever: SHA-256(chat, "v", root) -> the version that root belongs to now (rule 8). */
  aliases: Record<string, string>;
  tails: TailInfo[];
  /** Host entries: `host` = winning, `loser` = absorbed by a copy it is a prefix of (or an identical, higher-ranked one). */
  status: Record<string, 'host' | 'loser'>;
  entryVersion: Record<string, string>;
  relVoid: Record<string, string>;
  /** Device -> member | removed, for every device the roster knows. */
  members: Record<string, 'member' | 'removed'>;
  /** Entries held but not applied: the signer is not on the roster yet, or a cause is missing (rule 1). They apply as soon as that arrives. */
  parked: string[];
  /** 'none': no takeover entry is valid. 'pending': some version cannot be settled yet. 'settled': otherwise. */
  takeover: 'none' | 'pending' | 'settled';
  /** The highest valid `format` (rule 14): it never goes down. */
  minAppVersion: number | null;
  /** The latest valid `bound` (rule 14 style). */
  runtimeSessionId: string | null;
  /** Round 15, C-10: versions that stay live although another version of the chat was deleted (the deleter had not seen them). The list labels the row so it does not look like a ghost. */
  leftLive: string[];
  /** The chat-list row: fold.ts's, with host / hostEntry / hostConflict taken from this decision and parked entries left out. */
  control: ChatControl;
}
/** Non-enumerable helpers for tests and the notice code (kept off the data so two decisions compare with plain equality). */
export interface DecisionTools { isReady(id: string): boolean; isRemoved(device: string): boolean; /** was entry `a` written having seen entry `b` (directly or through others)? */ isAfter(a: string, b: string): boolean }

type HostBody = ClaimBody | TakeoverBody;
const HOST_KINDS = new Set(['claim', 'takeover']);
const hb = (e: ParsedEntry): HostBody => e.body as HostBody;
const hostDev = (e: ParsedEntry): string => (hb(e).kind === 'claim' ? (hb(e) as ClaimBody).host : (hb(e) as TakeoverBody).to);
const parentsOf = (e: ParsedEntry): string[] => (e.body?.kind === 'takeover' ? e.body.parent : []);
const headOf = (e: ParsedEntry): { segment: number; lines: number; hash: string } => {
  const b = hb(e);
  return b.kind === 'claim' ? b.head : { segment: b.segment, lines: b.atLines, hash: b.atHash };
};
const isHost = (e: ParsedEntry): boolean => !!e.body && HOST_KINDS.has(e.body.kind);

interface Cluster { entries: ParsedEntry[]; host: ParsedEntry; losers: ParsedEntry[]; roots: string[]; minRoot: string; branches: string[]; minBranch: string; /** every host entry (and unknown parent id) in this cluster's lines: its tips and all their ancestors */ closure: Set<string>; /** the unique key the version id is made from */ key: string }

export function decide(chat: string, entriesIn: readonly ParsedEntry[], roster: DecideRoster): Decision & DecisionTools {
  // Rule 1: sort by id first, so nothing below depends on the order or duplication of the input.
  const distinct = new Map<string, ParsedEntry>();
  for (const e of entriesIn) if (!distinct.has(e.idHex)) distinct.set(e.idHex, e);
  const sorted = [...distinct.values()].sort(parseOrder);
  const all = distinct; // every held entry, ready or parked (used for roots and for parents that are not applied yet)
  const c: Closed = close(sorted);
  const dev = (e: ParsedEntry): string => e.entry.device.toString('hex');
  const before = (a: string, b: string): boolean => { const ia = c.index.get(a); const ib = c.index.get(b); return ia !== undefined && ib !== undefined && inPast(c, ia, ib); };

  // Rule 1: an entry is READY when its signer is on the roster and every cause is ready. Others are parked, not dropped.
  const ready = new Set<string>();
  for (const e of c.list) if (roster.isKnown(dev(e)) && e.seenHex.every((s) => ready.has(s))) ready.add(e.idHex);

  // Every ready entry counts, whether or not its writer has since been removed (see the header, "a removed device's past").
  const valid = (e: ParsedEntry): boolean => ready.has(e.idHex);
  const cv = c.list.filter(valid);

  // Rule 14: the latest entry of a kind; concurrent ones, the lower id.
  const latest = (es: ParsedEntry[]): ParsedEntry | null => {
    if (!es.length) return null;
    const mx = es.filter((e) => !es.some((o) => o !== e && before(e.idHex, o.idHex)));
    mx.sort((a, b) => cmp(a.idHex, b.idHex));
    return mx[0];
  };

  // Rule 5: relations. Of several for one pair, the lowest id (every device agrees on which).
  // WHY a combine-basis relation is filtered hard (independent review F2, F3, F4, R7): it can absorb a copy, so it counts only when
  //  * both claims it names are claims of this chat that count (in `cv`) carrying a current-rule `combine`;
  //  * it is signed by the host of the LONGER claim (the one device that can have checked the shorter against its own copy), and says nothing impossible on the
  //    face of the two heads (equal counts need equal hashes; an empty copy is a prefix of nothing) -- acceptsCombineRelation;
  //  * the longer claim's device has not since claimed a SHORTER copy (a restore from an old backup): the winner no longer contains what it absorbed, so the
  //    verdict is void and the pair is unrelated again (the chat shows `checking`; the absorbed copy is not hidden by a stale verdict).
  // A raw-basis relation for a pair whose claims BOTH carry a current `combine` is ignored (mixed bases made the order cycle and decide throw).
  const validClaims = new Map(cv.filter((e) => e.body?.kind === 'claim').map((e) => [e.idHex, e]));
  const shortenedLater = (long: ParsedEntry): boolean => {
    const lc = combineOf(long); if (!lc) return false;
    for (const x of validClaims.values()) { const xc = combineOf(x); if (xc && xc.claim.host === lc.claim.host && xc.head.lines < lc.head.lines && before(long.idHex, x.idHex)) return true; }
    return false;
  };
  const rels = new Map<string, ParsedEntry>();
  for (const r of cv.filter((e) => e.body?.kind === 'relation')) {
    const b = r.body as RelationBody;
    const k = [b.a, b.b].sort().join('|');
    const have = rels.get(k);
    if (have && have.idHex < r.idHex) continue;
    if (b.basis === 'combine') {
      const A = validClaims.get(b.a); const B = validClaims.get(b.b);
      if (!acceptsCombineRelation(b, A, B, dev(r))) continue;
      const ord = orderPair(A as ParsedEntry, B as ParsedEntry) as [ParsedEntry, ParsedEntry];
      if (shortenedLater(ord[1])) continue;
    } else if (combineOf(all.get(b.a)) && combineOf(all.get(b.b))) continue;
    if (all.has(b.a) && all.has(b.b)) rels.set(k, r);
  }
  const relOf = (a: string, b: string): RelationBody | undefined => rels.get([a, b].sort().join('|'))?.body as RelationBody | undefined;

  const hostEntries = cv.filter(isHost);
  // Rule 3: tips = host entries no valid takeover names as its parent. (NOT the "causally latest" ones: once a later entry has seen two concurrent
  // host entries the split between them would be forgotten, T12 F1.)
  const maximal = (Hs: ParsedEntry[]): ParsedEntry[] => { const par = new Set(Hs.flatMap(parentsOf)); return Hs.filter((e) => !par.has(e.idHex)); };
  const ancMemo = new Map<string, Set<string>>();
  const hostAncestors = (id: string): Set<string> => {
    const hit = ancMemo.get(id); if (hit) return hit;
    const out = new Set<string>(); const st = [id];
    while (st.length) { const x = all.get(st.pop() as string); if (x) for (const p of parentsOf(x)) if (!out.has(p)) { out.add(p); st.push(p); } }
    ancMemo.set(id, out); return out;
  };

  // Rule 8: a ROOT is the host entry reached by following `parent` links through EVERY known entry, valid or not (an unknown parent id is itself a root).
  // A BRANCH is the first host entry of a line after its root: the child of the root on the path to this entry (the entry itself when its parent is a root or
  // unknown). Forks of ONE claim share a root but each has its own branch entry, and a branch entry never changes once written, so a version named by it
  // keeps its id however long the line grows (review F1, F2a).
  // ITERATIVE with a memo (review F4): a chain of thousands of takeovers must not overflow the stack, and every entry is visited once.
  const lineMemo = new Map<string, { roots: string[]; branches: string[] }>();
  const lineOf = (start: ParsedEntry): { roots: string[]; branches: string[] } => {
    const stack: ParsedEntry[] = [start];
    while (stack.length) {
      const e = stack[stack.length - 1];
      if (lineMemo.has(e.idHex)) { stack.pop(); continue; }
      const ps = parentsOf(e);
      if (!ps.length) { lineMemo.set(e.idHex, { roots: [e.idHex], branches: [e.idHex] }); stack.pop(); continue; }
      let waiting = false;
      for (const pid of ps) { const p = all.get(pid); if (p && !lineMemo.has(pid)) { stack.push(p); waiting = true; } }
      if (waiting) continue;
      const roots = new Set<string>(); const branches = new Set<string>();
      for (const pid of ps) {
        const p = all.get(pid);
        if (!p) { roots.add(pid); branches.add(e.idHex); continue; }
        const li = lineMemo.get(pid) as { roots: string[]; branches: string[] };
        for (const r of li.roots) roots.add(r);
        if (parentsOf(p).length === 0) branches.add(e.idHex); else for (const x of li.branches) branches.add(x);
      }
      lineMemo.set(e.idHex, { roots: [...roots].sort(), branches: [...branches].sort() });
      stack.pop();
    }
    return lineMemo.get(start.idHex) as { roots: string[]; branches: string[] };
  };

  // The identity of a version (review F1, F2a, and forks that start deeper than the claim). A cluster's lines are its tips and all their ancestors; an entry
  // is EXCLUSIVE to a cluster when no other cluster's lines contain it. The cluster is named by the first exclusive entries of its lines (those whose parents are
  // not exclusive): the entry that STARTED this fork after the point where it left the others. Exclusive sets of two clusters never overlap, so ids are unique;
  // an entry never changes once written, so the id stays while the line grows; and every entry in the lines (shared ones too) is an alias for the cluster
  // that holds it, so an id made earlier, when the chat was still one line, keeps resolving.
  const assignKeys = (clusters: Cluster[]): void => {
    const count = new Map<string, number>();
    for (const cl of clusters) {
      const s = new Set<string>(cl.entries.map((x) => x.idHex));
      for (const x of cl.entries) for (const a of hostAncestors(x.idHex)) s.add(a);
      cl.closure = s; for (const x of s) count.set(x, (count.get(x) ?? 0) + 1);
    }
    for (const cl of clusters) {
      const excl = new Set([...cl.closure].filter((x) => count.get(x) === 1));
      const tops = [...excl].filter((x) => { const e = all.get(x); return (e ? parentsOf(e) : []).every((p) => !excl.has(p)); }).sort();
      // last resort (a tip that is also an ancestor of another cluster's tip through a parked entry): the winning host entry, unique but not stable
      cl.branches = tops.length ? tops : [cl.host.idHex]; cl.minBranch = cl.branches[0]; cl.key = cl.minBranch;
    }
  };

  // THE ORDER RULE (move rebuild step 5): for lines that split from the same entry (they share a root), the one holding a person's "Continue here" that the other
  // lacks wins, at any length. A move (`chip`) never counts. "Holds a set of Continue-heres that strictly contains the other's" and nothing looser: a strict
  // superset cannot go round in a circle, so every device reaches the same winner. The rule only picks which line is the chat; it drops nothing.
  const contMemo = new Map<string, Set<string>>();
  const continuesOf = (e: ParsedEntry): Set<string> => {
    let out = contMemo.get(e.idHex);
    if (!out) {
      out = new Set([e.idHex, ...hostAncestors(e.idHex)].filter((x) => { const h = all.get(x); return !!h && valid(h) && h.body?.kind === 'takeover' && h.body.reason !== 'chip'; }));
      contMemo.set(e.idHex, out);
    }
    return out;
  };
  const strictlyMore = (x: Set<string>, y: Set<string>): boolean => x.size > y.size && [...y].every((i) => x.has(i));
  const sharesRoot = (x: ParsedEntry, y: ParsedEntry): boolean => { const r = new Set(lineOf(x).roots); return lineOf(y).roots.some((i) => r.has(i)); };
  const beats = (x: ParsedEntry, y: ParsedEntry): boolean => x !== y && strictlyMore(continuesOf(x), continuesOf(y)) && sharesRoot(x, y);

  type Resolved = { none: true } | { pending: true; M: ParsedEntry[]; lastKnown: string | null } | { clusters: Cluster[]; M: ParsedEntry[]; compare: string[]; passedOver: Set<Cluster> };
  const resolveHs = (Hs: ParsedEntry[]): Resolved => {
    const M = maximal(Hs).sort((a, b) => cmp(a.idHex, b.idHex));
    if (M.length === 0) return { none: true };
    const mkRoots = (es: ParsedEntry[]): { roots: string[]; minRoot: string; branches: string[]; minBranch: string; key: string } => {
      const roots = [...new Set(es.flatMap((x) => lineOf(x).roots))].sort(); const branches = [...new Set(es.flatMap((x) => lineOf(x).branches))].sort();
      return { roots, minRoot: roots[0], branches, minBranch: branches[0], key: branches[0] };
    };
    if (M.length === 1) { const one: Cluster = { entries: [M[0]], host: M[0], losers: [], closure: new Set(), ...mkRoots([M[0]]) }; assignKeys([one]); return { clusters: [one], M, compare: [], passedOver: new Set() }; }
    // Rule 5: every pair of tips needs a relation; until it has one the chat is pending.
    // WHY not when either side's writer is removed: the relation is written by the device that wrote the longer side, and a removed device will never
    // write one, so the chat would stay unsettled for ever. Both sides then stand as versions (nothing hidden); a relation written later still merges them.
    // WHY not either when the order rule already puts one of the pair behind a third line: which line is the chat does not depend on that comparison. The pair is
    // still listed to be compared (`compare`), because a relation can prove the line behind adds nothing.
    const gone = (e: ParsedEntry): boolean => roster.isRemoved(hostDev(e));
    const behind = new Set(M.filter((x) => M.some((y) => beats(y, x))));
    const compare = new Set<string>();
    for (let i = 0; i < M.length; i++) for (let j = i + 1; j < M.length; j++) if (!relOf(M[i].idHex, M[j].idHex) && !gone(M[i]) && !gone(M[j])) {
      if (behind.has(M[i]) || behind.has(M[j])) { compare.add(M[i].idHex); compare.add(M[j].idHex); continue; }
      const rest = Hs.filter((h) => !M.includes(h) && M.some((m) => parentsOf(m).includes(h.idHex)));
      const lk = latest(rest);
      return { pending: true, M, lastKnown: lk ? hostDev(lk) : null };
    }
    // Rule 6: a copy is absorbed only by a copy it is a prefix of, or an identical one ranked higher (a claim marked ran-here, then the lower id).
    // WHY the order depends on the relation's basis: a combine-basis relation says "compared by the combine chain", so which copy is LONGER is
    // judged by counted lines too (a copy with extra invisible bookkeeping lines is not longer, it is the same chat; design 5.4 rule 5). Raw relations keep the raw order.
    const key = (e: ParsedEntry, combine: boolean): [number, number] => { if (combine) return [0, (combineOf(e) as { head: { lines: number } }).head.lines]; const h = headOf(e); return [h.segment, h.lines]; };
    const lt = (x: [number, number], y: [number, number]): boolean => x[0] < y[0] || (x[0] === y[0] && x[1] < y[1]);
    const rank = (e: ParsedEntry): [number, string] => [e.body?.kind === 'claim' && e.body.ranHere !== null ? 0 : 1, e.idHex];
    const better = (y: ParsedEntry, x: ParsedEntry): boolean => { const a = rank(y); const b = rank(x); return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]); };
    const dom = (y: ParsedEntry, x: ParsedEntry): boolean => {
      // a line never takes in one that beats it, however much longer it is: the person said to carry on from the other
      if (y === x || beats(x, y)) return false;
      const r = relOf(x.idHex, y.idHex); if (!r || !r.prefix) return false;
      const kx = key(x, r.basis === 'combine'); const ky = key(y, r.basis === 'combine');
      return lt(kx, ky) || (!lt(ky, kx) && (beats(y, x) || better(y, x)));
    };
    // WHY the fallback (review F3): with mixed bases the order could cycle and leave no copy on top; decide must never throw for any entry set a member can sign.
    // Every tip then stands as its own version: wrongly showing "two versions" is acceptable, wrongly absorbing a copy never is.
    const topRaw = M.filter((x) => !M.some((y) => dom(y, x)));
    const top = topRaw.length ? [...topRaw] : M;
    const clusters: Cluster[] = top.map((t) => ({ entries: [t], host: t, losers: [], roots: [], minRoot: '', branches: [], minBranch: '', closure: new Set(), key: '' }));
    for (const x of M.filter((m) => !top.includes(m))) {
      const doms = top.filter((t) => !beats(x, t) && (dom(t, x) || M.some((y) => dom(y, x) && dom(t, y)))).sort((a, b) => cmp(a.idHex, b.idHex));
      const into = doms[0] ?? (beats(x, top[0]) ? null : top[0]);
      // reached only through a line that x beats: x stands on its own (showing one version too many is safe, hiding one is not)
      if (into === null) { clusters.push({ entries: [x], host: x, losers: [], roots: [], minRoot: '', branches: [], minBranch: '', closure: new Set(), key: '' }); continue; }
      const cl = clusters.find((q) => q.host === into) as Cluster;
      cl.entries.push(x); cl.losers.push(x);
    }
    // Rule 8: a version is named by its ROOTS, never by the current winner. The main one is the cluster with the lowest root.
    for (const cl of clusters) Object.assign(cl, mkRoots(cl.entries));
    // WHICH cluster is "the chat" must be content that later entries cannot change (review F2a): lowest root, then lowest branch entry. (Not the current
    // winner's id, which changes with every entry written on that side.)
    assignKeys(clusters);
    // The order rule over whole clusters (a cluster has every Continue-here of the lines it took in); a cluster that another beats is never the chat.
    const contOf = (cl: Cluster): Set<string> => new Set(cl.entries.flatMap((e) => [...continuesOf(e)]));
    const passedOver = new Set(clusters.filter((x) => clusters.some((y) => strictlyMore(contOf(y), contOf(x)) && y.roots.some((r) => x.roots.includes(r)))));
    clusters.sort((a, b) => Number(passedOver.has(a)) - Number(passedOver.has(b)) || cmp(a.minRoot, b.minRoot) || cmp(a.minBranch, b.minBranch) || cmp(a.host.idHex, b.host.idHex));
    return { clusters, M, compare: [...compare].sort(), passedOver };
  };

  // ---- per-version attributes need the version label of an entry ----
  const versions: Record<string, VersionInfo> = {};
  const aliases: Record<string, string> = {};
  const entryVersion: Record<string, string> = {};
  const status: Record<string, 'host' | 'loser'> = {};
  const relVoid = new Map<string, string>();
  const deliberateOf = new Set<string>(); // version ids made by a `knowing` takeover

  // the clusters of the chat's own resolution, main first, for resolving what a `deleted` / `talk-only` entry meant (below)
  let topClusters: Array<{ id: string; entries: Set<string> }> = [];
  const queue: Array<[string, ParsedEntry[] | null]> = [[chat, null]];
  while (queue.length) {
    const [V, seeds] = queue.shift() as [string, ParsedEntry[] | null];
    // WHY all host entries belong to the chat's own version first: the real entry envelope carries no version label, so the chat's tips are resolved
    // together and the clusters that come out are the versions (a split-off cluster is re-resolved on its own from its seeds).
    const Hs = seeds ?? hostEntries;
    for (const h of Hs) if (!(h.idHex in entryVersion) || seeds === null) entryVersion[h.idHex] = V;
    const res = resolveHs(Hs);
    const info: VersionInfo = { id: V, host: null, hostEntry: null, pending: false, deleted: false, talkOnly: false, deliberate: false };
    if ('none' in res) { /* no host entries yet */ }
    else if ('pending' in res) {
      info.host = 'pending'; info.pending = true; info.candidates = res.M.map((m) => m.idHex); info.lastKnownHost = res.lastKnown;
      // WHY each unrelated tip gets its own provisional id and not the chat's: a delete written while the chat could not settle covers the chat (so a deleted
      // chat never comes back), but it must not later turn out to have "covered" a tip it never saw. Once the relations land the tip's version is found through
      // this same id (it is an alias of the cluster that holds the tip).
      for (const m of res.M) entryVersion[m.idHex] = rootVersionId(chat, lineOf(m).branches[0]);
    } else {
      const main = res.clusters[0];
      if (V === chat) {
        // Rule 8: every root names its cluster for ever (the alias table). The main version's id is the chat id.
        for (const cl of res.clusters) { const csid = cl === main ? chat : rootVersionId(chat, cl.key); for (const r of cl.closure) { const k = rootVersionId(chat, r); if (!(k in aliases)) aliases[k] = csid; } }
        // WHY roots too: an id made from a claim while it was still the only tip (branch = the claim itself) must keep resolving once the claim is taken over and its branch is the takeover. Forks sharing that root all share the alias; the first (the chat's own) cluster takes it.
        topClusters = res.clusters.map((cl) => ({ id: cl === main ? chat : rootVersionId(chat, cl.key), entries: new Set(cl.entries.map((x) => x.idHex)) }));
        info.stableId = rootVersionId(chat, main.key);
        if (res.compare.length) info.compare = res.compare;
      }
      info.hostEntry = main.host.idHex; info.roots = main.branches;
      const hd = hostDev(main.host);
      // Rule 7: if the host's device is removed the version has no host and any device may take over.
      info.host = roster.isRemoved(hd) ? null : hd; if (roster.isRemoved(hd)) info.hostRemoved = hd;
      for (const e of main.entries) entryVersion[e.idHex] = V;
      for (const l of main.losers) relVoid.set(l.idHex, main.host.idHex);
      status[main.host.idHex] = 'host';
      if (main.host.body?.kind === 'takeover' && main.host.body.knowing) deliberateOf.add(V);
      for (const cl of res.clusters.slice(1)) {
        const cid = rootVersionId(chat, cl.key);
        for (const e of cl.entries) entryVersion[e.idHex] = cid;
        for (const l of cl.losers) relVoid.set(l.idHex, cl.host.idHex);
        status[cl.host.idHex] = 'host';
        versions[cid] = { id: cid, host: null, hostEntry: null, pending: false, deleted: false, talkOnly: false, deliberate: false, fromSplit: [cl.minRoot], from: V, roots: cl.branches, stableId: cid, ...(res.passedOver.has(cl) ? { passedOver: true } : {}) };
        if (cl.host.body?.kind === 'takeover' && cl.host.body.knowing) deliberateOf.add(cid);
        queue.push([cid, cl.entries]);
      }
    }
    versions[V] = Object.assign(versions[V] ?? ({} as VersionInfo), info);
  }
  for (const id of relVoid.keys()) status[id] = 'loser';

  // ---- attributes of a version ----
  // WHICH version(s) a `deleted` / `talk-only` / `restored` entry is about (review F2b). Never "main, whatever is main now":
  //  * an explicit version id names that version (its `stableId`, an alias, or a tail id); one that does not resolve applies to nothing;
  //  * no version (null) means the versions holding the host entries this entry's author had SEEN: the host entries in its own causal past that nothing
  //    else in that past names as parent (its tips), each mapped to the cluster that holds it (or, if that tip was extended since, every cluster descended
  //    from it). Those entries are fixed for ever, so the answer cannot drift as the log grows;
  //  * no host entry in its past: the chat's main version;
  //  * `restored` takes the versions of the `deleted` it names.
  const hostIds = new Set(hostEntries.map((h) => h.idHex));
  const sharedOwners = new Map<string, string[]>();
  // A host entry that is not itself a tip (an older takeover or claim some tip descends from) belongs to the version of the first tip (main first) that
  // descends from it, not by default to "the chat": otherwise a delete of one version would later look as if it had covered a line it never saw.
  {
    const tipOwner = new Map<string, string>(); const ordered: Array<[string, string]> = [];
    for (const cl of topClusters) for (const t of [...cl.entries].sort()) { tipOwner.set(t, cl.id); ordered.push([t, cl.id]); }
    if (!topClusters.length && versions[chat]?.pending) for (const t of [...(versions[chat].candidates ?? [])].sort()) { tipOwner.set(t, entryVersion[t]); ordered.push([t, entryVersion[t]]); }
    if (ordered.length) for (const h of hostEntries) {
      if (tipOwner.has(h.idHex)) continue;
      const owners = [...new Set(ordered.filter(([t]) => hostAncestors(t).has(h.idHex)).map(([, v]) => v))];
      if (owners.length) { entryVersion[h.idHex] = owners[0]; sharedOwners.set(h.idHex, owners); }
    }
  }
  const pastVersions = (e: ParsedEntry): string[] => {
    const i = c.index.get(e.idHex); if (i === undefined) return [chat];
    if (!topClusters.length) return [chat];   // no host entry yet, or a chat that cannot settle yet: the whole chat as it stands
    const pastHosts: ParsedEntry[] = []; const row = c.anc[i];
    for (let w = 0; w < row.length; w++) { const bits = row[w]; if (!bits) continue; for (let b = 0; b < 32; b++) if (bits & (1 << b)) { const x = c.list[(w << 5) | b]; if (hostIds.has(x.idHex)) pastHosts.push(x); } }
    const named = new Set(pastHosts.flatMap(parentsOf));
    const out = new Set<string>();
    for (const h of pastHosts) {
      if (named.has(h.idHex)) continue;
      const own = topClusters.find((cl) => cl.entries.has(h.idHex));
      // a tip the author saw that has been extended since: EVERY version that continues from it is the conversation the author deleted, so a delete never
      // un-covers a line it covered while the chat was still one line (delete stability under growth)
      if (own) out.add(own.id); else for (const k of topClusters) if ([...k.entries].some((t) => hostAncestors(t).has(h.idHex))) out.add(k.id);
    }
    // WHY every version when the author had seen no host entry at all: it named the chat without seeing any conversation of it, so it cannot have meant one fork
    // rather than another, and covering only "the main one" would un-cover a line the delete covered while the chat was still one line.
    if (!pastHosts.length) return topClusters.map((cl) => cl.id).sort();
    return out.size ? [...out].sort() : [chat];
  };
  const verMemo = new Map<string, string[]>();
  const verSet = (e: ParsedEntry): string[] => {
    const b = e.body; let res: string[];
    // WHY an explicit version is not memoised: a tail version is created while tails are computed, and a delete naming it is asked about earlier than that.
    if ((b?.kind === 'deleted' || b?.kind === 'talk-only') && b.version !== null) { const x = b.version === chat || versions[b.version] ? b.version : aliases[b.version]; return x ? [x] : []; }
    const hit = verMemo.get(e.idHex); if (hit) return hit;
    // not memoised either: it follows the delete it names, which can name a version that does not exist yet
    if (b?.kind === 'restored') { const d = all.get(b.deleted); return d?.body?.kind === 'deleted' ? verSet(d) : pastVersions(e); }
    else res = pastVersions(e);
    verMemo.set(e.idHex, res); return res;
  };
  const lab = <T extends ParsedEntry>(v: string, kind: string): T[] => cv.filter((e) => e.body?.kind === kind && verSet(e).includes(v)) as T[];
  const restoredAll = cv.filter((e) => e.body?.kind === 'restored');
  const deleteKey = (d: ParsedEntry): string => { const v = (d.body as DeletedBody).version; return v === null ? '' : (v === chat || versions[v] ? v : aliases[v] ?? v); };
  const restoreKey = (r: ParsedEntry): string => { const n = all.get((r.body as RestoredBody).deleted); return n?.body?.kind === 'deleted' ? deleteKey(n) : ''; };
  const deletedOf = (v: string): boolean => {
    const ds = lab(v, 'deleted'); const undone = new Set<string>();
    // Rule 13: `restored` undoes EVERY `deleted` of the same version in its own causal past; a delete concurrent with a restore stays.
    // A restore undoes every delete ENTRY in its causal past that is of the same kind of name as the delete it names: a delete with no version (it means "what its
    // author saw") is undone by a restore of a delete with no version; a delete naming a version is undone by a restore of a delete naming that version. A delete
    // that covered two versions therefore comes back whole. Showing more is the safe direction.
    for (const r of restoredAll) { const rk = restoreKey(r); for (const d of ds) if (before(d.idHex, r.idHex) && deleteKey(d) === rk) undone.add(d.idHex); }
    return ds.some((d) => !undone.has(d.idHex));
  };

  // ---- Rule 10: tails and who owes them ----
  const tails: TailInfo[] = [];
  const lineage = new Set<string>(); // host entries on the winning lineage of their version (filled below, before any tail is read)
  const releasedAll = cv.filter((e) => e.body?.kind === 'released');
  const addTail = (E: ParsedEntry, owner: string | null, isLoser: boolean): void => {
    const ver = entryVersion[E.idHex] ?? chat;
    // Rule 10c: `role` tells apart the two tails one device can owe for one takeover.
    const role = isLoser ? 'self' : 'parent';
    // Rule 10: keyed by (takeover, owner, role); another device may speak for an owner that is removed.
    const rs = releasedAll.filter((r) => { const b = r.body as ReleasedBody; return b.takeover === E.idHex && b.role === role && b.owner === owner && (dev(r) === owner || (owner !== null && roster.isRemoved(owner))); });
    let fate: TailInfo['fate']; let tv: string | null = null; let rel: ParsedEntry | null = null;
    if (!rs.length) fate = (E.body?.kind === 'takeover' && E.body.reason === 'chip' && !isLoser) ? 'none' : 'waiting';
    else {
      // Of several valid releases for one key the longest tail wins, ties by lower id.
      rs.sort((a, b) => (b.body as ReleasedBody).tailLines - (a.body as ReleasedBody).tailLines || cmp(a.idHex, b.idHex));
      rel = rs[0]; const rb = rel.body as ReleasedBody;
      fate = rb.tailLines === 0 ? 'none' : rb.lastReplyEndInTail === null ? 'unfinished' : 'version';
      // Classification fails toward KEEPING (5.4 "Retention of tails"): if any valid release for this key says a reply finished, the tail is a version even when
      // a longer release for the same key says no reply finished (the two disagree; a finished reply is never thrown away).
      const finished = rs.filter((r) => { const b = r.body as ReleasedBody; return b.tailLines > 0 && b.lastReplyEndInTail !== null; });
      if (fate === 'unfinished' && finished.length) { rel = finished.sort((a, b) => ((b.body as ReleasedBody).lastReplyEndInTail as number) - ((a.body as ReleasedBody).lastReplyEndInTail as number) || cmp(a.idHex, b.idHex))[0]; fate = 'version'; }
    }
    if (deletedOf(ver)) { if (fate !== 'none') fate = 'removed-with-version'; }
    else if (fate === 'version' && rel) {
      // A tail with a finished reply becomes a second version (never thrown away).
      tv = tailVersionId(chat, E.idHex);
      const prior = versions[tv];
      versions[tv] = Object.assign(prior ?? ({} as VersionInfo), { id: tv, host: null, hostEntry: null, pending: false, deleted: false, talkOnly: false, deliberate: E.body?.kind === 'takeover' && E.body.knowing, tail: true, rel: rel.idHex, roots: [E.idHex], from: ver,
        // WHY 0 for a takeover naming several lines: the one it did not carry on from may differ from the start, so its second version is the whole line
        atLines: !isLoser && parentsOf(E).length > 1 ? 0 : headOf(E).lines, upTo: (rel.body as ReleasedBody).lastReplyEndInTail });
    }
    tails.push({ entry: E.idHex, onLineage: lineage.has(E.idHex), by: hostDev(E), kind: E.body?.kind === 'takeover' ? 'takeover' : 'claim', owner, loser: isLoser, fate, version: tv, release: rel ? rel.idHex : null });
  };
  // Rule 10a: a host entry owes a release when it is NOT on the winning lineage of its version, even if it was never a frontier loser. Per author
  // only the latest such entry owes.
  const loserSet = new Set(relVoid.keys());
  {
    const byId = new Map(hostEntries.map((h) => [h.idHex, h]));
    for (const [id, st] of Object.entries(status)) if (st === 'host') { const st2: Array<ParsedEntry | undefined> = [byId.get(id)]; while (st2.length) { const x = st2.pop(); if (!x || lineage.has(x.idHex)) continue; lineage.add(x.idHex); for (const p of parentsOf(x)) st2.push(byId.get(p)); } }
    const pendingV = new Set(Object.entries(versions).filter(([, v]) => v.pending).map(([k]) => k));
    const off = hostEntries.filter((h) => !lineage.has(h.idHex) && !pendingV.has(entryVersion[h.idHex]));
    const byAuthor = new Map<string, ParsedEntry[]>();
    for (const h of off) { const a = hostDev(h); (byAuthor.get(a) ?? byAuthor.set(a, []).get(a)!).push(h); }
    for (const es of byAuthor.values()) { const l = latest(es); if (l) loserSet.add(l.idHex); }
  }
  for (const E of hostEntries) {
    // An absorbed entry the winner itself descends from (through another device's takeover) owes no `self` tail: the lines it wrote are the winner's
    // own chain, and what lies past each takeover point is already owed as a `parent` tail (independent review D9).
    const absorbedBy = relVoid.get(E.idHex); const winner = absorbedBy === undefined ? undefined : all.get(absorbedBy);
    const winnerDescends = winner !== undefined && hostAncestors(winner.idHex).has(E.idHex);
    if (loserSet.has(E.idHex) && !winnerDescends) addTail(E, hostDev(E), true);
    // A takeover that itself LOST still ended its parent's hosting at its point: the parent's author still owes the tail beyond that point.
    if (E.body?.kind === 'takeover') {
      const ps = parentsOf(E);
      if (!ps.length) addTail(E, null, false);
      for (const pid of ps) { const P = all.get(pid); addTail(E, P && isHost(P) ? hostDev(P) : null, false); }
    }
  }
  tails.sort((a, b) => cmp(a.entry, b.entry) || cmp(String(a.owner), String(b.owner)) || cmp(String(a.loser), String(b.loser)));

  // ---- per-version attributes, once every version (tails included) exists ----
  for (const v of Object.keys(versions)) {
    const tk = latest(lab<ParsedEntry>(v, 'talk-only'));
    versions[v].talkOnly = tk ? (tk.body as TalkOnlyBody).on : false;
    versions[v].deleted = deletedOf(v);
    if (deliberateOf.has(v)) versions[v].deliberate = true;
  }
  // An older host entry that several versions continue from reads as belonging to a deleted one if any of them is deleted, so a delete never seems to have
  // un-covered a line it covered while the chat was still one line (the version of such an entry is a label for display; tails keep the first owner).
  for (const [h, owners] of sharedOwners) entryVersion[h] = owners.find((x) => versions[x]?.deleted) ?? owners[0];

  // Rule 14: `format` is the highest of all valid values; `bound` the latest.
  const fm = cv.filter((e) => e.body?.kind === 'format').map((e) => (e.body as FormatBody).minAppVersion);
  const bound = latest(cv.filter((e) => e.body?.kind === 'bound'));

  // Round 15, C-10: a delete does not reach a version its author never saw; that version stays live and is labelled.
  const anyDeleted = Object.values(versions).some((v) => v.deleted);
  const leftLive = anyDeleted ? Object.keys(versions).filter((k) => !versions[k].deleted && !versions[k].tail).sort() : [];

  const members: Record<string, 'member' | 'removed'> = {};
  for (const d of roster.devices().sort()) members[d] = roster.isRemoved(d) ? 'removed' : 'member';
  const parked = sorted.filter((e) => !ready.has(e.idHex)).map((e) => e.idHex);
  const anyTakeover = cv.some((e) => e.body?.kind === 'takeover');
  const anyPending = Object.values(versions).some((v) => v.pending);

  // The chat-list row. Parked entries do not count; they stay in the causal order.
  const ignore = new Set(sorted.filter((e) => !valid(e)).map((e) => e.idHex));
  const control = fold(chat, sorted, ignore);
  const mainV = versions[chat];
  const rowHost = mainV.host === 'pending' ? mainV.lastKnownHost ?? null : mainV.host ?? (mainV.hostRemoved ?? null);
  control.host = rowHost; control.hostEntry = mainV.hostEntry;
  control.hostConflict = mainV.pending || Object.values(versions).filter((v) => !v.tail).length > 1;

  const out: Decision = {
    chat, main: chat, versions, aliases, tails, status, entryVersion, relVoid: Object.fromEntries(relVoid), members, parked, takeover: anyPending ? 'pending' : anyTakeover ? 'settled' : 'none',
    minAppVersion: fm.length ? Math.max(...fm) : null, runtimeSessionId: bound ? (bound.body as BoundBody).runtimeSessionId : null, leftLive, control,
  };
  Object.defineProperty(out, 'isReady', { value: (id: string) => ready.has(id), enumerable: false });
  Object.defineProperty(out, 'isAfter', { value: (a: string, b: string) => before(b, a), enumerable: false });
  Object.defineProperty(out, 'isRemoved', { value: (d: string) => roster.isRemoved(d), enumerable: false });
  return out as Decision & DecisionTools;
}

export type { DeletedBody, RestoredBody };
