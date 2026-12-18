// The READ PATH of the chat store (design 6.5 "A chat-list row and where each part comes from", and 5.3 "the read side"): what a chat list and a chat
// view will later consume, with NO screen built here. It reads only; it never writes to the store, the replicator or any chat file.
//
// A device that holds a copy of another device's chat reads it from here. A row is built from what is on THIS disk and from what the other devices
// last said (their heads); nothing in a row is a claim another device could use to make this device show a wrong chat: a peer's number only ever
// appears as "behind by N" / "waiting", never as lines.
//
// WHO SAYS WHAT: the control log (`deps.control.row(chat)`) is asked first. Its `claim` names the host device and its `renamed`/`summary` entries the title.
// FALLBACKS, used only when the control log has no answer for that part (no claim or no title held yet, e.g. a chat just arrived and its entries have not):
//  * "host device" falls back to the device that WROTE the main version.
//  * the MAIN version of a chat is the one with the most lines (ties: lowest version id); the control log has no cluster rule yet (takeover is Phase 5), so this stays.
//  * title, project, model and last-used come from the main version's summary.
import type { Replicator } from './replicator';
import type { ChatStore } from './store';
import type { RosterStore } from './roster-store';
import type { Decision, DecisionTools, NoticeRow } from './control';
import { noticesFor } from './control';
import { scanCombine, scanPrefix, type LineSource } from './control/combine-chain';
import type { ConfirmedPairs } from './confirmed-pairs';

interface ChatVersionRow {
  /** Version id, hex. */
  version: string;
  /** Device id (hex) that wrote this version and its name on the roster (null when the device is not on the roster any more). */
  writer: string;
  writerName: string | null;
  /** This device wrote it. */
  mine: boolean;
  lines: number;
  conversationLines: number;
  replyEnds: number;
  /** The replicator's own word for where the copy stands ('in-sync', 'pulling', 'stuck', ...), or 'not-copied-yet'. */
  state: string;
  /** Lines the best-informed other device says it holds beyond this device's copy (0 when none or unknown). */
  behindBy: number;
  /** Own versions only: lines no other device has acknowledged yet. */
  waiting: number;
  /** 'here' = the lines can be read now; 'evicted' = the bodies are not on this device. */
  stored: 'here' | 'evicted';
  /** Bytes of line bodies this device holds of this copy (0 when not copied yet). WHY (Resume list, owner deck chats-3 D-1): the "12.4 / 30.1 MB" a chat shows while it is still arriving. */
  bytes: number;
  /** Other devices (hex) that last said they hold lines of this copy. WHY: the Resume list tells "arriving" (a holder is on) from "only on a device that is off" (chats-3 D-2). A claim only; never proof. */
  heldBy: string[];
}
export interface ChatRow {
  chatId: string;
  runtime: 'claude-code' | 'native';
  title: string | null;
  /** True when the title is a person's rename (not a generated or first-message name). */
  titleIsRename?: boolean;
  project: string | null;
  model: string | null;
  lastUsedMs: number | null;
  /** When the newest message was recorded (the line's own time); null until a copy of the chat has one. Not when it arrived here. */
  lastMessageMs?: number | null;
  /** The chat's host device (hex). For a chat that is `checking` it is the last known host. */
  hostDevice: string;
  hostDeviceName: string | null;
  behindBy: number;
  waiting: number;
  /** Main version first, then the others. */
  versions: ChatVersionRow[];
  /** 'checking' = the chat cannot be settled yet (two takeovers waiting for a relation, or control entries held but not applied, e.g. a takeover whose device was never introduced). Everything the device holds is still counted in `lines`. */
  state: 'ok' | 'checking';
  /** The most lines this device holds of any copy of the chat (counted even while checking, so nothing a device holds is absent from the list). */
  lines: number;
  /** Pin ("priority") and "complete" as the control log says (the same answer on every device). WHY: the Resume list on a device that does not run the chat must sort and hide it like the device that does; a flag never set is absent. */
  /** Plus `tag:<id>` for every tag the chat carries. */
  flags: { priority?: boolean; complete?: boolean; [tag: `tag:${string}`]: boolean };
  /** The chat's main version is deleted (it stays listed so "Recently deleted" and restore can show it). */
  deleted: boolean;
  /** The chat's versions as the host-change rules see them (the main one and "Two versions"). `stableId` is what delete and restore name. */
  logicalVersions: Array<{ id: string; stableId: string | null; main: boolean; host: string | null; hostName: string | null; tail: boolean; deliberate: boolean; deleted: boolean; talkOnly: boolean; pending: boolean }>;
  /** The notice rows (design 2.7) that apply to THIS device; names, never wording. */
  notices: NoticeRow[];
  /** The stored copy the control log names as the chat's running one (the host's copy); absent when the host holds none here. Facts and the row's figures describe this copy. */
  mainVersion?: string;
}

