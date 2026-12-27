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
import { readState, type Unread, type Waits } from './read-state';
import type { RosterStore } from './roster-store';
import type { Decision, DecisionTools } from './control';
import type { ParsedEntry } from './control/fold';
import { feedGeneration } from './chat-feed';
import { byLength, carriedForward, containedIn, copyFor, type StoredCopy } from './entry-copy';
import { kindOfChatId, type MeshChatKind } from '../../shared/mesh-chat-kind';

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
  /** Bytes of line bodies this device holds of this copy (0 when not copied yet). WHY (Resume list, owner deck chats-3 D-1): the "12.4 / 30.1 MB" a chat shows while it is still arriving. */
  bytes: number;
  /** Other devices (hex) that last said they hold lines of this copy. WHY: the Resume list tells "arriving" (a holder is on) from "only on a device that is off" (chats-3 D-2). A claim only; never proof. */
  heldBy: string[];
  /** The devices that say they have more lines of it than are held here. */
  moreAt: string[];
}
/** The control-log flag for a chat that was started for another device and ended before anything was said. */
/** Set by the device that runs a chat, under its own id, when it stops following the chat's file (chat-feed.ts `maxGenerations`). */
export const STOPPED_FLAG = 'sync-stopped:';
export const NEVER_USED_FLAG = 'never-used';
export interface ChatRow {
  chatId: string;
  runtime: MeshChatKind;
  title: string | null;
  /** True when the title is a person's rename (not a generated or first-message name). */
  titleIsRename?: boolean;
  /** The person's note on the chat. */
  note?: string;
  /** A reply or notice nobody has read on any device (read-state.ts). Absent: nothing unread. */
  unread?: Unread;
  /** The device running the chat is showing red. */
  waits?: Waits;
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
  /** The device that runs the chat no longer keeps the other devices' copies up to date. */
  syncStopped?: true;
  /** The most lines this device holds of any copy of the chat (counted even while checking, so nothing a device holds is absent from the list). */
  lines: number;
  /** Pin ("priority") and "complete" as the control log says (the same answer on every device). WHY: the Resume list on a device that does not run the chat must sort and hide it like the device that does; a flag never set is absent. */
  /** Plus `tag:<id>` for every tag the chat carries. */
  flags: { priority?: boolean; complete?: boolean; [tag: `tag:${string}`]: boolean };
  /** A chat just started for another device with nothing said in it yet: nothing to resume, so lists add no row for it. */
  empty?: true;
  /** Set with `empty` once the chat ended on its device without a message: there is nothing left to open. */
  over?: true;
  /** The chat's main version is deleted (it stays listed so "Recently deleted" and restore can show it). */
  deleted: boolean;
  /** The chat's versions as the host-change rules see them (the main one and "Two versions"). `stableId` is what delete and restore name. */
  logicalVersions: Array<{ id: string; stableId: string | null; main: boolean; host: string | null; hostName: string | null; deliberate: boolean; deleted: boolean; talkOnly: boolean; pending: boolean; passedOver?: boolean }>;
  /** The notice rows (design 2.7) that apply to THIS device; names, never wording. */
  /** The chat's device was removed, or presses are not yet settled: only "Continue here" may start it (otherwise two devices could run it). */
  needsContinue?: 'removed' | 'unsettled';
  updateNeeded?: true;
  /** The stored copy the control log names as the chat's running one (the host's copy); absent when the host holds none here. Facts and the row's figures describe this copy. */
  mainVersion?: string;
}

export interface ChatReadDeps { /** The control log through the host-change rules (decide): the final word on host, title and versions. Absent (a bare read) = the interim rules below. */ control?: { decision(chat: string): Promise<Decision & DecisionTools>; chats(): Promise<string[]>; /** Every control entry held for the chat (to tell which copy a host entry names). Omitted: the main copy is the host's longest. */ entries?(chat: string): Promise<ParsedEntry[]> }; rep: Replicator; store: ChatStore; roster: RosterStore; self: Buffer }

