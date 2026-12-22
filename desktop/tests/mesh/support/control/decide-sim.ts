// TEST SUPPORT (never imported by production code): the Phase 0 "T12b" simulator and fuzzer, ported to run against the REAL `decide`
// (decide.ts), real signed control entries (entries.ts makeEntry) and the REAL roster (crypto/roster.ts RosterVerifier, via roster-view.ts).
// Source: docs/active/prototypes/2026-11-14-mesh-phase0/T12b/{sim,fuzz,t13}.mjs. Phase 5 exit line (design 10): re-run it against the real thing
// with the Phase 0 counts (100,000 old generator, 200,000 wide, 40,000 wide with re-add, the 4,374-case grid). decide-fuzz.test.ts runs it.
//
// HOW IT WORKS (unchanged from the prototype): devices hold line chains plus a pool of entries, driven by an explicit event list (so a failing run can
// be replayed). Every action a device takes is decided from that device's OWN `decide` view, never from global knowledge; only the oracle `check`
// reads global knowledge. The simulated DEVICE duties (set lines aside, write releases and relations, adopt) stand in for the replicator and the
// service; the thing under test is `decide`.
//
// DIFFERENCES FROM THE PROTOTYPE (each is deliberate, and listed in the Phase 5 report):
//  * Entries are real: signed, encoded, parsed back through the strict readers. Roster entries are real roster entries.
//  * The roster is the real RosterVerifier, so which removals stand is the roster's answer (mutual removal rule 'first-admitted').
//  * Control entries cite only control entries; roster entries cite only roster entries (the real two-log shape).
//  * "Re-add" (readdAll) is a re-PAIR: the removed device's lines move to a NEW device identity (the roster never re-adds a key).
//  * P5 (the clock) is a source check (decide never reads `at`), since changing `at` changes entry ids.
//  * Every T12b device duty and rule is ON (the prototype's FIXED profile); the LITERAL profile and the ablation switches are gone.
import { createHash } from 'node:crypto';
import { identityFromSecrets, type DeviceIdentity } from '../../../../src/main/mesh/crypto/identity';
import { RosterVerifier, makeAddEntry, makeGenesisEntry, makeRemoveEntry, seenForNextEntry, signEntry, type SignedEntry } from '../../../../src/main/mesh/crypto/roster';
import { MeshCryptoError } from '../../../../src/main/mesh/crypto/errors';
import { encodeEntry } from '../../../../src/main/mesh/crypto/roster';
import { makeEntry, readStored, type NewEntry } from '../../../../src/main/mesh/control/entries';
import { decide as realDecide, rootVersionId, tailVersionId, type DecideRoster } from '../../../../src/main/mesh/control/decide';
import type { ParsedEntry } from '../../../../src/main/mesh/control/fold';
import { makeHeld, rosterView } from '../../../../src/main/mesh/control/roster-view';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const sk = (o: unknown): unknown => Array.isArray(o) ? o.map(sk) : (o && typeof o === 'object') ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sk((o as any)[k])])) : o;
const canon = (o: unknown): string => JSON.stringify(sk(o));

const C = 'chat1';
/** Synthetic identities (fixed seeds, test only): the same device ids in every run, so a failing seed replays exactly. */
const IDS: DeviceIdentity[] = Array.from({ length: 24 }, (_, i) => identityFromSecrets(Buffer.alloc(32, i + 1), Buffer.alloc(32, i + 101)));
const HEX: string[] = IDS.map((i) => i.deviceId.toString('hex'));
const hexB = (h: string): Buffer => Buffer.from(h, 'hex');

// The device duties of the prototype's FIXED profile, all on.
const R = { loserRelease: true, anyOnBehalf: true, orphanClaim: true, adoptClaim: true, rosterGate: true, keepLonger: true, noOverwrite: true, selfParent: true, roleField: true, oldEra: true, reconcileAfterAdopt: true, hostNoPull: true, runFix: true, reversibleSetAside: true, lineageSetAside: true, backed: true };

/** The decide under test. A harness self-test swaps in a broken one to prove the oracle can fail. */
type DecideFn = (chat: string, es: ParsedEntry[], r: DecideRoster) => ReturnType<typeof realDecide>;
let DECIDE: DecideFn = realDecide;
export const setDecideImpl = (f: DecideFn | null): void => { DECIDE = f ?? realDecide; };

const W0 = (o: any): boolean => !!o.wide;
function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const ph = (chain: any[], n: number): string => sha(chain.slice(0, n).map((l) => l.id).join(','));
const lastEnd = (chain: any[]): number => { for (let i = chain.length - 1; i >= 0; i--) if (chain[i].end) return i + 1; return 0; };
const DAY = 86400000;

// ---------------------------------------------------------------------------------------------------------------- entries
/** A pool member: control entries carry `p` (what decide reads); roster entries carry `signed`. */
function wrapCtl(e: SignedEntry): any {
  const { entry, body } = readStored(encodeEntry(e));
  const idHex = entry.id.toString('hex'); const seenHex = entry.seen.map((s) => s.toString('hex'));
  const p: ParsedEntry = { entry, idHex, seenHex, body };
  return { id: idHex, kind: e.kind, device: entry.device.toString('hex'), chat: e.chat, seen: seenHex, body, p, roster: false, signed: e };
}
function wrapRoster(e: SignedEntry, subject: string): any {
  return { id: e.id.toString('hex'), kind: e.kind, device: subject, by: e.device.toString('hex'), seen: e.seen.map((s) => s.toString('hex')), body: e.body, roster: true, signed: e };
}
const isRoster = (e: any): boolean => e.roster === true;
const hostDev = (e: any): string => (e.kind === 'claim' ? e.body.host : e.body.to);
const headOf = (e: any): { segment: number; lines: number; hash: string } => (e.kind === 'claim' ? e.body.head : { segment: e.body.segment, lines: e.body.atLines, hash: e.body.atHash });
const parentsOf = (e: any): string[] => (e.kind === 'takeover' ? e.body.parent : []);

// ---------------------------------------------------------------------------------------------------------------- world
function makeWorld(cfg: any): any {
  const w: any = { cfg, t: 0, devs: [], part: null, snaps: {}, relSnaps: {}, replies: [], ctr: 0, seenVersionIds: new Set(), stat: { parkedMoments: 0, entries: 0 }, restores: [], notes: [], rcache: new Map(), readded: false };
  const n = cfg.n;
  for (let i = 0; i < n; i++) w.devs.push(newDev(w, i, cfg.skews[i % cfg.skews.length]));
  const d0 = w.devs[0]; d0.active = true;
  const init = [0, 1, 2, 3].map((k) => ({ id: 'g' + k, end: k % 2 === 1, era: 'init' }));
  emitRoster(w, d0, 'genesis', d0);
  const first = Math.min(n, 3);
  for (let i = 1; i < first; i++) { emitRoster(w, d0, 'add', w.devs[i]); pair(w, d0, w.devs[i]); }
  d0.chain = init.map((l) => ({ ...l }));
  claim(w, d0, true);
  for (let i = 1; i < first; i++) {
    const m = cfg.copies[i] || 'none'; const d = w.devs[i];
    if (m === 'none') continue;
    d.chain = init.map((l) => ({ ...l }));
    if (m === 'longer') d.chain.push({ id: 'x' + i + '.0', end: false, era: 'pre' + i }, { id: 'x' + i + '.1', end: true, era: 'pre' + i });
    if (m === 'diff') d.chain = init.slice(0, 2).map((l) => ({ ...l })).concat([{ id: 'y' + i + '.0', end: false, era: 'pre' + i }, { id: 'y' + i + '.1', end: true, era: 'pre' + i }]);
    claim(w, d, !!cfg.ranHere[i]);
  }
  return w;
}
function newDev(w: any, i: number, skew: number): any {
  return { i, id: HEX[i], ident: IDS[i], skew, pool: new Map(), chain: [], tails: {}, fenced: false, active: false, witnessed: new Set(), cache: null, lost: undefined };
}
const devOf = (w: any, hex: string): any => w.devs.find((d: any) => d.id === hex);
function pair(w: any, from: any, to: any): void { for (const [id, e] of from.pool) to.pool.set(id, e); to.active = true; to.cache = null; }
function claim(w: any, d: any, ran: boolean): any {
  const e = emitCtl(w, d, { kind: 'claim', host: hexB(d.id), ranHere: ran ? hexB(d.id) : null, head: { segment: 0, lines: d.chain.length, hash: ph(d.chain, d.chain.length) } });
  w.snaps[e.id] = d.chain.map((l: any) => l.id);
  return e;
}