export interface ChatReadDeps { /** The control log through the host-change rules (decide): the final word on host, title, versions and notices. Absent (a bare read) = the interim rules below. */ control?: { decision(chat: string): Promise<Decision & DecisionTools>; chats(): Promise<string[]>; /** Every control entry held for the chat (to tell which device wrote which host entry). Omitted: no copy is treated as absorbed. */ entries?(chat: string): Promise<Array<{ idHex: string; entry: { device: Buffer }; body: { kind: string; host?: string; to?: string; head?: { lines: number } } | null }>> }; rep: Replicator; store: ChatStore; roster: RosterStore; self: Buffer; /** Pairs this device confirmed by content, kept after bodies are let go. Absent: an evicted copy can never be confirmed (it is listed). */ confirmed?: ConfirmedPairs }

const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/** Every chat this device holds or has been told of, newest use first. */
export async function listChats(d: ChatReadDeps): Promise<ChatRow[]> {
  const names = new Map(d.roster.activeDevices().map((x) => [toHex(x.deviceId), x.name]));
  const byChat = new Map<string, Array<{ announced: number; token: string | null; v: ChatVersionRow; runtime: 'claude-code' | 'native'; title: string | null; cwd: string | null; model: string | null; lastMs: number | null; lineMs: number | null; /** the store id and raw head hash of the copy known here (null: not set up here yet); evicted = its line bodies are not on this device */ held: { local: Buffer; hash: string; evicted: boolean } | null }>>();
  for (const wire of d.rep.versions()) {
    const desc = d.rep.describe(wire);
    if (!desc) continue;
    const writer = toHex(desc.writer);
    const base = { version: toHex(wire), writer, writerName: names.get(writer) ?? null, mine: desc.writer.equals(d.self) };
    let row: ChatVersionRow; let meta = { title: null as string | null, cwd: null as string | null, model: null as string | null, lastMs: null as number | null, lineMs: null as number | null };
    let announcedLines = 0;
    let local: Buffer | null = null; let held: { local: Buffer; hash: string; evicted: boolean } | null = null;
    try { local = await d.rep.localId(wire); } catch { local = null; /* benign: a version announced but not set up here yet (a takeover child waiting for its parent) is shown as "not copied yet" */ }
    if (!local) { announcedLines = d.rep.peerView(wire).reduce((m, p) => Math.max(m, p.lines), 0); row = { ...base, lines: 0, conversationLines: 0, replyEnds: 0, state: 'not-copied-yet', behindBy: 0, waiting: 0, stored: 'here', bytes: 0, heldBy: d.rep.peerView(wire).filter((p) => p.lines > 0).map((p) => p.peer) }; }
    else {
      const [sum, head, st] = await Promise.all([d.store.summary(local), d.store.head(local), d.rep.status(wire)]);
      const peers = d.rep.peerView(wire);
      const best = peers.reduce((m, p) => Math.max(m, p.lines), 0);
      announcedLines = Math.max(sum.lines, best);
      const acked = d.rep.peerAcks(wire).reduce((m, a) => Math.max(m, a.lines), 0);
      const evicted = head.evictedLines > 0;
      row = { ...base, lines: sum.lines, conversationLines: sum.conversationLines, replyEnds: sum.replyEnds, state: st.state, behindBy: Math.max(0, best - sum.lines), waiting: base.mine ? Math.max(0, sum.lines - acked) : 0, stored: evicted ? 'evicted' : 'here', bytes: head.bodyBytes, heldBy: peers.filter((p) => p.lines > 0).map((p) => p.peer) };
      held = { local, hash: head.hash, evicted };
      meta = { title: sum.title, cwd: sum.cwd, model: sum.model, lastMs: sum.lastAppendMs, lineMs: sum.lastLineMs ?? null };
    }
    const list = byChat.get(desc.chatId) ?? [];
    list.push({ v: row, runtime: desc.runtime, ...meta, held, announced: announcedLines, token: desc.token ?? null });
    byChat.set(desc.chatId, list);
  }
  const out: ChatRow[] = [];
  // chats with a copy of old lines still waiting to be compared with a fresh copy that is on its way (after "Start this chat over"): shown as `checking`, not as a version that may vanish
  const leftoverWait = (await d.rep.unlistedWaiting?.()) ?? new Set<string>();   // (optional: a bare read with a minimal replicator has nothing waiting)
  // WHY the union with the control log's chats: a chat this device only knows from control entries (all of them parked, say a takeover by a device that was never
  // introduced) holds no copy here yet, but it must still be listed: nothing known to a device is ever absent from the list.
  const chatIds = new Set<string>(byChat.keys());
  if (d.control) for (const c of await d.control.chats()) chatIds.add(c);
  for (const chatId of chatIds) {
    let list = byChat.get(chatId) ?? [];
    // WHY absorbed copies are hidden ONLY on content this device holds (independent review 2026-12-06, N1..N3, X1, X3): a claim, a relation, a line count or a hash
    // written by ANOTHER device can never hide anything by itself. They only say which pairs are worth checking. A copy is hidden when THIS device can confirm it from
    // its own lines (see `confirmedAbsorbed`); otherwise it is listed as an ordinary second version. An extra visible version is acceptable, a hidden line never is.
    if (d.control?.entries) {
      const dec0 = await d.control.decision(chatId);
      const hostEntriesBy = new Map<string, boolean[]>();
      const claimHeads = new Map<string, Array<{ lines: number; hash: string }>>();   // the raw heads each device has claimed (a hint of which generation a verdict was about)
      for (const e of await d.control.entries(chatId)) {
        const st = dec0.status[e.idHex]; if (!st || !e.body) continue;
        if (e.body.kind !== 'claim' && e.body.kind !== 'takeover') continue;
        const dev = e.body.kind === 'claim' ? e.body.host : e.body.to; if (!dev) continue;
        (hostEntriesBy.get(dev) ?? hostEntriesBy.set(dev, []).get(dev)!).push(st === 'loser');
        const hh = e.body.head as { lines: number; hash?: string } | undefined;
        if (hh && typeof hh.hash === 'string') (claimHeads.get(dev) ?? claimHeads.set(dev, []).get(dev)!).push({ lines: hh.lines, hash: hh.hash });
      }
      const absorbedWriters = new Set([...hostEntriesBy].filter(([, v]) => v.length > 0 && v.every(Boolean)).map(([k]) => k));
      // WHY a REMOVED device's copy is checked like an absorbed one (a removed device that is paired again brings the same chat under its new identity): it is hidden only when this device's own lines prove
      // another copy that stands holds every counted line of it (confirmedAbsorbed), so an identical copy is listed once and one with lines of its own stays listed as a second version
      const writerRemoved = (w: string): boolean => typeof d.roster.isRemoved === 'function' && d.roster.isRemoved(Buffer.from(w, 'hex'));
      for (const x of list) if (writerRemoved(x.v.writer)) absorbedWriters.add(x.v.writer);
      if (absorbedWriters.size > 0) {
        // the copies that stand (their device was not absorbed) are never hidden and are what an absorbed copy is checked against; the decision's host first
        const standing = list.filter((x) => !absorbedWriters.has(x.v.writer) && x.held).sort((a, b) => Number(b.v.writer === dec0.control.host) - Number(a.v.writer === dec0.control.host) || b.v.lines - a.v.lines);
        const hidden = new Set<string>();
        for (const x of list) {
          if (!absorbedWriters.has(x.v.writer) || !x.held) continue;
          const h = x.held;
          if (await confirmedAbsorbed(d.store, d.confirmed, chatId, { wire: x.v.version, local: h.local, hash: h.hash, lines: x.v.lines, evicted: h.evicted, claims: claimHeads.get(x.v.writer) ?? [], byContentOnly: writerRemoved(x.v.writer) && !(claimHeads.get(x.v.writer) ?? []).some((c) => c.lines === x.v.lines && c.hash === h.hash) }, standing.map((w) => ({ wire: w.v.version, local: (w.held as { local: Buffer }).local, evicted: (w.held as { evicted: boolean }).evicted })))) hidden.add(x.v.version);
        }
        if (hidden.size > 0) list = list.filter((x) => !hidden.has(x.v.version));
      }
    }
    // WHY the announced size (review S5): the lines a device HOLDS depend on how far its copy has got, so two devices could pick different copies as "the" chat; lines held plus lines still to come is the same on every device once they have heard the same announcements
    list.sort((a, b) => b.announced - a.announced || b.v.lines - a.v.lines || (a.v.version < b.v.version ? -1 : 1));
    const main = list[0];
    const dec = d.control ? await d.control.decision(chatId) : null;
    const mv = dec ? dec.versions[dec.main] : null;
    // WHY the decision wins: it is the same answer on every device (decide.ts), made from signed entries; "who wrote the biggest copy" is only a guess for when no entry has arrived.
    const hostId = dec?.control.host ?? main?.v.writer ?? '';
    // WHY the copy the decision names (review T7): the copy of the host's device that the control log's host entry made, not "any copy by that writer" (a device that was host, moved away and came back holds an old copy too). A takeover's copy carries the token `<device>:<entry>`; otherwise the host's longest copy.
    const hostCopies = list.filter((x) => x.v.writer === hostId);
    const mainCopy = (mv?.hostEntry && hostCopies.find((x) => x.token === `${hostId}:${mv.hostEntry}`)) || [...hostCopies].sort((a, b) => b.v.lines - a.v.lines)[0];
    // WHY the facts below describe the copy the chat runs as (review S6/S2), not whichever copy is longest: after a move, an old longer copy of the previous host is listed too
    const shown = mainCopy ?? main;
    const hostName = dec?.control.host ? (names.get(dec.control.host) ?? null) : main?.v.writerName ?? null;
    const checking = (!!dec && (!!mv?.pending || dec.parked.length > 0)) || leftoverWait.has(chatId);
    const runtime = main?.runtime ?? (chatId.startsWith('native:') ? 'native' : 'claude-code');
    out.push({
      chatId, runtime, title: dec?.control.title ?? main?.title ?? null, ...(dec?.control.titleSource === 'renamed' ? { titleIsRename: true as const } : {}), project: shown?.cwd ?? main?.cwd ?? null, model: shown?.model ?? main?.model ?? null,
      // the running copy's own message time only (an old copy of an earlier host must not make the chat look newer); none known = the list falls back to its own file's time
      lastMessageMs: shown?.lineMs ?? null,
      lastUsedMs: list.reduce<number | null>((m, x) => (x.lastMs === null ? m : m === null ? x.lastMs : Math.max(m, x.lastMs)), null),
      hostDevice: hostId, hostDeviceName: hostName, behindBy: shown?.v.behindBy ?? 0, waiting: list.reduce((n, x) => n + x.v.waiting, 0),
      versions: list.map((x) => x.v),
      ...(mainCopy ? { mainVersion: mainCopy.v.version } : {}),
      state: checking ? 'checking' : 'ok',
      lines: list.reduce((m, x) => Math.max(m, x.v.lines), 0),
      deleted: !!mv?.deleted,
      // WHY every flag, tags included (`tag:<id>`): only priority and complete were copied, so a tag set on one device never showed on another's list
      flags: dec ? Object.fromEntries(Object.entries(dec.control.flags).map(([k, v]) => [k, !!v])) : {},
      logicalVersions: dec ? Object.values(dec.versions).map((v) => ({
        id: v.id, stableId: v.stableId ?? null, main: v.id === dec.main, host: v.host === 'pending' ? null : v.host, hostName: typeof v.host === 'string' && v.host !== 'pending' ? names.get(v.host) ?? null : null,
        tail: v.tail === true, deliberate: v.deliberate, deleted: v.deleted, talkOnly: v.talkOnly, pending: v.pending,
      })).sort((a, b) => (a.main === b.main ? (a.id < b.id ? -1 : 1) : a.main ? -1 : 1)) : [],
      notices: dec ? noticesFor(dec, { self: toHex(d.self), hostOnline: null, localLines: shown ? shown.v.lines : null }) : [],
    });
  }
  // WHY the message time first (live run 16): lastUsedMs is when lines ARRIVED on this device (the storage rules need exactly that), and every start re-delivers lines, so every chat would sort as just used
  // WHY a chat with no message time yet sorts BELOW every chat that has one, by arrival among themselves (review E4): arrival is "now" after every start, so mixing the two put such chats on top each time. This list cannot use a local file's time (it must not touch the disk); the screen's own list does.
  return out.sort((a, b) => (b.lastMessageMs ?? 0) - (a.lastMessageMs ?? 0) || (b.lastUsedMs ?? 0) - (a.lastUsedMs ?? 0) || (a.chatId < b.chatId ? -1 : 1));
}

