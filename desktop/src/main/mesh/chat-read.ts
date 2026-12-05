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
}
export interface ChatRow {
  chatId: string;
  runtime: 'claude-code' | 'native';
  title: string | null;
  project: string | null;
  model: string | null;
  lastUsedMs: number | null;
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
  /** The chat's main version is deleted (it stays listed so "Recently deleted" and restore can show it). */
  deleted: boolean;
  /** The chat's versions as the host-change rules see them (the main one and "Two versions"). `stableId` is what delete and restore name. */
  logicalVersions: Array<{ id: string; stableId: string | null; main: boolean; host: string | null; hostName: string | null; tail: boolean; deliberate: boolean; deleted: boolean; talkOnly: boolean; pending: boolean }>;
  /** The notice rows (design 2.7) that apply to THIS device; names, never wording. */
  notices: NoticeRow[];
}

export interface ChatReadDeps { /** The control log through the host-change rules (decide): the final word on host, title, versions and notices. Absent (a bare read) = the interim rules below. */ control?: { decision(chat: string): Promise<Decision & DecisionTools>; chats(): Promise<string[]>; /** Every control entry held for the chat (to tell which device wrote which host entry). Omitted: no copy is treated as absorbed. */ entries?(chat: string): Promise<Array<{ idHex: string; entry: { device: Buffer }; body: { kind: string; host?: string; to?: string; head?: { lines: number } } | null }>> }; rep: Replicator; store: ChatStore; roster: RosterStore; self: Buffer }