// ---------------------------------------------------------------------------------------------------------------- roster state of one device
/**
 * The real RosterVerifier over the roster entries a device holds that it could actually HOLD (every cause held, signer introduced, signature good).
 * Entries the roster refuses are not part of its set (device-core parks them); they are retried when something new arrives. Memoised by the set of
 * ids, because many devices hold the same set.
 */
function rosterState(w: any, d: any): { verifier: RosterVerifier; list: SignedEntry[]; held: Set<string>; view: DecideRoster } {
  const ents = [...d.pool.values()].filter(isRoster).sort((a: any, b: any) => (a.id < b.id ? -1 : 1));
  const key = ents.map((e: any) => e.id).join(',');
  const hit = w.rcache.get(key); if (hit) return hit;
  const verifier = new RosterVerifier();
  const list: SignedEntry[] = []; const held = new Set<string>();
  let pending = ents.slice();
  for (let progress = true; progress && pending.length;) {
    progress = false;
    const next: any[] = [];
    for (const e of pending) {
      if (!e.seen.every((s: string) => held.has(s))) { next.push(e); continue; }
      try { verifier.add(e.signed); list.push(e.signed); held.add(e.id); progress = true; } catch (err) {
        // A refusal by the roster is an answer, not an error: the entry is not part of the set (yet). Anything else is a bug and propagates.
        if (!(err instanceof MeshCryptoError)) throw err;
        next.push(e);
      }
    }
    pending = next;
  }
  const out = { verifier, list, held, view: rosterView(verifier, list) };
  w.rcache.set(key, out);
  return out;
}
const rosterSeen = (w: any, d: any): Buffer[] => seenForNextEntry(rosterState(w, d).list, d.ident.deviceId);

function view(w: any, d: any): any {
  if (d.cache && d.cache.size === d.pool.size) return d.cache.out;
  const es = [...d.pool.values()].filter((e: any) => !isRoster(e)).map((e: any) => e.p as ParsedEntry);
  const rs = rosterState(w, d);
  const out: any = DECIDE(C, es, rs.view);
  d.cache = { size: d.pool.size, out, rs };
  if (out.parked.length) w.stat.parkedMoments++;
  const V = out; for (const id of Object.keys(V.versions)) if (id !== C) { w.seenVersionIds.add(id); (w.seenRoots ||= {})[id] ||= V.versions[id].roots || []; if (V.versions[id].rel) (w.seenRel ||= {})[id] ||= V.versions[id].rel; }
  if (Object.values(V.versions).some((x: any) => x.pending)) w.stat.pendingMoments = (w.stat.pendingMoments || 0) + 1;
  return out;
}
const mainV = (v: any): any => v.versions[v.main];
function frontier(w: any, d: any): Buffer[] {
  const v = view(w, d); const refd = new Set<string>();
  for (const e of d.pool.values()) if (!isRoster(e) && v.isReady(e.id)) for (const s of e.seen) refd.add(s);
  return [...d.pool.values()].filter((e: any) => !isRoster(e) && v.isReady(e.id) && !refd.has(e.id)).map((e: any) => e.id).sort().map(hexB);
}
function emitCtl(w: any, d: any, n: NewEntry): any {
  const seen = frontier(w, d);
  w.t++;
  const e = wrapCtl(makeEntry(d.ident, C, n, seen, 1e10 + w.t * 1000 + d.skew));
  d.pool.set(e.id, e); d.cache = null; w.stat.entries++;
  return e;
}
/** kind: genesis | add (subject = the new device) | remove (subject = the target). */
function emitRoster(w: any, d: any, kind: string, subject: any, cutoff?: any): any {
  w.t++; const at = 1e10 + w.t * 1000 + d.skew;
  let e: SignedEntry;
  if (kind === 'genesis') e = makeGenesisEntry(d.ident, d.id, 'test', at);
  else if (kind === 'add') e = makeAddEntry(d.ident, { name: subject.id, platform: 'test', signKey: subject.ident.signKey, agreeKey: subject.ident.agreeKey }, rosterSeen(w, d), at);
  else e = makeRemoveEntry(d.ident, subject.ident.deviceId, rosterSeen(w, d), at, cutoff);
  const x = wrapRoster(e, subject.id);
  d.pool.set(x.id, x); d.cache = null; w.stat.entries++;
  return x;
}
const reach = (w: any, a: any, b: any): boolean => !w.part || w.part[a.i] === w.part[b.i];
const closure = (pool: Map<string, any>, id: string): Set<string> => { const s = new Set<string>(); const st = [id]; while (st.length) { const e = pool.get(st.pop() as string); if (e) for (const p of e.seen) if (!s.has(p)) { s.add(p); st.push(p); } } return s; };

// ---------------------------------------------------------------------------------------------------------------- device duties
// Lines which wrote an era: initial lines belong to d0, 'preN' to device N.
const eraDev = (w: any, d: any, era: string): string | undefined => (era === 'init' ? HEX[0] : /^pre\d+$/.test(era) ? HEX[Number(era.slice(3))] : d.pool.get(era)?.device);
const isPrefix = (a: any[], b: any[]): boolean => a.length <= b.length && a.every((l, i) => l.id === b[i].id);
function lineageOf(d: any, V: any): Set<string> {
  const lin = new Set<string>(); const st = Object.entries(V.status).filter(([, x]) => x === 'host').map(([id]) => id);
  while (st.length) { const id = st.pop() as string; if (lin.has(id)) continue; lin.add(id); const e = d.pool.get(id); if (e) for (const q of parentsOf(e)) st.push(q); }
  return lin;
}
/** A device sets aside lines beyond an effective takeover's point that belong to an older era (5.4 rule 11). */
function reconcile(w: any, d: any): void {
  const v = view(w, d); const V = v;
  for (const [tid0, tl] of Object.entries<any>(d.tails)) {
    const tid = tid0.split('#')[0];
    if (!(V.relVoid[tid] || v.void.includes(tid) || V.unbacked.includes(tid) || !v.isReady(tid) || !lineageOf(d, V).has(tid))) continue;
    const T = d.pool.get(tid); if (!T) continue;
    if (d.chain.length >= T.body.atLines && ph(d.chain, T.body.atLines) === T.body.atHash) {
      const mine = d.chain.slice(T.body.atLines);
      const authorOwn = !mine.length || (() => { const e0 = d.pool.get(mine[0].era); return (e0 ? e0.device : eraDev(w, d, mine[0].era)) === T.body.to; })();
      if (authorOwn) { if (mine.length) (d.lost ||= {})[tid] = mine; d.chain = d.chain.slice(0, T.body.atLines).concat(tl); }
      else { const pre = (a: any[], b: any[]) => a.length <= b.length && a.every((l, i) => b[i].id === l.id); const base = d.chain.slice(0, T.body.atLines);
        if (pre(tl, mine)) { /* chain already holds the longer run */ } else if (pre(mine, tl)) d.chain = base.concat(tl); else { (d.lost ||= {})[tid + '#alt'] = tl; } }
      delete d.tails[tid0];
    }
  }
  for (const [tid, ls] of Object.entries<any>(d.lost || {})) {
    if (tid.includes('#')) continue;
    const T = d.pool.get(tid); if (!T || !v.isReady(tid) || v.void.includes(tid) || V.relVoid[tid]) continue;
    if (!lineageOf(d, V).has(tid)) continue;
    const n = T.body.atLines; if (!(d.chain.length >= n && ph(d.chain, n) === T.body.atHash)) continue;
    if (d.chain.length > n && !d.tails[tid]) d.tails[tid] = d.chain.slice(n);
    d.chain = d.chain.slice(0, n).concat(ls); delete d.lost[tid];
  }
  for (const E of d.pool.values()) {
    if (E.kind !== 'takeover' || E.chat !== C || !v.isReady(E.id) || v.void.includes(E.id) || V.relVoid[E.id]) continue;
    if (!lineageOf(d, V).has(E.id)) continue;
    if (Object.values<any>(V.versions).some((x) => x.pending && x.candidates.includes(E.id))) continue;
    const n = E.body.atLines;
    if (d.chain.length > n && ph(d.chain, n) === E.body.atHash) {
      const nxt = d.chain[n];
      if (nxt.era === E.id || closure(d.pool, nxt.era).has(E.id)) continue;
      // WHY the taker is included (it used to be skipped): a taker's chain can hold the OLD host's lines past its takeover point again (it set them aside, the takeover
      // stopped standing and they were put back, then it stood again). In the real store those lines sit in the old host's own copy, never in the taker's, so the
      // taker setting them aside again is what keeps its own copy only its own. Its own lines are never set aside.
      if (d.id === E.body.to && eraDev(w, d, nxt.era) === d.id) continue;
      const Ps = E.body.parent.map((x: string) => d.pool.get(x)).filter(Boolean);
      if (!Ps.length || !Ps.some((P: any) => eraDev(w, d, nxt.era) === hostDev(P))) continue;
      const nw = d.chain.slice(n); const old = d.tails[E.id];
      if (!old) d.tails[E.id] = nw;
      else { const pre = (a: any[], b: any[]) => a.length <= b.length && a.every((l, i) => b[i].id === l.id);
        if (pre(old, nw)) d.tails[E.id] = nw; else if (!pre(nw, old)) d.tails[E.id + '#' + nw.map((l: any) => l.id).join(',')] = nw; }
      d.chain = d.chain.slice(0, n);
    }
  }
}

