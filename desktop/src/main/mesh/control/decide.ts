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
//    the same on every device; decide takes its answer through `DecideRoster`. What decide keeps of rule 2 is what is about CHAT entries: an entry
//    signed by a removed device is void unless it lies inside the cut-off, and a host entry only counts if some remaining device vouches for its head.
//  * A removed device is never "re-added" under the same id (the roster refuses a second add of one key). Re-pairing makes a NEW device id, so the
//    prototype's "readded" exception is gone.
//  * Control entries cite only control entries (the real ControlLog writes `seen` from the control log alone), so there is one DAG here, not the
//    prototype's mixed roster+control one.
//  * The real entry envelope has no `version` field. The two per-version kinds that need one (`deleted`, `talk-only`) carry an optional `version` in
//    their body; null means the chat's main version. `restored` takes its version from the `deleted` entry it names.
//  * Deliberate forks: a takeover with `knowing: true` marks the version(s) it leads to as `deliberate` (2.7 "Versions": both stay, no archive prompt).
import { createHash } from 'node:crypto';
import type { ClaimBody, DeletedBody, FormatBody, BoundBody, RelationBody, ReleasedBody, RestoredBody, TakeoverBody, TalkOnlyBody } from './entries';
import { close, fold, inPast, parseOrder, type ChatControl, type Closed, type ParsedEntry } from './fold';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
// WHY a separator and a label: version ids are hashes of strings built from other ids; the label keeps them from colliding with any other hash in the Mesh.
export const rootVersionId = (chat: string, root: string): string => sha(`youcoded-mesh/v1/version\0${chat}\0v\0${root}`);
export const tailVersionId = (chat: string, takeover: string): string => sha(`youcoded-mesh/v1/version\0${chat}\0${takeover}\0tail`);

// ---------------------------------------------------------------------------------------------------------------- the roster, as decide needs it
/** What one device vouches that it holds for one chat, named in a removal's cut-off or in a witness (rule 2). */
export interface CutHeld { lastEntry: string | null; backed: string[] }
/** One EFFECTIVE removal (the roster has already settled which removals stand). `cutoff` is the remover's, `witnesses` are other devices' (valid ones only is NOT assumed: decide checks the signer). */
export interface RemovalInfo {
  id: string;
  /** The removed device (hex). */
  target: string;
  /** The device that signed the removal (hex). */
  by: string;
  cutoff: Record<string, CutHeld>;
  witnesses: Array<{ device: string; held: Record<string, CutHeld> }>;
}
export interface DecideRoster {
  /** Every device the roster introduced, member or removed (hex). */
  devices(): string[];
  /** Introduced by an effective add. An entry by a device that is not known is PARKED (rule 1), never dropped. */
  isKnown(device: string): boolean;
  /** Removed by an effective removal. */
  isRemoved(device: string): boolean;
  /** Effective removals of this device. */
  removalsOf(device: string): RemovalInfo[];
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
  roots?: string[];
  hostRemoved?: string;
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
  /** none: nothing to keep. waiting: the owner has not said yet. unfinished: only an unfinished reply (set aside). version: a finished reply, kept as a version. removed-with-version: the chat was deleted. */
  fate: 'none' | 'waiting' | 'unfinished' | 'version' | 'removed-with-version';
  version: string | null;
  release: string | null;
}
export interface Decision {
  chat: string;
  /** The id of the main version. It IS the chat id (round 15, C-12: "leave as is"; the other versions are named by their roots, rule 8). */
  main: string;
  versions: Record<string, VersionInfo>;
  /** Every root names its version for ever: SHA-256(chat, "v", root) -> the version that root belongs to now (rule 8). */
  aliases: Record<string, string>;
  tails: TailInfo[];
  /** Host entries: `host` = winning, `loser` = absorbed by a copy it is a prefix of (or an identical, higher-ranked one). */
  status: Record<string, 'host' | 'loser'>;
  entryVersion: Record<string, string>;
  relVoid: Record<string, string>;
  /** Host entries whose signer was removed and that no remaining device vouches for (rule 3). */
  unbacked: string[];
  /** Device -> member | removed, for every device the roster knows. */
  members: Record<string, 'member' | 'removed'>;
  /** Entries signed by a removed device and outside its cut-off (rule 2). Not monotone: an unwitnessed entry can become valid later. */
  void: string[];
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
  /** The chat-list row: fold.ts's, with host / hostEntry / hostConflict taken from this decision and void or parked entries left out. */
  control: ChatControl;
}
/** Non-enumerable helpers for tests and the notice code (kept off the data so two decisions compare with plain equality). */
export interface DecisionTools { isReady(id: string): boolean; isRemoved(device: string): boolean }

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