const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/** Every chat this device holds or has been told of, newest use first. */
export async function listChats(d: ChatReadDeps): Promise<ChatRow[]> {
  const names = new Map(d.roster.activeDevices().map((x) => [toHex(x.deviceId), x.name]));
  const byChat = new Map<string, Array<{ v: ChatVersionRow; runtime: 'claude-code' | 'native'; title: string | null; cwd: string | null; model: string | null; lastMs: number | null }>>();
  for (const wire of d.rep.versions()) {
    const desc = d.rep.describe(wire);
    if (!desc) continue;
    const writer = toHex(desc.writer);
    const base = { version: toHex(wire), writer, writerName: names.get(writer) ?? null, mine: desc.writer.equals(d.self) };
    let row: ChatVersionRow; let meta = { title: null as string | null, cwd: null as string | null, model: null as string | null, lastMs: null as number | null };
    let local: Buffer | null = null;
    try { local = await d.rep.localId(wire); } catch { local = null; /* benign: a version announced but not set up here yet (a takeover child waiting for its parent) is shown as "not copied yet" */ }
    if (!local) row = { ...base, lines: 0, conversationLines: 0, replyEnds: 0, state: 'not-copied-yet', behindBy: 0, waiting: 0, stored: 'here' };
    else {
      const [sum, head, st] = await Promise.all([d.store.summary(local), d.store.head(local), d.rep.status(wire)]);
      const peers = d.rep.peerView(wire);
      const best = peers.reduce((m, p) => Math.max(m, p.lines), 0);
      const acked = d.rep.peerAcks(wire).reduce((m, a) => Math.max(m, a.lines), 0);
      const evicted = head.evictedLines > 0;
      row = { ...base, lines: sum.lines, conversationLines: sum.conversationLines, replyEnds: sum.replyEnds, state: st.state, behindBy: Math.max(0, best - sum.lines), waiting: base.mine ? Math.max(0, sum.lines - acked) : 0, stored: evicted ? 'evicted' : 'here' };
      meta = { title: sum.title, cwd: sum.cwd, model: sum.model, lastMs: sum.lastAppendMs };
    }
    const list = byChat.get(desc.chatId) ?? [];
    list.push({ v: row, runtime: desc.runtime, ...meta });
    byChat.set(desc.chatId, list);
  }
  const out: ChatRow[] = [];
  // WHY the union with the control log's chats: a chat this device only knows from control entries (all of them parked, say a takeover by a device that was never
  // introduced) holds no copy here yet, but it must still be listed: nothing known to a device is ever absent from the list.
  const chatIds = new Set<string>(byChat.keys());
  if (d.control) for (const c of await d.control.chats()) chatIds.add(c);
  for (const chatId of chatIds) {
    let list = byChat.get(chatId) ?? [];
    // WHY absorbed copies are not listed: a copy the combine/prefix rules absorbed into another (decide: status 'loser') is the SAME chat; it stays on disk and keeps replicating, but the
    // list shows the chat once. A device whose every host entry was absorbed has all its copies hidden; a device with no host entry (or any entry that stands) is always listed.
    if (d.control?.entries) {
      const dec0 = await d.control.decision(chatId);
      const hostEntriesBy = new Map<string, boolean[]>();
      const claimedLines = new Map<string, number>();      // the longest copy each device ever claimed (a copy that grew past it is no longer what was absorbed)
      for (const e of await d.control.entries(chatId)) {
        const st = dec0.status[e.idHex]; if (!st || !e.body) continue;
        if (e.body.kind !== 'claim' && e.body.kind !== 'takeover') continue;
        const dev = e.body.kind === 'claim' ? e.body.host : e.body.to; if (!dev) continue;
        (hostEntriesBy.get(dev) ?? hostEntriesBy.set(dev, []).get(dev)!).push(st === 'loser');
        if (e.body.head) claimedLines.set(dev, Math.max(claimedLines.get(dev) ?? 0, e.body.head.lines));
      }
      const absorbedWriters = new Set([...hostEntriesBy].filter(([, v]) => v.length > 0 && v.every(Boolean)).map(([k]) => k));
      // WHY the length check: lines a device wrote after it claimed (its copy grew) were never part of what was absorbed; that copy is listed, never hidden
      const kept = list.filter((x) => !(absorbedWriters.has(x.v.writer) && x.v.lines <= (claimedLines.get(x.v.writer) ?? 0)));
      if (kept.length > 0) list = kept;
    }
    list.sort((a, b) => b.v.lines - a.v.lines || (a.v.version < b.v.version ? -1 : 1));
    const main = list[0];
    const dec = d.control ? await d.control.decision(chatId) : null;
    const mv = dec ? dec.versions[dec.main] : null;
    // WHY the decision wins: it is the same answer on every device (decide.ts), made from signed entries; "who wrote the biggest copy" is only a guess for when no entry has arrived.
    const hostId = dec?.control.host ?? main?.v.writer ?? '';
    const hostName = dec?.control.host ? (names.get(dec.control.host) ?? null) : main?.v.writerName ?? null;
    const checking = !!dec && (!!mv?.pending || dec.parked.length > 0);
    const runtime = main?.runtime ?? (chatId.startsWith('native:') ? 'native' : 'claude-code');
    out.push({
      chatId, runtime, title: dec?.control.title ?? main?.title ?? null, project: main?.cwd ?? null, model: main?.model ?? null,
      lastUsedMs: list.reduce<number | null>((m, x) => (x.lastMs === null ? m : m === null ? x.lastMs : Math.max(m, x.lastMs)), null),
      hostDevice: hostId, hostDeviceName: hostName, behindBy: main?.v.behindBy ?? 0, waiting: list.reduce((n, x) => n + x.v.waiting, 0),
      versions: list.map((x) => x.v),
      state: checking ? 'checking' : 'ok',
      lines: list.reduce((m, x) => Math.max(m, x.v.lines), 0),
      deleted: !!mv?.deleted,
      logicalVersions: dec ? Object.values(dec.versions).map((v) => ({
        id: v.id, stableId: v.stableId ?? null, main: v.id === dec.main, host: v.host === 'pending' ? null : v.host, hostName: typeof v.host === 'string' && v.host !== 'pending' ? names.get(v.host) ?? null : null,
        tail: v.tail === true, deliberate: v.deliberate, deleted: v.deleted, talkOnly: v.talkOnly, pending: v.pending,
      })).sort((a, b) => (a.main === b.main ? (a.id < b.id ? -1 : 1) : a.main ? -1 : 1)) : [],
      notices: dec ? noticesFor(dec, { self: toHex(d.self), hostOnline: null, localLines: main ? main.v.lines : null }) : [],
    });
  }
  return out.sort((a, b) => (b.lastUsedMs ?? 0) - (a.lastUsedMs ?? 0) || (a.chatId < b.chatId ? -1 : 1));
}

/** Lines [from, to) of one version as the raw bytes the writer's chat file holds (each ends in a newline), each checked against the chain by the store. Throws 'evicted' / 'unknown version' by name. */
export async function readChatLines(d: ChatReadDeps, version: Buffer, from: number, to: number): Promise<Buffer[]> {
  const local = await d.rep.localId(version);
  const r = await d.store.read(local, 0, from, to);
  if (r === 'evicted') throw new Error('evicted');
  return r;
}