// A witness records what the device held WHEN IT LEARNED of a removal (5.1). So it is taken atomically on first holding the removal.
function learnAll(w: any): void { for (const d of w.devs) if (d.active) witness(w, d); }
function applyEvent(w: any, ev: any): void { applyEvent0(w, ev); learnAll(w); }
function applyEvent0(w: any, ev: any): void {
  const devs = w.devs; const d = ev.d !== undefined ? devs[ev.d] : null;
  const rng = mulberry(ev.seed || 1);
  switch (ev.t) {
    case 'part': w.part = ev.groups; return;
    case 'heal': w.part = null; return;
    case 'sync': {
      const a = devs[ev.a], b = devs[ev.b]; if (a === b || !a.active || !b.active || !reach(w, a, b)) return;
      const ids = [...a.pool.keys()].sort(); const pick: string[] = [];
      for (const id of ids) { if (rng() < ev.frac) { pick.push(id); if (rng() < 0.2) pick.push(id); } }
      for (let i = pick.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [pick[i], pick[j]] = [pick[j], pick[i]]; }
      for (const id of pick) b.pool.set(id, a.pool.get(id));
      b.cache = null; view(w, b); reconcile(w, b);
      if (ev.lines && accepts(w, b, a)) { adopt(w, a, b, rng, ev.full); reconcile(w, b); }
      return;
    }
    case 'write': {
      if (!d || !d.active) return; reconcile(w, d); const v = view(w, d); const V = mainV(v);
      if (!V || V.host !== d.id || d.fenced || !d.chain.length) return;
      for (let k = 0; k < ev.k; k++) {
        const end = ev.fin && k === ev.k - 1; const id = d.id + '.' + (w.ctr++);
        d.chain.push({ id, end, era: V.hostEntry });
        if (end) w.replies.push({ id, w: d.id, E: V.hostEntry, p: d.chain.length, t: w.t });
      }
      d.cache = null; return;
    }
    case 'takeover': return takeover(w, d, ev);
    case 'release': return release(w, d);
    case 'relate': return relate(w, d);
    case 'witness': return witness(w, d);
    case 'onbehalf': return onbehalf(w, d);
    case 'rename': case 'flag': case 'talk': case 'format': case 'delete': case 'restore': return attr(w, d, ev);
    case 'add': {
      const n = devs[ev.n]; if (!d || !d.active || !n || n.active) return; const v = view(w, d);
      if (v.members[d.id] !== 'member') return;
      emitRoster(w, d, 'add', n); pair(w, d, n); return;
    }
    case 'remove': return doRemove(w, d, devs[ev.target]);
    // two devices each remove the other at the same moment, neither having seen the other's removal.
    case 'mutual': { const t = devs[ev.target]; if (!d || !t || d === t) return; doRemove(w, d, t); doRemove(w, t, d); return; }
    default: throw new Error('unknown event ' + ev.t);
  }
}
function doRemove(w: any, d: any, tg: any): void {
  if (!d || !d.active || !tg || tg === d) return; const v = view(w, d);
  if (v.members[d.id] !== 'member' || v.members[tg.id] !== 'member') return;
  const last = lastBy(w, d, tg.id);
  emitRoster(w, d, 'remove', tg, makeHeld({ [C]: { lastEntry: last, segment: 0, lines: d.chain.length, backed: backedList(w, d) } }));
}
// 5.2: a device takes lines only from a peer that is a member in ITS OWN view. (Control entries are still exchanged.)
function accepts(w: any, to: any, from: any): boolean { return view(w, to).members[from.id] === 'member'; }
function adopt(w: any, a: any, b: any, rng: () => number, full: boolean): void {
  reconcile(w, b);
  // The host of a version is the source of its lines and never copies another device's lines onto its own chain (rule 11e).
  const m = mainV(view(w, b)); if (m && m.host === b.id) return;
  if (isPrefix(b.chain, a.chain) && a.chain.length > b.chain.length) {
    const k = full ? a.chain.length : b.chain.length + 1 + Math.floor(rng() * (a.chain.length - b.chain.length));
    b.chain = a.chain.slice(0, k).map((l: any) => ({ ...l }));
  }
}
function backedList(w: any, d: any): string[] {
  const v = view(w, d); const out: string[] = [];
  for (const e of d.pool.values()) if ((e.kind === 'claim' || e.kind === 'takeover') && e.chat === C && v.isReady(e.id)) {
    const h = headOf(e); if (d.chain.length >= h.lines && ph(d.chain, h.lines) === h.hash) out.push(e.id);
  }
  return out.sort();
}
// The last CONTROL entry of `target` this device holds (a cut-off is a position in the chat's control log).
function lastBy(w: any, d: any, target: string): string | null {
  let best: string | null = null, bs = -1;
  for (const e of d.pool.values()) {
    if (isRoster(e) || e.device !== target) continue;
    const sz = closure(d.pool, e.id).size; if (sz > bs || (sz === bs && best !== null && e.id < best)) { bs = sz; best = e.id; }
  }
  return best;
}
// Rule 9 as an automatic duty (also run in settle): a member holding lines for a chat that has no valid host entry claims it.
function orphan(w: any, d: any): void {
  if (!d || !d.active || !d.chain.length) return;
  const v = view(w, d); const V = mainV(v);
  if (!V || V.pending || v.isRemoved(d.id) || v.members[d.id] !== 'member') return;
  if (V.hostEntry || v.unbacked.length) {
    // Rule 9 adopt: a member whose copy is not a prefix of any copy a valid host entry stands for writes a claim for what it holds.
    if (!w.readded) return;
    const mine = d.chain.map((l: any) => l.id); const memo = (d.adoptMemo ||= new Set()); const key = mine.join(',');
    if (memo.has(key)) return;
    const refs: string[][] = []; for (const e of d.pool.values()) if ((e.kind === 'claim' || e.kind === 'takeover') && e.chat === C && v.isReady(e.id) && !v.void.includes(e.id) && !v.unbacked.includes(e.id)) { if (w.snaps[e.id]) refs.push(w.snaps[e.id]); }
    // WHY the tie-break: two member devices holding the SAME diverging copy (a re-paired device and one that copied from it) each saw the other as the
    // reference and neither wrote the claim, so the copy stayed outside every version. Another device stands for mine only if its copy is longer, or
    // equal and its device id is lower; then exactly one of two identical copies claims. (A device-duty fix in the harness, not a decide rule.)
    for (const o of w.devs) if (o !== d && o.active && !v.isRemoved(o.id)) {
      const oc = o.chain.map((l: any) => l.id as string);
      if (oc.length > mine.length || (oc.length === mine.length && o.id < d.id)) refs.push(oc);
      for (const t of Object.values<any>(o.tails)) refs.push(o.chain.map((l: any) => l.id).concat(t.map((l: any) => l.id)));
    }
    const own: string[][] = []; for (const t of Object.values<any>(d.tails)) own.push(d.chain.concat(t).map((l: any) => l.id));
    const pre = (a: string[], b: string[]) => a.length <= b.length && a.every((id, i) => b[i] === id);
    if (refs.some((r) => pre(mine, r)) || own.some((r) => pre(mine, r))) return;
    memo.add(key); claim(w, d, false); d.fenced = false; return;
  }
  // one orphan claim per distinct copy per device
  const okey = 'orphan:' + d.chain.map((l: any) => l.id).join(','); const mm = (d.adoptMemo ||= new Set()); if (mm.has(okey)) return; mm.add(okey);
  claim(w, d, false); d.fenced = false;
}
/** The user re-pairs every device that ended up removed or unknown: a NEW device identity takes over its lines (the roster never re-adds a key). */
export function readdAll(w: any): number {
  w.readded = true;
  const m0 = w.devs.find((d: any) => d.active && view(w, d).members[d.id] === 'member'); if (!m0) return 0; let n = 0;
  for (const t of [...w.devs]) {
    if (!t.active || t === m0) continue; const v = view(w, m0); if (v.members[t.id] === 'member') continue;
    if (w.devs.length >= IDS.length) break;
    for (const [id, e] of t.pool) m0.pool.set(id, e); m0.cache = null; // the pairing handshake exchanges what both hold
    const nd = newDev(w, w.devs.length, t.skew); w.devs.push(nd);
    nd.chain = t.chain.map((l: any) => ({ ...l })); nd.tails = { ...t.tails }; nd.lost = t.lost ? { ...t.lost } : undefined;
    emitRoster(w, m0, 'add', nd); pair(w, m0, nd); t.active = false; n++;
  }
  return n;
}
function takeover(w: any, d: any, ev: any): void {
  if (!d || !d.active) return; const v = view(w, d); const V = mainV(v);
  if (!V || V.pending || v.isRemoved(d.id) || v.members[d.id] !== 'member') return;
  // Rule 9: the chat has no valid host entry at all and no takeover can name one as parent: write a fresh claim for what this device holds.
  if (!V.hostEntry && !v.unbacked.length) { if (d.chain.length === 0) return; claim(w, d, false); d.fenced = false; return; }
  if (V.host === d.id) return;
  if (d.chain.length === 0) return;
  let reason: string, n: number;
  if (V.host === null) { if (!V.hostRemoved && V.hostEntry) return; reason = 'host-removed'; n = lastEnd(d.chain); }
  else {
    const H = devOf(w, V.host); const reachable = H.active && reach(w, d, H);
    if (ev.why === 'chip' && reachable) {
      const hv = mainV(view(w, H));
      if (!hv || hv.host !== H.id || H.fenced) return;
      if (H.chain.length && !H.chain[H.chain.length - 1].end) return; // 2.7: waits for the running reply to end
      if (!isPrefix(d.chain, H.chain)) return;
      H.fenced = true; d.chain = H.chain.map((l: any) => ({ ...l })); n = H.chain.length; reason = 'chip';
      // the fenced host's frontier at fence time is known to the taker: copy its pool (it answers the fence message)
      for (const [id, e] of H.pool) d.pool.set(id, e); d.cache = null;
    } else if (!reachable) {
      reason = w.devs.some((o: any) => o !== d && o.active && reach(w, d, o)) ? 'host-offline' : 'no-connection'; n = lastEnd(d.chain);
    } else return;
  }
  const v2 = view(w, d); const V2 = mainV(v2); if (!V2) return;
  // realism gate (not a design rule): a device only takes over a version whose lines it actually holds up to the point.
  const refDev = V2.host ? devOf(w, V2.host) : null; if (!V2.hostEntry && !v2.unbacked.length) return;
  const refChain = (refDev ? refDev.chain.concat(Object.values<any>(refDev.tails).flat()) : []).map((l: any) => l.id);
  const snap = w.snaps[V2.hostEntry] || [];
  const mine = d.chain.slice(0, n).map((l: any) => l.id);
  const okPrefix = (ref: string[]) => mine.every((id: string, i: number) => ref[i] === id);
  if (V2.hostEntry && !(okPrefix(snap) || okPrefix(refChain))) return;
  // Rule 4: the takeover also names, as parents, this device's OWN host entries that are still tips.
  let parent: string[] = V2.hostEntry ? [V2.hostEntry] : [];
  const named = new Set<string>(); for (const e of d.pool.values()) if (e.kind === 'takeover') for (const p of e.body.parent) named.add(p);
  const own = [...d.pool.values()].filter((e: any) => (e.kind === 'claim' || e.kind === 'takeover') && e.chat === C && hostDev(e) === d.id && v2.isReady(e.id) && !v2.void.includes(e.id) && !named.has(e.id) && !parent.includes(e.id)).map((e: any) => e.id);
  if (own.length) parent = [...new Set([...parent, ...own])].sort();
  // WHY: entries.ts refuses a takeover with no parent unless it says 'host-removed' (control.test.ts proves a hostile one is refused loudly). The real host-change.takeOver
  // now says exactly this when no host entry is left to name (host-change-service.test.ts), so the simulated device does the same.
  if (!parent.length) reason = 'host-removed';
  const e = emitCtl(w, d, { kind: 'takeover', parent, to: hexB(d.id), segment: 0, atLines: n, atHash: ph(d.chain, n), reason: reason as any });
  if (d.chain.length > n) { d.tails[e.id] = d.chain.slice(n); d.chain = d.chain.slice(0, n); }
  d.fenced = false; w.snaps[e.id] = d.chain.map((l: any) => l.id);
}
function makeRelease(w: any, d: any, takeoverId: string, tail: any[], base: number, onBehalfOf: string | undefined, role: 'self' | 'parent'): any {
  let lastIdx = -1; tail.forEach((l, i) => { if (l.end) lastIdx = i; });
  const r = emitCtl(w, d, { kind: 'released', takeover: takeoverId, role, owner: hexB(onBehalfOf || d.id), segment: 0, tailLines: tail.length, tailHash: sha(tail.map((l) => l.id).join(',')), lastReplyEndInTail: lastIdx < 0 ? null : base + lastIdx + 1 });
  w.relSnaps[r.id] = tail.slice(0, lastIdx + 1).map((l) => l.id);
  return r;
}
function release(w: any, d: any): void {
  if (!d || !d.active) return; reconcile(w, d); const v = view(w, d); const V = v; if (v.isRemoved(d.id)) return;
  for (const t of V.tails) {
    if (t.owner !== d.id || t.fate !== 'waiting') continue;
    const E = d.pool.get(t.entry);
    if (t.loser) {
      const h = headOf(E);
      // the device's own lines may sit in the main chain OR in a set-aside tail kept under some takeover's id; use the longest that holds the head
      const best = ownLines(w, d, E, h, d.id, false);
      if (!best) continue;
      makeRelease(w, d, E.id, ownRun(w, d, best.slice(h.lines), d.id), h.lines, undefined, 'self'); d.fenced = true; continue;
    }
    const n = E.body.atLines;
    // set-aside lines are found by their chain (hash at the takeover point), not by which takeover id first set them aside
    const full = ownLines(w, d, E, { lines: n, hash: E.body.atHash }, d.id, true);
    let tail = full ? ownRun(w, d, full.slice(n), d.id) : null;
    if (!tail) { if (d.chain.length > n) continue; tail = []; }
    makeRelease(w, d, E.id, tail, n, undefined, 'parent');
  }
}
function relate(w: any, d: any): void {
  if (!d || !d.active) return; const v = view(w, d); const V = mainV(v); if (v.isRemoved(d.id)) return; if (!V || !V.pending) return;
  const M = V.candidates.map((id: string) => d.pool.get(id));
  const have = new Set<string>(); for (const e of d.pool.values()) if (e.kind === 'relation' && v.isReady(e.id) && !v.void.includes(e.id)) have.add([e.body.a, e.body.b].sort().join('|'));
  for (let i = 0; i < M.length; i++) for (let j = i + 1; j < M.length; j++) {
    const key = [M[i].id, M[j].id].sort().join('|'); if (have.has(key)) continue;
    let a = M[i], b = M[j]; let ha = headOf(a), hb = headOf(b);
    if (hb.lines > ha.lines) { [a, b] = [b, a]; [ha, hb] = [hb, ha]; } // a = longer copy
    // WHY the author of the longer head may speak without holding that copy: the real host-change.relations lets the host of the LONGER entry write the relation and
    // only compares ITS OWN copy with the shorter head (no copy at all reads as "not a prefix": two versions, nothing lost). Without this, a chat stayed `pending`
    // for ever when the only device still holding the longer copy was removed, and the author of that longer head could not say so (P9, seed 121449).
    const author = hostDev(a) === d.id;
    let prefix: boolean;
    if (author && !(d.chain.length >= ha.lines && ph(d.chain, ha.lines) === ha.hash)) {
      prefix = ha.lines !== hb.lines && d.chain.length >= hb.lines && ph(d.chain, hb.lines) === hb.hash;
    } else {
      if (d.chain.length < ha.lines) continue;
      const mine = ph(d.chain, ha.lines);
      if (mine !== ha.hash && !(ha.lines === hb.lines && mine === hb.hash)) continue; // holds neither copy at the longer length
      // same length: identical iff the two stated hashes are equal; otherwise the shorter head must lie on my chain.
      prefix = ha.lines === hb.lines ? ha.hash === hb.hash : ph(d.chain, hb.lines) === hb.hash;
    }
    emitCtl(w, d, { kind: 'relation', a: M[i].id, b: M[j].id, prefix });
  }
}
function witness(w: any, d: any): void {
  if (!d || !d.active) return; const v = view(w, d); const rs = d.cache.rs;
  for (const Rm of [...d.pool.values()].filter((e: any) => e.kind === 'remove' && rs.held.has(e.id))) {
    if (Rm.device === d.id || d.witnessed.has(Rm.id)) continue; if (v.isRemoved(d.id)) continue;
    d.witnessed.add(Rm.id);
    w.t++;
    const e = signEntry(d.ident, { kind: 'witness', body: { removal: hexB(Rm.id), held: makeHeld({ [C]: { lastEntry: lastBy(w, d, Rm.device), segment: 0, lines: d.chain.length, backed: backedList(w, d) } }) }, seen: rosterSeen(w, d), at: 1e10 + w.t * 1000 + d.skew });
    const x = wrapRoster(e, d.id); d.pool.set(x.id, x); d.cache = null; w.stat.entries++;
  }
}
function ownLines(w: any, d: any, E: any, h: { lines: number; hash: string }, owner: string, oldEraOnly: boolean): any[] | null {
  // longest sequence this device holds that has E's head as a prefix (main chain or any set-aside tail)
  const cands: any[][] = [d.chain];
  for (const [tid0, tl] of Object.entries<any>(d.tails)) { const tid = tid0.split('#')[0]; const T = d.pool.get(tid); if (T) cands.push(d.chain.slice(0, T.body.atLines).concat(tl)); }
  for (const [tid0, tl] of Object.entries<any>(d.lost || {})) { const tid = tid0.split('#')[0]; const T = d.pool.get(tid); if (T) cands.push(d.chain.slice(0, T.body.atLines).concat(tl)); }
  let best: any[] | null = null;
  // The tail a takeover's PARENT author owes is the lines it wrote BEFORE that takeover, never lines it wrote after taking over again itself.
  const isNew = (c: any[]) => c.length > h.lines && (c[h.lines].era === E.id || closure(d.pool, c[h.lines].era).has(E.id));
  // SIMPLIFICATION (listed in the report): the real owner's lines are ONE copy that holds the old tail and the later lines together (host-change-service.test.ts, 'retook the chat'), so a
  // release made on its behalf there covers both. The simulator keeps eras apart (set-aside tails), so it must not let the later era stand in for the tail.
  // WHY no fallback to the new-era lines when no old-era copy is held: a device that holds only the owner's LATER lines holds none of the tail it would be speaking for, so it
  // says nothing (an empty tail), instead of calling the owner's retake lines "the tail of the takeover it retook" (a longer release wins, and it hid the real tail).
  if (oldEraOnly) { const keep = cands.filter((c) => !isNew(c)); cands.length = 0; cands.push(...keep); }
  // The tail a losing host entry's OWN author owes is the lines written under that entry (era E or later), never its older set-aside lines.
  if (oldEraOnly === false) { const keep = cands.filter((c) => c.length > h.lines && isNew(c)); if (keep.length) { cands.length = 0; cands.push(...keep); } }
  const ownCount = (c: any[]) => ownRun(w, d, c.slice(h.lines), owner).length;
  let bn = -1; for (const c of cands) if (c.length >= h.lines && ph(c, h.lines) === h.hash) { const k = ownCount(c); if (k > bn || (k === bn && best && c.length > best.length)) { bn = k; best = c; } }
  return best;
}
// The tail is the lines after the head up to the owner's LAST own line (trailing lines adopted from others are not its own).
function ownRun(w: any, d: any, lines: any[], owner: string): any[] {
  if (!lines.length) return [];
  let k = 0; for (let i = 0; i < lines.length; i++) { const e = d.pool.get(lines[i].era); const dv = e ? e.device : eraDev(w, d, lines[i].era); if (dv === owner) k = i + 1; }
  return lines.slice(0, k);
}
function onbehalf(w: any, d: any): void {
  if (!d || !d.active) return; const v = view(w, d); const V = v; if (v.isRemoved(d.id)) return;
  for (const t of V.tails) {
    if (t.owner == null || !v.isRemoved(t.owner)) continue;
    const E = d.pool.get(t.entry);
    let best: any[] | null = null; let base = 0;
    for (const o of [d]) {
      reconcile(w, o);
      let tl: any[] | null;
      if (t.loser) { const h = headOf(E); const full = ownLines(w, o, E, h, t.owner, false); base = h.lines; tl = full ? ownRun(w, o, full.slice(h.lines), t.owner) : null; }
      else { base = E.body.atLines; const full = ownLines(w, o, E, { lines: base, hash: E.body.atHash }, t.owner, true); tl = full ? ownRun(w, o, full.slice(base), t.owner) : []; }
      if (tl && (!best || tl.length > best.length)) best = tl;
    }
    if (!best) continue;
    const have = t.release ? d.pool.get(t.release).body.tailLines : -1;
    // a release this device already wrote for the same (takeover, owner, length) is never written twice, even when others see it void (rule 15)
    // WHY the role is part of the key (as in the real host-change.releases key): a parent tail and a self tail of the same takeover and owner can have the same length, and the first one written must not stop the other being spoken for (P3, seed 2901430)
    const rk = E.id + '|' + t.owner + '|' + (t.loser ? 'self' : 'parent') + '|' + best.length; const rm = (d.relMemo ||= new Set());
    if (best.length > have && !rm.has(rk)) { rm.add(rk); makeRelease(w, d, E.id, best, base, t.owner, t.loser ? 'self' : 'parent'); }
  }
}
function attr(w: any, d: any, ev: any): void {
  if (!d || !d.active) return; const v = view(w, d); if (v.members[d.id] !== 'member') return;
  if (ev.t === 'rename') emitCtl(w, d, { kind: 'renamed', title: ev.v }); else if (ev.t === 'flag') emitCtl(w, d, { kind: 'flag', name: ev.name, on: ev.on });
  else if (ev.t === 'talk') emitCtl(w, d, { kind: 'talk-only', on: ev.on }); else if (ev.t === 'format') emitCtl(w, d, { kind: 'format', minAppVersion: ev.v });
  // WHY the explicit version: a delete is about the version its author was looking at (design 5.4 rule 13, review F2b). The writer names that version by its stable id.
  else if (ev.t === 'delete') emitCtl(w, d, { kind: 'deleted', version: mainV(v).stableId ?? null });
  else if (ev.t === 'restore') {
    const ds = [...d.pool.values()].filter((e: any) => e.kind === 'deleted' && v.isReady(e.id) && !v.void.includes(e.id)).sort((a: any, b: any) => (a.id < b.id ? -1 : 1));
    if (!ds.length) return;
    const r = emitCtl(w, d, { kind: 'restored', deleted: ds[0].id }); w.restores.push({ id: r.id, saw: ds.map((x: any) => x.id) });
  }
}

