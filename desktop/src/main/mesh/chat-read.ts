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
import type { ChatControl } from './control';

export interface ChatVersionRow {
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
  /** INTERIM: the writer of the main version. */
  hostDevice: string;
  hostDeviceName: string | null;
  behindBy: number;
  waiting: number;
  /** Main version first, then the others. */
  versions: ChatVersionRow[];
}

export interface ChatReadDeps { /** The control log: the final word on host and title. Absent (a bare read) = the interim rules below. */ control?: { row(chat: string): Promise<ChatControl> }; rep: Replicator; store: ChatStore; roster: RosterStore; self: Buffer }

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
  for (const [chatId, list] of byChat) {
    list.sort((a, b) => b.v.lines - a.v.lines || (a.v.version < b.v.version ? -1 : 1));
    const main = list[0];
    const ctl = d.control ? await d.control.row(chatId) : null;
    // WHY the claim wins: it is a signed statement by the host itself; "who wrote the biggest copy" is only a guess for when no claim has arrived.
    const hostId = ctl?.host ?? main.v.writer;
    const hostName = ctl?.host ? (names.get(ctl.host) ?? null) : main.v.writerName;
    out.push({
      chatId, runtime: main.runtime, title: ctl?.title ?? main.title, project: main.cwd, model: main.model,
      lastUsedMs: list.reduce<number | null>((m, x) => (x.lastMs === null ? m : m === null ? x.lastMs : Math.max(m, x.lastMs)), null),
      hostDevice: hostId, hostDeviceName: hostName, behindBy: main.v.behindBy, waiting: list.reduce((n, x) => n + x.v.waiting, 0),
      versions: list.map((x) => x.v),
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