interface Cluster { entries: ParsedEntry[]; host: ParsedEntry; losers: ParsedEntry[]; roots: string[]; minRoot: string }

export function decide(chat: string, entriesIn: readonly ParsedEntry[], roster: DecideRoster): Decision & DecisionTools {
  // Rule 1: sort by id first, so nothing below depends on the order or duplication of the input.
  const distinct = new Map<string, ParsedEntry>();
  for (const e of entriesIn) if (!distinct.has(e.idHex)) distinct.set(e.idHex, e);
  const sorted = [...distinct.values()].sort(parseOrder);
  const all = distinct; // every held entry, valid or not (used for roots and for parents that are void)
  const c: Closed = close(sorted);
  const dev = (e: ParsedEntry): string => e.entry.device.toString('hex');
  const before = (a: string, b: string): boolean => { const ia = c.index.get(a); const ib = c.index.get(b); return ia !== undefined && ib !== undefined && inPast(c, ia, ib); };

  // Rule 1: an entry is READY when its signer is on the roster and every cause is ready. Others are parked, not dropped.
  const ready = new Set<string>();
  for (const e of c.list) if (roster.isKnown(dev(e)) && e.seenHex.every((s) => ready.has(s))) ready.add(e.idHex);

  // Rule 2 (the part about chat entries): the cut-off of a removal is the causal past of the `lastEntry` it names and that of every valid witness.
  const pastOf = (id: string): Set<string> => {
    const out = new Set<string>(); const i = c.index.get(id); if (i === undefined) return out;
    out.add(id);
    const row = c.anc[i];
    for (let w = 0; w < row.length; w++) { const bits = row[w]; if (!bits) continue; for (let b = 0; b < 32; b++) if (bits & (1 << b)) out.add(c.list[(w << 5) | b].idHex); }
    return out;
  };
  const witnessOk = (w: RemovalInfo['witnesses'][number], R: RemovalInfo): boolean => roster.isKnown(w.device) && w.device !== R.target && !roster.isRemoved(w.device);
  const cutMemo = new Map<string, Set<string>>();
  const cutSet = (R: RemovalInfo): Set<string> => {
    const hit = cutMemo.get(R.id); if (hit) return hit;
    const s = new Set<string>();
    const heads = [R.cutoff[chat]?.lastEntry, ...R.witnesses.filter((w) => witnessOk(w, R)).map((w) => w.held[chat]?.lastEntry)];
    for (const h of heads) if (h) for (const x of pastOf(h)) s.add(x);
    cutMemo.set(R.id, s); return s;
  };
  const isVoid = (e: ParsedEntry): boolean => roster.removalsOf(dev(e)).some((R) => !cutSet(R).has(e.idHex));
  const voidIds = new Set(sorted.filter(isVoid).map((e) => e.idHex));
  const valid = (e: ParsedEntry): boolean => ready.has(e.idHex) && !voidIds.has(e.idHex);
  let cv = c.list.filter(valid);

  // Rule 3: a host entry signed by a removed device counts only if some remaining device vouches (in the cut-off or a witness) that it holds that
  // entry's head lines. Only a device still in the set can vouch, since a removed device's copy is gone with it.
  const backedBy = (R: RemovalInfo): Set<string> => {
    const s = new Set<string>();
    if (!roster.isRemoved(R.by)) for (const x of R.cutoff[chat]?.backed ?? []) s.add(x);
    for (const w of R.witnesses) if (witnessOk(w, R)) for (const x of w.held[chat]?.backed ?? []) s.add(x);
    return s;
  };
  const unbacked: string[] = [];
  cv = cv.filter((e) => {
    if (!isHost(e)) return true;
    for (const R of roster.removalsOf(dev(e))) if (!backedBy(R).has(e.idHex)) { unbacked.push(e.idHex); return false; }
    return true;
  });

  // Rule 14: the latest entry of a kind; concurrent ones, the lower id.
  const latest = (es: ParsedEntry[]): ParsedEntry | null => {
    if (!es.length) return null;
    const mx = es.filter((e) => !es.some((o) => o !== e && before(e.idHex, o.idHex)));
    mx.sort((a, b) => cmp(a.idHex, b.idHex));
    return mx[0];
  };

  // Rule 5: relations. Of several for one pair, the lowest id (every device agrees on which).
  const rels = new Map<string, ParsedEntry>();
  for (const r of cv.filter((e) => e.body?.kind === 'relation')) {
    const b = r.body as RelationBody;
    const k = [b.a, b.b].sort().join('|');
    const have = rels.get(k);
    if (all.has(b.a) && all.has(b.b) && (!have || r.idHex < have.idHex)) rels.set(k, r);
  }
  const relOf = (a: string, b: string): RelationBody | undefined => rels.get([a, b].sort().join('|'))?.body as RelationBody | undefined;

  const hostEntries = cv.filter(isHost);
  // Rule 3: tips = host entries no valid takeover names as its parent. (NOT the "causally latest" ones: once a later entry has seen two concurrent
  // host entries the split between them would be forgotten, T12 F1.)
  const maximal = (Hs: ParsedEntry[]): ParsedEntry[] => { const par = new Set(Hs.flatMap(parentsOf)); return Hs.filter((e) => !par.has(e.idHex)); };
  // Rule 8: a root is the host entry reached by following `parent` links through EVERY known entry, valid or not; an unknown parent id is itself a root.
  const rootsOf = (e: ParsedEntry, seen = new Set<string>()): string[] => {
    if (seen.has(e.idHex)) return []; seen.add(e.idHex);
    const ps = parentsOf(e); if (!ps.length) return [e.idHex];
    const out = new Set<string>();
    for (const pid of ps) { const p = all.get(pid); if (!p) out.add(pid); else for (const r of rootsOf(p, seen)) out.add(r); }
    return [...out];
  };

  type Resolved = { none: true } | { pending: true; M: ParsedEntry[]; lastKnown: string | null } | { clusters: Cluster[]; M: ParsedEntry[] };
  const resolveHs = (Hs: ParsedEntry[]): Resolved => {
    const M = maximal(Hs).sort((a, b) => cmp(a.idHex, b.idHex));
    if (M.length === 0) return { none: true };
    const mkRoots = (es: ParsedEntry[]): { roots: string[]; minRoot: string } => { const roots = [...new Set(es.flatMap((x) => rootsOf(x)))].sort(); return { roots, minRoot: roots[0] }; };
    if (M.length === 1) return { clusters: [{ entries: [M[0]], host: M[0], losers: [], ...mkRoots([M[0]]) }], M };
    // Rule 5: every pair of tips needs a relation; until it has one the chat is pending.
    for (let i = 0; i < M.length; i++) for (let j = i + 1; j < M.length; j++) if (!relOf(M[i].idHex, M[j].idHex)) {
      const rest = Hs.filter((h) => !M.includes(h) && M.some((m) => parentsOf(m).includes(h.idHex)));
      const lk = latest(rest);
      return { pending: true, M, lastKnown: lk ? hostDev(lk) : null };
    }
    // Rule 6: a copy is absorbed only by a copy it is a prefix of, or an identical one ranked higher (a claim marked ran-here, then the lower id).
    const key = (e: ParsedEntry): [number, number] => { const h = headOf(e); return [h.segment, h.lines]; };
    const lt = (x: [number, number], y: [number, number]): boolean => x[0] < y[0] || (x[0] === y[0] && x[1] < y[1]);
    const rank = (e: ParsedEntry): [number, string] => [e.body?.kind === 'claim' && e.body.ranHere !== null ? 0 : 1, e.idHex];
    const better = (y: ParsedEntry, x: ParsedEntry): boolean => { const a = rank(y); const b = rank(x); return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]); };
    const dom = (y: ParsedEntry, x: ParsedEntry): boolean => {
      if (y === x) return false;
      const r = relOf(x.idHex, y.idHex); if (!r || !r.prefix) return false;
      const kx = key(x); const ky = key(y);
      return lt(kx, ky) || (!lt(ky, kx) && better(y, x));
    };
    const top = M.filter((x) => !M.some((y) => dom(y, x)));
    const clusters: Cluster[] = top.map((t) => ({ entries: [t], host: t, losers: [], roots: [], minRoot: '' }));
    for (const x of M.filter((m) => !top.includes(m))) {
      const doms = top.filter((t) => dom(t, x) || M.some((y) => dom(y, x) && dom(t, y))).sort((a, b) => cmp(a.idHex, b.idHex));
      const cl = clusters.find((q) => q.host === (doms[0] || top[0])) as Cluster;
      cl.entries.push(x); cl.losers.push(x);
    }
    // Rule 8: a version is named by its ROOTS, never by the current winner. The main one is the cluster with the lowest root.
    for (const cl of clusters) Object.assign(cl, mkRoots(cl.entries));
    clusters.sort((a, b) => cmp(a.minRoot, b.minRoot) || cmp(a.host.idHex, b.host.idHex));
    return { clusters, M };
  };

  // ---- per-version attributes need the version label of an entry ----
  const versions: Record<string, VersionInfo> = {};
  const aliases: Record<string, string> = {};
  const entryVersion: Record<string, string> = {};
  const status: Record<string, 'host' | 'loser'> = {};
  const relVoid = new Map<string, string>();
  const deliberateOf = new Set<string>(); // version ids made by a `knowing` takeover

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
      for (const m of res.M) entryVersion[m.idHex] = V;
    } else {
      const main = res.clusters[0];
      if (V === chat) {
        // Rule 8: every root names its cluster for ever (the alias table). The main version's id is the chat id.
        for (const cl of res.clusters) { const csid = cl === main ? chat : rootVersionId(chat, cl.minRoot); for (const r of cl.roots) aliases[rootVersionId(chat, r)] = csid; }
      }
      info.hostEntry = main.host.idHex; info.roots = main.roots;
      const hd = hostDev(main.host);
      // Rule 7: if the host's device is removed the version has no host and any device may take over.
      info.host = roster.isRemoved(hd) ? null : hd; if (roster.isRemoved(hd)) info.hostRemoved = hd;
      for (const e of main.entries) entryVersion[e.idHex] = V;
      for (const l of main.losers) relVoid.set(l.idHex, main.host.idHex);
      status[main.host.idHex] = 'host';
      if (main.host.body?.kind === 'takeover' && main.host.body.knowing) deliberateOf.add(V);
      for (const cl of res.clusters.slice(1)) {
        const cid = rootVersionId(chat, cl.minRoot);
        for (const e of cl.entries) entryVersion[e.idHex] = cid;
        for (const l of cl.losers) relVoid.set(l.idHex, cl.host.idHex);
        status[cl.host.idHex] = 'host';
        versions[cid] = { id: cid, host: null, hostEntry: null, pending: false, deleted: false, talkOnly: false, deliberate: false, fromSplit: [cl.minRoot], from: V, roots: cl.roots };
        if (cl.host.body?.kind === 'takeover' && cl.host.body.knowing) deliberateOf.add(cid);
        queue.push([cid, cl.entries]);
      }
    }
    versions[V] = Object.assign(versions[V] ?? ({} as VersionInfo), info);
  }
  for (const id of relVoid.keys()) status[id] = 'loser';

  // ---- attributes of a version ----
  const canonVersion = (v: string | null): string => { const x = v ?? chat; return versions[x] ? x : aliases[x] ?? x; };
  const verOf = (e: ParsedEntry): string => {
    const b = e.body;
    if (b?.kind === 'deleted' || b?.kind === 'talk-only') return canonVersion(b.version);
    if (b?.kind === 'restored') { const d = all.get(b.deleted); return d?.body?.kind === 'deleted' ? canonVersion(d.body.version) : chat; }
    return chat;
  };
  const lab = <T extends ParsedEntry>(v: string, kind: string): T[] => cv.filter((e) => e.body?.kind === kind && verOf(e) === v) as T[];
  const deletedOf = (v: string): boolean => {
    const ds = lab(v, 'deleted'); const undone = new Set<string>();
    // Rule 13: `restored` undoes EVERY `deleted` in its own causal past; a delete concurrent with a restore stays.
    for (const r of lab(v, 'restored')) for (const d of ds) if (before(d.idHex, r.idHex)) undone.add(d.idHex);
    return ds.some((d) => !undone.has(d.idHex));
  };

  // ---- Rule 10: tails and who owes them ----
  const tails: TailInfo[] = [];
  const releasedAll = cv.filter((e) => e.body?.kind === 'released');
  const addTail = (E: ParsedEntry, owner: string | null, isLoser: boolean): void => {
    const ver = entryVersion[E.idHex] ?? chat;
    // Rule 10c: `role` tells apart the two tails one device can owe for one takeover.
    const role = isLoser ? 'self' : 'parent';
    // Rule 10: keyed by (takeover, owner, role); a removed device's own release counts only if inside its cut-off (void entries are already out of cv).
    const rs = releasedAll.filter((r) => { const b = r.body as ReleasedBody; return b.takeover === E.idHex && b.role === role && b.owner === owner && (dev(r) === owner || (owner !== null && roster.isRemoved(owner))); });
    let fate: TailInfo['fate']; let tv: string | null = null; let rel: ParsedEntry | null = null;
    if (!rs.length) fate = (E.body?.kind === 'takeover' && E.body.reason === 'chip' && !isLoser) ? 'none' : 'waiting';
    else {
      // Of several valid releases for one key the longest tail wins, ties by lower id.
      rs.sort((a, b) => (b.body as ReleasedBody).tailLines - (a.body as ReleasedBody).tailLines || cmp(a.idHex, b.idHex));
      rel = rs[0]; const rb = rel.body as ReleasedBody;
      fate = rb.tailLines === 0 ? 'none' : rb.lastReplyEndInTail === null ? 'unfinished' : 'version';
    }
    if (deletedOf(ver)) { if (fate !== 'none') fate = 'removed-with-version'; }
    else if (fate === 'version' && rel) {
      // A tail with a finished reply becomes a second version (never thrown away).
      tv = tailVersionId(chat, E.idHex);
      const prior = versions[tv];
      versions[tv] = Object.assign(prior ?? ({} as VersionInfo), { id: tv, host: null, hostEntry: null, pending: false, deleted: false, talkOnly: false, deliberate: E.body?.kind === 'takeover' && E.body.knowing, tail: true, rel: rel.idHex, roots: [E.idHex], from: ver, atLines: headOf(E).lines, upTo: (rel.body as ReleasedBody).lastReplyEndInTail });
    }
    tails.push({ entry: E.idHex, by: hostDev(E), kind: E.body?.kind === 'takeover' ? 'takeover' : 'claim', owner, loser: isLoser, fate, version: tv, release: rel ? rel.idHex : null });
  };
  // Rule 10a: a host entry owes a release when it is NOT on the winning lineage of its version, even if it was never a frontier loser. Per author
  // only the latest such entry owes.
  const loserSet = new Set(relVoid.keys());
  {
    const lineage = new Set<string>(); const byId = new Map(hostEntries.map((h) => [h.idHex, h]));
    for (const [id, st] of Object.entries(status)) if (st === 'host') { const st2: Array<ParsedEntry | undefined> = [byId.get(id)]; while (st2.length) { const x = st2.pop(); if (!x || lineage.has(x.idHex)) continue; lineage.add(x.idHex); for (const p of parentsOf(x)) st2.push(byId.get(p)); } }
    const pendingV = new Set(Object.entries(versions).filter(([, v]) => v.pending).map(([k]) => k));
    const off = hostEntries.filter((h) => !lineage.has(h.idHex) && !pendingV.has(entryVersion[h.idHex]));
    const byAuthor = new Map<string, ParsedEntry[]>();
    for (const h of off) { const a = hostDev(h); (byAuthor.get(a) ?? byAuthor.set(a, []).get(a)!).push(h); }
    for (const es of byAuthor.values()) { const l = latest(es); if (l) loserSet.add(l.idHex); }
  }
  for (const E of hostEntries) {
    if (loserSet.has(E.idHex)) addTail(E, hostDev(E), true);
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

  // The chat-list row. Entries that are void or parked do not count; they stay in the causal order.
  const ignore = new Set(sorted.filter((e) => !valid(e)).map((e) => e.idHex));
  const control = fold(chat, sorted, ignore);
  const mainV = versions[chat];
  const rowHost = mainV.host === 'pending' ? mainV.lastKnownHost ?? null : mainV.host ?? (mainV.hostRemoved ?? null);
  control.host = rowHost; control.hostEntry = mainV.hostEntry;
  control.hostConflict = mainV.pending || Object.values(versions).filter((v) => !v.tail).length > 1;

  const out: Decision = {
    chat, main: chat, versions, aliases, tails, status, entryVersion, relVoid: Object.fromEntries(relVoid), unbacked: unbacked.sort(), members,
    void: [...voidIds].sort(), parked, takeover: anyPending ? 'pending' : anyTakeover ? 'settled' : 'none',
    minAppVersion: fm.length ? Math.max(...fm) : null, runtimeSessionId: bound ? (bound.body as BoundBody).runtimeSessionId : null, leftLive, control,
  };
  Object.defineProperty(out, 'isReady', { value: (id: string) => ready.has(id), enumerable: false });
  Object.defineProperty(out, 'isRemoved', { value: (d: string) => roster.isRemoved(d), enumerable: false });
  return out as Decision & DecisionTools;
}

export type { DeletedBody, RestoredBody };