// ---------------------------------------------------------------------------------------------------------------- quiescence
const stateKey = (w: any): string => sha(w.devs.map((d: any) => [[...d.pool.keys()].sort().join(','), d.chain.map((l: any) => l.id).join(','), Object.entries<any>(d.tails).sort().map(([k, v]) => k + ':' + v.map((l: any) => l.id).join('/')).join(';'), Object.entries<any>(d.lost || {}).sort().map(([k, v]) => k + ':' + v.map((l: any) => l.id).join('/')).join(';')].join('|')).join('||'));
export function settle(w: any): number {
  w.part = null;
  for (let round = 0; round < 40; round++) {
    const before = stateKey(w);
    for (const a of w.devs) for (const b of w.devs) if (a !== b && a.active && b.active) {
      for (const [id, e] of a.pool) b.pool.set(id, e);
      b.cache = null; reconcile(w, b);
      if (isPrefix(b.chain, a.chain) && accepts(w, b, a) && !(() => { const m = mainV(view(w, b)); return m && m.host === b.id; })()) b.chain = a.chain.map((l: any) => ({ ...l }));
      learnAll(w);
    }
    for (const d of w.devs) if (d.active) { view(w, d); reconcile(w, d); witness(w, d); relate(w, d); release(w, d); onbehalf(w, d); orphan(w, d); learnAll(w); }
    if (stateKey(w) === before && round > 0) return round;
  }
  return -1;
}