const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/** Whether the chat may only be started by "Continue here": no device can simply resume a chat whose device was removed, or whose presses are not settled. */
export const needsContinue = (mv: { pending?: boolean; host?: unknown; hostRemoved?: string } | null | undefined): 'removed' | 'unsettled' | undefined =>
  mv?.pending ? 'unsettled' : mv && mv.host === null && mv.hostRemoved ? 'removed' : undefined;

/** Is all of this copy here? Lines held against lines known, and nothing else: whatever stopped a copy (a full disk, a device that left), a part is not the whole. */
export const isWhole = (v: { state: string; behindBy: number }): boolean => v.state !== 'not-copied-yet' && v.behindBy === 0;
const STOPPED = new Set(['stuck', 'stale', 'faulted', 'diverged']);
/** A different question: is the rest really on its way (a device that is on says it has more, and the copy has not stopped)? Only then does anyone wait for it. */
export const restComing = (v: { state: string; behindBy: number; moreAt: readonly string[] }, online: ReadonlySet<string>): boolean => !isWhole(v) && !STOPPED.has(v.state) && v.moreAt.some((d) => online.has(d));

/** Every chat this device holds or has been told of, newest use first. */
export async function listChats(d: ChatReadDeps, only?: string): Promise<ChatRow[]> {
  const names = new Map(d.roster.activeDevices().map((x) => [toHex(x.deviceId), x.name]));
  const byChat = new Map<string, Array<{ announced: number; generation: number; token: string | null; v: ChatVersionRow; runtime: MeshChatKind; title: string | null; cwd: string | null; model: string | null; lastMs: number | null; lineMs: number | null; /** the store id and raw head hash of the copy known here (null: not set up here yet); evicted = its line bodies are not on this device */ held: { local: Buffer; hash: string } | null }>>();
  for (const wire of d.rep.versions()) {
    const desc = d.rep.describe(wire);
    if (!desc || (only !== undefined && desc.chatId !== only)) continue;   // (`only`: one chat's row, without reading every chat's summary)
    if (d.rep.erased?.(wire) != null) continue;   // deleted by the person (version-erase.ts): not a copy of the chat any more
    const writer = toHex(desc.writer);
    const base = { version: toHex(wire), writer, writerName: names.get(writer) ?? null, mine: desc.writer.equals(d.self) };
    let row: ChatVersionRow; let meta = { title: null as string | null, cwd: null as string | null, model: null as string | null, lastMs: null as number | null, lineMs: null as number | null };
    let announcedLines = 0;
    let local: Buffer | null = null; let held: { local: Buffer; hash: string } | null = null;
    try { local = await d.rep.localId(wire); } catch { local = null; /* benign: a version announced but not set up here yet (a takeover child waiting for its parent) is shown as "not copied yet" */ }
    if (!local) { announcedLines = d.rep.peerView(wire).reduce((m, p) => Math.max(m, p.lines), 0); row = { ...base, lines: 0, conversationLines: 0, replyEnds: 0, state: 'not-copied-yet', behindBy: 0, waiting: 0, bytes: 0, heldBy: d.rep.peerView(wire).filter((p) => p.lines > 0).map((p) => p.peer), moreAt: [] }; }
    else {
      // WHY the claims first and what is held last: lines land while a chat is read, and a claim read after the count would make a live chat look behind.
      const peers = d.rep.peerView(wire);
      const st = await d.rep.status(wire);
      const [sum, head] = await Promise.all([d.store.summary(local), d.store.head(local)]);
      const best = peers.reduce((m, p) => Math.max(m, p.lines), 0);
      announcedLines = Math.max(sum.lines, best);
      const acked = d.rep.peerAcks(wire).reduce((m, a) => Math.max(m, a.lines), 0);
      row = { ...base, lines: sum.lines, conversationLines: sum.conversationLines, replyEnds: sum.replyEnds, state: st.state, behindBy: Math.max(0, best - sum.lines), waiting: base.mine ? Math.max(0, sum.lines - acked) : 0, bytes: head.bodyBytes, heldBy: peers.filter((p) => p.lines > 0).map((p) => p.peer), moreAt: peers.filter((p) => p.lines > sum.lines).map((p) => p.peer) };
      held = { local, hash: head.hash };
      meta = { title: sum.title, cwd: sum.cwd, model: sum.model, lastMs: sum.lastAppendMs, lineMs: sum.lastLineMs ?? null };
    }
    const list = byChat.get(desc.chatId) ?? [];
    list.push({ v: row, runtime: desc.runtime, ...meta, held, announced: announcedLines, token: desc.token ?? null, generation: feedGeneration(desc.chatId, desc.nonce) });
    byChat.set(desc.chatId, list);
  }
  const out: ChatRow[] = [];
  // WHY the union with the control log's chats: a chat this device only knows from control entries (all of them parked, say a takeover by a device that was never
  // introduced) holds no copy here yet, but it must still be listed: nothing known to a device is ever absent from the list.
  const chatIds = new Set<string>(byChat.keys());
  if (d.control) for (const c of await d.control.chats()) if (only === undefined || c === only) chatIds.add(c);
  for (const chatId of chatIds) {
    let list = byChat.get(chatId) ?? [];
    // WHY the announced size (review S5): the lines a device HOLDS depend on how far its copy has got, so two devices could pick different copies as "the" chat; lines held plus lines still to come is the same on every device once they have heard the same announcements
    list.sort((a, b) => b.announced - a.announced || b.v.lines - a.v.lines || (a.v.version < b.v.version ? -1 : 1));
    const main = list[0];
    const dec = d.control ? await d.control.decision(chatId) : null;
    const mv = dec ? dec.versions[dec.main] : null;
    // WHY the decision wins: it is the same answer on every device (decide.ts), made from signed entries; "who wrote the biggest copy" is only a guess for when no entry has arrived.
    const hostId = dec?.control.host ?? main?.v.writer ?? '';
    // WHY the copy the decision's host entry NAMES (entry-copy.ts), never "the longest by that writer": a device can hold a line of its own that lost
    const stored: StoredCopy[] = list.flatMap((x) => (x.held ? [{ id: x.v.version, writer: x.v.writer, token: x.token, generation: x.generation, local: x.held.local, lines: x.v.lines, hash: x.held.hash }] : []));
    const byId = new Map((mv?.hostEntry ? await d.control?.entries?.(chatId) ?? [] : []).map((e) => [e.idHex, e as ParsedEntry]));
    const named = mv?.hostEntry ? await copyFor(d.store, chatId, mv.hostEntry, byId, stored) : undefined;
    // WHY another device's copy does not stand in while the host is still paired: the host's own copy, even half-arrived, is what the chat is
    const hostLongest = stored.filter((c) => c.writer === hostId).sort(byLength)[0];
    // WHY a hand-over's copy stands whoever wrote it: it names the exact line that was given, and the new device may hold nothing of its own yet, or an older copy
    const he = mv?.hostEntry ? byId.get(mv.hostEntry)?.body : undefined; const handed = he?.kind === 'takeover' && he.reason === 'hand-over';
    const asItIs = !!named && (named.writer === hostId || !!mv?.hostRemoved || handed);
    let chosen = (asItIs ? named : hostLongest) ?? named ?? (mv?.hostRemoved ? [...stored].sort(byLength)[0] : undefined);
    if (chosen && mv?.hostRemoved) chosen = await carriedForward(d.store, chatId, chosen, stored);
    // SECOND VERSIONS are worked out here by reading, never recorded: a copy is listed when it has a line no other listed copy has. So a line that lost is listed
    // whole, however late its last lines arrive, and an older piece of the chat is not listed. The same copies give the same list on every device.
    const kept: StoredCopy[] = chosen ? [chosen] : [];
    const hidden = new Set<string>();
    for (const x of [...stored].sort(byLength)) {
      if (x === chosen) continue;
      // (a copy still arriving stays listed: what has arrived of it says nothing about the rest. A removed device sends no more.)
      if (list.some((r) => r.v.version === x.id && r.announced > x.lines) && !d.roster.isRemoved?.(Buffer.from(x.writer, 'hex'))) continue;
      let inOne = x.lines === 0;
      for (const w of kept) if (!inOne) inOne = await containedIn(d.store, chatId, x, w);
      if (inOne) hidden.add(x.id); else kept.push(x);
    }
    const mainCopy = chosen && (chosen.writer === hostId || mv?.hostRemoved || (asItIs && chosen === named)) ? list.find((x) => x.v.version === chosen.id) : undefined;
    // (counted over every copy, hidden ones too: lines still unsent, and when anything last arrived, are facts about the disk)
    const waiting = list.reduce((n, x) => n + x.v.waiting, 0); const lastUsedMs = list.reduce<number | null>((m, x) => (x.lastMs === null ? m : m === null ? x.lastMs : Math.max(m, x.lastMs)), null);
    if (chosen) list = list.filter((x) => !hidden.has(x.v.version));
    // WHY the facts below describe the copy the chat runs as (review S6/S2), not whichever copy is longest: after a move, an old longer copy of the previous host is listed too
    const shown = mainCopy ?? main;
    const hostName = dec?.control.host ? (names.get(dec.control.host) ?? null) : main?.v.writerName ?? null;
    const checking = (!!dec && (!!mv?.pending || dec.parked.length > 0));
    const runtime = main?.runtime ?? kindOfChatId(chatId);
    out.push({
      chatId, runtime, ...readState(dec?.control.settings ?? {}), title: dec?.control.title ?? main?.title ?? null, ...(typeof dec?.control.settings.note === 'string' && dec.control.settings.note ? { note: dec.control.settings.note } : {}), ...(dec?.control.titleSource === 'renamed' ? { titleIsRename: true as const } : {}), project: shown?.cwd ?? main?.cwd ?? null, model: shown?.model ?? main?.model ?? null,
      // the running copy's own message time only (an old copy of an earlier host must not make the chat look newer); none known = the list falls back to its own file's time
      lastMessageMs: shown?.lineMs ?? null,
      lastUsedMs,
      hostDevice: hostId, hostDeviceName: hostName, behindBy: shown?.v.behindBy ?? 0, waiting,
      versions: list.map((x) => x.v),
      ...(mainCopy ? { mainVersion: mainCopy.v.version } : {}),
      ...(needsContinue(mv) ? { needsContinue: needsContinue(mv) } : {}),
      state: checking ? 'checking' : 'ok',
      ...(dec?.control.flags[STOPPED_FLAG + hostId] ? { syncStopped: true as const } : {}),
      ...(dec && !dec.control.summary && !(dec.control.title ?? main?.title) && list.length > 0 && !checking && (byChat.get(chatId) ?? []).every((x) => x.announced === 0) ? { empty: true as const, ...(dec.control.flags[NEVER_USED_FLAG] ? { over: true as const } : {}) } : {}),
      lines: list.reduce((m, x) => Math.max(m, x.v.lines), 0),
      deleted: !!mv?.deleted,
      // WHY every flag, tags included (`tag:<id>`): only priority and complete were copied, so a tag set on one device never showed on another's list
      flags: dec ? Object.fromEntries(Object.entries(dec.control.flags).map(([k, v]) => [k, !!v])) : {},
      logicalVersions: dec ? Object.values(dec.versions).map((v) => ({
        id: v.id, stableId: v.stableId ?? null, main: v.id === dec.main, host: v.host === 'pending' ? null : v.host, hostName: typeof v.host === 'string' && v.host !== 'pending' ? names.get(v.host) ?? null : null,
        deliberate: v.deliberate, deleted: v.deleted, talkOnly: v.talkOnly, pending: v.pending, ...(v.passedOver ? { passedOver: true } : {}),
      })).sort((a, b) => (a.main === b.main ? (a.id < b.id ? -1 : 1) : a.main ? -1 : 1)) : [],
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