/** Lines [from, to) of one version as the raw bytes the writer's chat file holds (each ends in a newline), each checked against the chain by the store. Throws 'evicted' / 'unknown version' by name. */
export async function readChatLines(d: ChatReadDeps, version: Buffer, from: number, to: number): Promise<Buffer[]> {
  const local = await d.rep.localId(version);
  const r = await d.store.read(local, 0, from, to);
  if (r === 'evicted') throw new Error('evicted');
  return r;
}

// ---------------------------------------------------------------- confirming an absorbed copy from content held here
interface CheckKey { lines: number; hash: string }
interface PairMemo { x: CheckKey; ok: boolean; /** ok: the raw line count of the winner's part that was compared and the store's hash there (the part cannot change without the hash changing) */ prefix?: { rawLines: number; hash: string }; /** not ok: the winner as it was when judged */ w?: CheckKey }
interface ScanMemo { x: CheckKey; counted: number; hash: string }
/** Remembered answers per store, so a big chat is not rescanned on every list: a pair is re-judged only when the absorbed copy changed or the winner's compared part did (or, for a "no", the winner grew). */
const memo = new WeakMap<object, { scans: Map<string, ScanMemo>; pairs: Map<string, PairMemo> }>();
const sourceOf = (store: ChatStore, local: Buffer): LineSource => ({ lines: async () => (await store.head(local)).lines, read: (a, b) => store.read(local, 0, a, b) });
const hexOf = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/**
 * May this device hide the copy `x` (a version a verdict absorbed)? Only when all hold, each from lines THIS device holds (or held when it compared them):
 *  (c) x is the generation the claim was about: its raw head (lines + hash) is a claim's head, so a rewritten or grown file is never covered by an old verdict;
 *  then EITHER a record of an earlier local comparison still stands (see confirmed-pairs.ts: x's head and the winner's chain value at the compared point are unchanged),
 *  OR, with x's bodies here:
 *  (a) a standing copy here holds at least as many counted lines as x; and
 *  (b) that copy's combine chain value at x's counted length equals x's own, both computed here from the lines (so every counted line of x is in that copy, in order).
 * A comparison that succeeds is recorded. Anything that cannot be read in full here (evicted, with no standing record) or does not match: not confirmed, the copy is listed.
 */