// ---------------------------------------------------------------------------------------------------------------- oracle
export interface Fail { prop: string; detail: string }
const entriesOf = (pool: Map<string, any>): ParsedEntry[] => [...pool.values()].filter((e) => !isRoster(e)).map((e) => e.p as ParsedEntry);
export function check(w: any): Fail[] {
  const fails: Fail[] = [...(w.midFails || [])];
  const act = w.devs.filter((d: any) => d.active);
  const views = act.map((d: any) => view(w, d));
  const base = canon(views[0]);
  // P2 agreement: every device computes the same answer from the same entries
  views.forEach((v: any, i: number) => { if (canon(v) !== base) fails.push({ prop: 'P2-agree', detail: 'device ' + act[i].id.slice(0, 4) + ' differs' }); });
  const pool = act[0].pool as Map<string, any>;
  const es = entriesOf(pool);
  const rs = act[0].cache.rs;
  const out: any = DECIDE(C, es, rs.view);
  const rng = mulberry(7);
  const shuffle = <T,>(a: T[]): T[] => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
  // P1 permutation + duplication
  for (let k = 0; k < 3; k++) {
    const dup = (a: ParsedEntry[]) => shuffle([...a, ...a.filter(() => rng() < 0.4)]);
    if (canon(DECIDE(C, dup(es), rs.view)) !== canon(out)) fails.push({ prop: 'P1-permute', detail: 'shuffle ' + k });
  }
  // P4 nothing parked at the end, except entries whose signer the roster never introduced (an add that was refused or void), and what rests on them
  {
    const dead = new Set<string>(); const pm = new Map(es.map((e) => [e.idHex, e]));
    let ch = true;
    while (ch) { ch = false; for (const id of out.parked) { if (dead.has(id)) continue; const e = pm.get(id) as ParsedEntry;
      if (!rs.view.isKnown(e.entry.device.toString('hex')) || e.seenHex.some((x) => dead.has(x) || !pm.has(x))) { dead.add(id); ch = true; } } }
    const bad = out.parked.filter((id: string) => !dead.has(id));
    if (bad.length) fails.push({ prop: 'P4-parked', detail: bad.length + ' entries still parked after full exchange, not explained by an unknown signer' });
  }
  const V = out;
  // P9 liveness: nothing pending at the end
  for (const [id, v] of Object.entries<any>(V.versions)) if (v.pending) fails.push({ prop: 'P9-pending', detail: 'version ' + id.slice(0, 8) + ' still pending after full exchange' });
  const live = (e: ParsedEntry) => out.isReady(e.idHex) && !out.void.includes(e.idHex);
  // P10 format: the answer is the highest minAppVersion among valid `format` entries (never an older one)
  { const fmts = es.filter((e) => e.body?.kind === 'format' && live(e)); const want = fmts.length ? Math.max(...fmts.map((e) => (e.body as any).minAppVersion)) : null;
    if (V.minAppVersion !== want) fails.push({ prop: 'P10-format', detail: 'minVersion ' + V.minAppVersion + ' expected ' + want }); }
  // P6 restore completeness (per version, rule 13): the main version is deleted unless a restore of one of ITS deletes had seen every one of them
  {
    const mainName = V.versions[V.main].stableId;
    const ofMain = (e: ParsedEntry): boolean => { const v = (e.body as any).version as string | null; return v === null || v === C || v === mainName || V.aliases[v] === V.main; };
    // A delete written while the version had no stable id (the chat was pending) carries no version and means "what its author had seen": the oracle cannot
    // judge that independently, so the run is skipped for P6 (directed tests and the independent tester cover it).
    const nullDel = es.some((e) => e.body?.kind === 'deleted' && live(e) && (e.body as any).version === null);
    const dels = nullDel ? [] : es.filter((e) => e.body?.kind === 'deleted' && live(e) && ofMain(e));
    const delIds = new Set(dels.map((e) => e.idHex));
    // WHY a restore naming a delete that is itself void still counts: rule 13 reads a restore by the delete it NAMES (any held entry, valid or not) and what it had seen.
    // The restoring device saw every delete in its past as valid and meant the chat back; the author of the named delete being removed later does not change what
    // it asked for (showing more is the safe direction). Only the restore itself has to be valid.
    const namedDels = new Set(es.filter((e) => e.body?.kind === 'deleted' && ofMain(e)).map((e) => e.idHex));
    const rests = es.filter((e) => e.body?.kind === 'restored' && live(e) && namedDels.has((e.body as any).deleted));
    const expected = dels.some((dd) => !rests.some((r) => closure(pool, r.idHex).has(dd.idHex)));
    if (!nullDel && V.versions[V.main].deleted !== expected) fails.push({ prop: 'P6-restore', detail: 'deleted=' + V.versions[V.main].deleted + ' but a restore had seen every delete (expected ' + expected + ')' });
  }
  // P7 a version id shown at any time still resolves at the end (as a current id or an alias), unless its defining entry was cancelled or its chat deleted
  for (const id of w.seenVersionIds) {
    if (V.versions[id]) continue;
    if (V.aliases && V.aliases[id] && V.versions[V.aliases[id]]) { fails.push({ prop: 'P7s-canonical-changed', detail: id.slice(0, 8) }); continue; }
    const rts: string[] = (w.seenRoots && w.seenRoots[id]) || [];
    const gone = rts.length > 0 && rts.every((r) => out.void.includes(r) || out.parked.includes(r) || V.unbacked.includes(r) || !pool.has(r));
    const anchorVoid = rts.some((r) => rootVersionId(C, r) === id && (out.void.includes(r) || out.parked.includes(r) || V.unbacked.includes(r) || !pool.has(r)));
    const relVoided = rts.length === 1 && tailVersionId(C, rts[0]) === id && [...pool.values()].some((r) => r.kind === 'released' && r.body.takeover === rts[0] && (out.void.includes(r.id) || out.parked.includes(r.id)));
    // WHY parked counts like void (the same exemption P3 already makes for a parked host entry): a release that cites a device which was never effectively introduced
    // (its introducer was removed before anyone else saw the add) is parked for ever, and the tail version it made goes with it; the design shows that as "checking" (round 15 C-13).
    const relGone = !!(w.seenRel && w.seenRel[id]) && (!pool.has(w.seenRel[id]) || out.void.includes(w.seenRel[id]) || out.parked.includes(w.seenRel[id]));
    // WHY the absorbed entries are walked too: a tail version "went back to the host" (design 5.3, version ids) also when a LATER takeover that names the tail's entry
    // as a parent was cancelled by a removal and then stood again, and a winner's relation says its copy contains that takeover's copy. The tail's lines are then
    // inside the winner (P3 still checks that), so its id means "the version it was merged into" -- the promise the design makes.
    const mergedAnc = (() => { const seen = new Set<string>(); const st = [...Object.keys(V.relVoid || {})]; while (st.length) { const x = st.pop() as string; if (seen.has(x)) continue; seen.add(x); const e = pool.get(x); if (e) for (const q of parentsOf(e)) st.push(q); } return seen; })();
    const winnerGone = rts.length === 1 && tailVersionId(C, rts[0]) === id && (V.status[rts[0]] === 'host' || lineageOf({ pool }, V).has(rts[0]) || mergedAnc.has(rts[0]));
    const tailGone = rts.length === 1 && V.tails.some((t: any) => t.entry === rts[0] && t.fate === 'removed-with-version' && tailVersionId(C, t.entry) === id);
    if (winnerGone) fails.push({ prop: 'P7w-tail-winner-later-void', detail: id.slice(0, 8) });
    else if ((relVoided || relGone) && !(anchorVoid || gone)) fails.push({ prop: 'P7v-id-void-by-removal', detail: id.slice(0, 8) });
    else if (tailGone) fails.push({ prop: 'P7d-tail-deleted-with-chat', detail: id.slice(0, 8) });
    else if (anchorVoid || gone) fails.push({ prop: 'P7v-id-void-by-removal', detail: id.slice(0, 8) });
    else fails.push({ prop: 'P7-id-vanished', detail: id.slice(0, 8) });
  }
  // P3 no finished reply discarded
  {
    const A = new Set<string>();
    for (const v of Object.values<any>(V.versions)) if (v.host && v.host !== 'pending') { const hd = devOf(w, v.host); for (const l of hd.chain) A.add(l.id); }
    // a version whose host was removed still has its lines on every remaining device that holds the version's head
    for (const v of Object.values<any>(V.versions)) if (v.host === null && v.hostEntry) { const ref = w.snaps[v.hostEntry] || []; for (const d of act) if (!out.isRemoved(d.id) && ref.every((id: string, i: number) => d.chain[i] && d.chain[i].id === id)) for (const l of d.chain) A.add(l.id); }
    for (const [eid, st] of Object.entries<any>(w.snaps)) { if (V.relVoid[eid] || out.void.includes(eid) || !pool.has(eid)) continue; for (const id of st) A.add(id); }
    for (const t of V.tails) if (t.fate === 'version' && t.release) for (const id of (w.relSnaps[t.release] || [])) A.add(id);
    for (const r of w.replies) {
      if (A.has(r.id)) continue;
      // a delete is per version (rule 13): a reply written under a deleted version goes with it (30 days, restorable), it is not "lost"
      if (V.versions[V.entryVersion[r.E] ?? V.main]?.deleted) continue;
      if (out.void.includes(r.E) || V.unbacked.includes(r.E)) continue;                      // writer's host entry itself void (beyond removal cut-off)
      // writer's host entry parked for ever because its signer was never effectively introduced (the introducer was removed before anyone else saw the add): the
      // lines stay set aside on the devices that held them, nothing is deleted, and the design shows such an entry as "checking" (round 15 C-13), not as a version
      if (out.parked.includes(r.E)) continue;
      // a reply that only a removed device ever held is void by design; one a remaining device holds must be accounted for
      const heldByRemaining = act.some((d: any) => !out.isRemoved(d.id) && out.members[d.id] === 'member' && (d.chain.some((l: any) => l.id === r.id) || Object.values<any>(d.tails).some((tl) => tl.some((l: any) => l.id === r.id)) || Object.values<any>(d.lost || {}).some((tl) => tl.some((l: any) => l.id === r.id))));
      if (!heldByRemaining) continue;
      const fate = V.tails.filter((t: any) => t.owner === r.w || t.entry === r.E);
      fails.push({ prop: 'P3-reply-lost', detail: `reply ${r.id} (writer ${r.w.slice(0, 4)}, pos ${r.p}) not in any version; tails: ${JSON.stringify(fate.map((t: any) => [t.fate, t.owner && t.owner.slice(0, 4), t.loser]))}` });
    }
  }
  return fails;
}

