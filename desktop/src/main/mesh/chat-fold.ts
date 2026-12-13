import type { ChatStore } from './store/store';
import type { ChatRow } from './chat-read';

/**
 * Which chats are only COPIES of another chat (review of run 15: the Laptop's Resume list showed the moved chat four times).
 *
 * WHY: every move places the chat's file under a fresh session id on the taker, and the chat feed copies any file it finds into the store as a chat of its own.
 * The leftover placed files therefore show as extra chats (named after their file), on the device that holds them AND on every other device they replicate to, so a
 * device's own journal of placements cannot hide them everywhere. What every copy does share is the conversation itself: a placed or resumed copy keeps the lines (and
 * their ids) of the file it came from, so its first conversation line carries the same id as the chat's.
 *
 * A chat folds into another when both start with the same first line (its id, missing parent and time, never its words) AND its message ids are the start of the other's, in order, AND it holds no more messages (never the longer one: that one is the chat). Folded chats are hidden from
 * the list, never deleted, and the same answer comes out on every device because it is computed from what is in the store.
 */
const leadCache = new Map<string, string | null>();   // version id -> id of its first conversation line (the first line never changes once written)

async function leadOf(store: ChatStore, wire: Buffer, local: Buffer): Promise<string | null> {
  const key = wire.toString('hex');
  if (leadCache.has(key)) return leadCache.get(key) ?? null;
  let id: string | null = null;
  try {
    // WHY the iterator is asked once and let go (not a loop that always stops at its first turn): only the first line is wanted
    const it = store.conversationLines(local, 0, 1);
    const first = await it.next(); await it.return(undefined);
    const b = first.done ? undefined : first.value[0];
    if (b) {
      // WHY the id, the missing parent AND the time together (never the words): people start chats with the same words ("hi", "/init"); only a copy of the very same line carries all three
      const o = JSON.parse(b.bytes.toString('utf8')) as { uuid?: unknown; parentUuid?: unknown; timestamp?: unknown };
      if (typeof o.uuid === 'string' && o.uuid && (o.parentUuid === null || o.parentUuid === undefined) && typeof o.timestamp === 'string' && o.timestamp) id = `${o.uuid}|${o.timestamp}`;
    }
  } catch { return null; /* benign: a copy that cannot be read yet says nothing; nothing is folded because of it (and it is asked again next time) */ }
  leadCache.set(key, id);
  return id;
}

/** The ids of the first `max` conversation lines of a version, in order (null when unreadable). */
async function uuidsOf(store: ChatStore, local: Buffer, max: number): Promise<string[] | null> {
  const out: string[] = [];
  try {
    for await (const batch of store.conversationLines(local, 0, 512)) {
      for (const b of batch) { const o = JSON.parse(b.bytes.toString('utf8')) as { uuid?: unknown }; out.push(typeof o.uuid === 'string' ? o.uuid : ''); if (out.length >= max) return out; }
    }
  } catch { return null; /* benign: unreadable now means nothing is folded because of it */ }
  return out;
}

export async function foldedChats(rows: ChatRow[], store: ChatStore, localOf: (wire: Buffer) => Promise<Buffer>): Promise<Set<string>> {
  const groups = new Map<string, ChatRow[]>();
  for (const r of rows) {
    if (r.deleted) continue;
    let lead: string | null = null;
    for (const v of r.versions) { if (v.lines <= 0) continue; const wire = Buffer.from(v.version, 'hex'); try { lead = await leadOf(store, wire, await localOf(wire)); } catch { lead = null; /* benign: not set up here yet */ } if (lead) break; }
    if (lead) { const g = groups.get(lead) ?? []; g.push(r); groups.set(lead, g); }
  }
  const out = new Set<string>();
  const size = (r: ChatRow): number => r.versions.reduce((m, v) => Math.max(m, v.conversationLines), 0);
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const main = [...g].sort((a, b) => size(b) - size(a) || b.versions.length - a.versions.length || (a.chatId < b.chatId ? -1 : 1))[0];
    // WHY the whole run of message ids, not just the first (Destin's rule): the shorter chat folds only when ITS message ids are the start of the longer chat's, in order. Two chats that merely begin alike stay separate.
    const fullest = (r: ChatRow): ChatRow['versions'][number] => r.versions.reduce((m, v) => (v.conversationLines > m.conversationLines ? v : m), r.versions[0]);
    const mv = fullest(main); let mainIds: string[] | null = null;
    for (const r of g) {
      if (r === main || size(r) > size(main)) continue;
      const rv = fullest(r);
      try {
        mainIds ??= await uuidsOf(store, await localOf(Buffer.from(mv.version, 'hex')), size(main));
        const mine = await uuidsOf(store, await localOf(Buffer.from(rv.version, 'hex')), size(r));
        if (mainIds && mine && mine.length > 0 && mine.every((u, i) => u !== '' && u === mainIds![i])) out.add(r.chatId);
      } catch { /* benign: a copy not set up here yet is not folded (asked again next time) */ }
    }
  }
  return out;
}