async function confirmedAbsorbed(store: ChatStore, confirmed: ConfirmedPairs | undefined, chatId: string, x: CheckKey & { wire: string; local: Buffer; evicted: boolean; claims: CheckKey[]; /** a removed device's copy: no verdict is about it, so only the content comparison (a) and (b) decides */ byContentOnly?: boolean }, winners: Array<{ wire: string; local: Buffer; evicted: boolean }>): Promise<boolean> {
  // (c) the claim was about THIS generation, at exactly its present length (the raw head hash already covers every line, so one comparison does both)
  if (!x.byContentOnly && !x.claims.some((c) => c.lines === x.lines && c.hash === x.hash)) return false;
  // an earlier local comparison still stands: x's head is as recorded AND the winner still has the same chain value at the compared point (hashAt answers without bodies)
  for (const r of confirmed?.find(x.wire) ?? []) {
    if (r.xLines !== x.lines || r.xHash !== x.hash) continue;
    const w = winners.find((y) => y.wire === r.w); if (!w) continue;
    let now: string | null = null;
    try { now = await store.hashAt(w.local, 0, r.wRaw); } catch { now = null; /* benign: the winner's chain value there cannot be read (a damaged or half-evicted index): the record does not stand, the copy is judged from its lines or listed */ }
    if (now === r.wHash) return true;
  }
  if (x.evicted) return false;                                   // no bodies and no standing record: cannot confirm
  const m = memo.get(store) ?? (memo.set(store, { scans: new Map(), pairs: new Map() }), memo.get(store) as { scans: Map<string, ScanMemo>; pairs: Map<string, PairMemo> });
  const xKey = hexOf(x.local);
  let sc = m.scans.get(xKey);
  if (!sc || sc.x.lines !== x.lines || sc.x.hash !== x.hash) {
    const scan = await scanCombine(chatId, sourceOf(store, x.local));
    if (!scan) return false;                                     // bodies not held here: cannot confirm
    sc = { x: { lines: x.lines, hash: x.hash }, counted: scan.lines, hash: scan.hash };
    m.scans.set(xKey, sc);
  }
  // a copy with no counted line proves nothing about its raw lines (they are all invisible plumbing): never hidden unless it is empty
  if (sc.counted === 0) return x.lines === 0;
  const remember = async (w: { wire: string }, rawLines: number, hash: string): Promise<void> => {
    // WHY a failed save does not change the answer: the comparison was real; the record only spares the next list (and the time after eviction)
    try { await confirmed?.add({ x: x.wire, xLines: x.lines, xHash: x.hash, w: w.wire, wRaw: rawLines, wHash: hash }); } catch { /* benign: already reported by the record; the pair is simply compared again at the next list */ }
  };
  for (const w of winners) {
    if (w.local.equals(x.local) || w.evicted) continue;
    const pk = `${xKey}|${hexOf(w.local)}`;
    const wh = await store.head(w.local);
    const have = m.pairs.get(pk);
    if (have && have.x.lines === x.lines && have.x.hash === x.hash) {
      if (have.ok && have.prefix) {
        const now = await store.hashAt(w.local, 0, have.prefix.rawLines);
        if (now === have.prefix.hash) { if (!confirmed?.find(x.wire).some((r) => r.w === w.wire && r.xHash === x.hash && r.xLines === x.lines)) await remember(w, have.prefix.rawLines, have.prefix.hash); return true; }   // (a record that could not be saved earlier is tried again)
      } else if (!have.ok && have.w && have.w.lines === wh.lines && have.w.hash === wh.hash) continue;
    }
    const got = await scanPrefix(chatId, sourceOf(store, w.local), sc.counted);
    if (got && got.value === sc.hash) {
      const ph = await store.hashAt(w.local, 0, got.rawLines);
      if (ph !== null) { m.pairs.set(pk, { x: { lines: x.lines, hash: x.hash }, ok: true, prefix: { rawLines: got.rawLines, hash: ph } }); await remember(w, got.rawLines, ph); return true; }
    }
    m.pairs.set(pk, { x: { lines: x.lines, hash: x.hash }, ok: false, w: { lines: wh.lines, hash: wh.hash } });
  }
  return false;
}