// ---------------------------------------------------------------------------------------------------------------- generator
export function gen(seed: number, opts: any = {}): { cfg: any; events: any[] } {
  const rng = mulberry(seed); const ri = (n: number) => Math.floor(rng() * n);
  const n = opts.n || (opts.wide ? 2 + ri(4) : 3 + ri(3));
  const cfg = {
    n, skews: [0, DAY, 30 * DAY, -DAY, 5 * DAY].slice(0, n),
    copies: [null, ['none', 'same', 'longer', 'diff'][ri(4)], ['none', 'same', 'longer', 'diff'][ri(4)]],
    ranHere: [true, rng() < 0.5, rng() < 0.5],
    rules: R,
  };
  const evs: any[] = []; const len = opts.len || 25 + ri(W0(opts) ? 60 : 40); const P = opts.noRemove ? 0 : 1;
  const W = opts.wide;
  const wts: Array<[string, number]> = W ? [['sync', 26], ['write', 14], ['takeover', 16], ['release', 5], ['relate', 5], ['part', 6], ['heal', 4], ['rename', 2], ['flag', 1], ['delete', 3], ['restore', 3], ['talk', 1], ['format', 2], ['add', n > 3 ? 4 : 0], ['remove', 7 * P], ['mutual', 4 * P], ['witness', 3 * P], ['onbehalf', 3 * P]] : [['sync', 28], ['write', 14], ['takeover', 12], ['release', 6], ['relate', 6], ['part', 5], ['heal', 4], ['rename', 2], ['flag', 2], ['delete', 1], ['restore', 1], ['talk', 1], ['format', 1], ['add', n > 3 ? 4 : 0], ['remove', 4 * P], ['witness', 3 * P], ['onbehalf', 3 * P]];
  const tot = wts.reduce((s, x) => s + x[1], 0);
  for (let i = 0; i < len; i++) {
    let r = rng() * tot, t = 'sync'; for (const [k, wt] of wts) { if ((r -= wt) < 0) { t = k; break; } }
    const d = ri(n); const ev: any = { t, d, seed: 1 + ri(1e6) };
    if (t === 'sync') { ev.a = ri(n); ev.b = ri(n); ev.frac = [0.3, 0.7, 1][ri(3)]; ev.lines = rng() < 0.7; }
    if (t === 'write') { ev.k = 1 + ri(3); ev.fin = rng() < 0.75; }
    if (t === 'takeover') ev.why = rng() < 0.4 ? 'chip' : 'off';
    if (t === 'part') { const g: number[] = []; for (let k = 0; k < n; k++) g.push(ri(2)); ev.groups = g; }
    if (t === 'rename') ev.v = 'n' + ri(5);
    if (t === 'flag') { ev.name = ['complete', 'star'][ri(2)]; ev.on = rng() < 0.5; }
    if (t === 'talk') ev.on = rng() < 0.5;
    if (t === 'format') ev.v = 1 + ri(4);
    if (t === 'add') ev.n = 3 + ri(Math.max(1, n - 3));
    if (t === 'remove' || t === 'mutual') ev.target = ri(n);
    evs.push(ev);
  }
  return { cfg, events: evs };
}
export function runCase(cfg: any, events: any[]): { w: any; rounds: number } {
  const w = makeWorld(cfg);
  w.midFails = []; let k = 0;
  for (const ev of events) {
    applyEvent(w, ev);
    // P1 at every 3rd step on a partial, mid-run pool (a device's own view, parked entries and all)
    if (++k % 3 === 0) {
      const d = w.devs[k % w.devs.length]; if (!d.active) continue;
      const es = entriesOf(d.pool); const rv = view(w, d) && d.cache.rs.view;
      const base = canon(DECIDE(C, es, rv)); const rng = mulberry(k * 7919);
      const sh = (a: ParsedEntry[]) => { const b = [...a, ...a.filter(() => rng() < 0.3)]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
      if (canon(DECIDE(C, sh(es), rv)) !== base) w.midFails.push({ prop: 'P1-permute-midrun', detail: 'step ' + k });
    }
  }
  return { w, rounds: settle(w) };
}

// ---------------------------------------------------------------------------------------------------------------- campaigns (fuzz.mjs and t13.mjs)
/** Phase 0 counted these id properties separately: a version id that was shown changed (it still resolves by alias), or its defining entry was legitimately cancelled by a removal or a delete. Only `P7-id-vanished` (shown, now unresolvable, and NOT explained) is a failure. */
const isInformational = (prop: string): boolean => prop.startsWith('P7') && prop !== 'P7-id-vanished';
export interface Tally { runs: number; exceptions: number; failures: Record<string, number>; info: Record<string, number>; firstSeeds: Record<string, number[]>; coverage: Record<string, number> }
/** fuzz.mjs: `runs` random runs from `seed`. `wide` = the T12b wide generator; `readd` = after settling, re-pair every removed device and settle again. */
export function runFuzz(o: { runs: number; seed: number; wide?: boolean; readd?: boolean; noRemove?: boolean; len?: number; n?: number }): Tally {
  const t: Tally = { runs: 0, exceptions: 0, failures: {}, info: {}, firstSeeds: {}, coverage: { withTakeover: 0, withRemoval: 0, withSplitVersions: 0, withTailVersion: 0, withDeleted: 0, withLoserTail: 0, withPendingMidRun: 0 } };
  const note = (prop: string, seed: number): void => { if (isInformational(prop)) { t.info[prop] = (t.info[prop] || 0) + 1; return; } t.failures[prop] = (t.failures[prop] || 0) + 1; (t.firstSeeds[prop] ||= []).push(seed); };
  for (let s = o.seed; s < o.seed + o.runs; s++) {
    const { cfg, events } = gen(s, { wide: o.wide, noRemove: o.noRemove, len: o.len, n: o.n });
    let res;
    try { res = runCase(cfg, events); } catch (e) { t.exceptions++; note('EXC ' + (e instanceof Error ? e.message.slice(0, 80) : String(e)), s); continue; }
    if (res.rounds < 0) note('settle-no-quiesce', s);
    if (o.readd) { readdAll(res.w); if (settle(res.w) < 0) note('settle-no-quiesce', s); }
    let f: Fail[];
    try { f = check(res.w); } catch (e) { t.exceptions++; note('EXC-check ' + (e instanceof Error ? e.message.slice(0, 80) : String(e)), s); continue; }
    const v = view(res.w, res.w.devs.find((d: any) => d.active)); const c = t.coverage; t.runs++;
    if (res.w.stat.pendingMoments) c.withPendingMidRun++;
    if (Object.values(v.members).includes('removed')) c.withRemoval++;
    if ([...res.w.devs[0].pool.values()].some((e: any) => e.kind === 'takeover')) c.withTakeover++;
    if (Object.values<any>(v.versions).filter((x) => !x.tail).length > 1) c.withSplitVersions++;
    if (Object.values<any>(v.versions).some((x) => x.tail)) c.withTailVersion++;
    if (v.versions[v.main].deleted) c.withDeleted++;
    if (v.tails.some((x: any) => x.loser)) c.withLoserTail++;
    const seen = new Set<string>();
    for (const x of f) if (!seen.has(x.prop)) { seen.add(x.prop); note(x.prop, s); }
  }
  return t;
}
/** t13.mjs: a takeover at every line boundary of a short chat, a third device behind at every count, the old host's tail of every shape. `stride` thins the 4,374 cases. */
export function runGrid(stride = 1): { cases: number; failures: Record<string, number>; examples: Record<string, any> } {
  let cases = 0, index = 0; const failures: Record<string, number> = {}; const examples: Record<string, any> = {};
  for (const shape of [0, 1, 2])
  for (const tailLen of shape === 0 ? [0] : [1, 2, 3, 4])
  for (const b of [0, 1, 2, 3, 4, 5, 6, 7, 8])
  for (const c of [0, 1, 2, 3, 4, 5, 6, 7, 8])
  for (const thirdActs of [false, true])
  for (const order of ['tail-first', 'takeover-first', 'interleaved']) {
    if (index++ % stride !== 0) continue;
    const cfg = { n: 3, skews: [0, 86400000, 30 * 86400000], copies: [null, 'none', 'none'], ranHere: [true, false, false], rules: R };
    const w = makeWorld(cfg);
    const E = (e: any): void => applyEvent(w, e);
    E({ t: 'sync', a: 0, b: 1, frac: 1, lines: false, seed: 1 }); E({ t: 'sync', a: 0, b: 2, frac: 1, lines: false, seed: 2 });
    E({ t: 'write', d: 0, k: 2, fin: true }); E({ t: 'write', d: 0, k: 2, fin: true });
    const cp = (to: number, n: number): void => { const a = w.devs[0], tt = w.devs[to]; tt.chain = a.chain.slice(0, Math.min(n, a.chain.length)).map((l: any) => ({ ...l })); };
    cp(1, b); cp(2, c);
    E({ t: 'part', groups: [0, 1, thirdActs ? 2 : 0] });
    const tail = (): void => { if (tailLen) E({ t: 'write', d: 0, k: tailLen, fin: shape === 2 }); };
    const take = (): void => { E({ t: 'takeover', d: 1, why: 'off', seed: 1 }); E({ t: 'write', d: 1, k: 2, fin: true }); if (thirdActs) { E({ t: 'takeover', d: 2, why: 'off', seed: 1 }); E({ t: 'write', d: 2, k: 2, fin: true }); } };
    if (order === 'tail-first') { tail(); take(); } else if (order === 'takeover-first') { take(); tail(); } else { take(); E({ t: 'sync', a: 1, b: 0, frac: 1, lines: false, seed: 3 }); tail(); }
    const r = settle(w); cases++;
    const f = check(w);
    if (r < 0) f.push({ prop: 'no-quiesce', detail: '' });
    const seen = new Set<string>();
    for (const x of f) if (!seen.has(x.prop) && !isInformational(x.prop)) { seen.add(x.prop); failures[x.prop] = (failures[x.prop] || 0) + 1; (examples[x.prop] ||= { shape, tailLen, b, c, thirdActs, order, detail: x.detail.slice(0, 160) }); }
  }
  return { cases, failures, examples };
}
