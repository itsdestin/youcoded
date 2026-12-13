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
 * A chat folds into another when both start with the same first line AND it holds no more messages than the other (never the longer one: that one is the chat). Folded chats are hidden from
 * the list, never deleted, and the same answer comes out on every device because it is computed from what is in the store.
 */
const leadCache = new Map<string, string | null>();   // version id -> id of its first conversation line (the first line never changes once written)

async function leadOf(store: ChatStore, wire: Buffer, local: Buffer): Promise<string | null> {
  const key = wire.toString('hex');
  if (leadCache.has(key)) return leadCache.get(key) ?? null;
  let id: string | null = null;
  try {
    for await (const batch of store.conversationLines(local, 0, 1)) {
      const b = batch[0]; if (b) { const o = JSON.parse(b.bytes.toString('utf8')) as { uuid?: unknown }; if (typeof o.uuid === 'string' && o.uuid) id = o.uuid; }
      break;
    }
  } catch { return null; /* benign: a copy that cannot be read yet says nothing; nothing is folded because of it (and it is asked again next time) */ }
  leadCache.set(key, id);
  return id;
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
    for (const r of g) if (r !== main && size(r) <= size(main)) out.add(r.chatId);
  }
  return out;
}
