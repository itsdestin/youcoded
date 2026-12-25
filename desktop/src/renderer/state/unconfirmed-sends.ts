// Sends nobody has confirmed, the one saved list for every kind of chat: a lost answer or a reload must not give the same draft a new number, so the computer that runs the chat takes it once.
// THE RULE for reusing a number: only for the same words and files, only within REUSE_MS, and never once the chat has shown that line or the person discarded it. Past that the same words are a
// NEW message; reusing the number then would report "sent" for something the assistant never gets. A row outlives REUSE_MS only so its words can still be recovered (submit-outgoing.ts settle).
// Every way of learning that a message arrived goes through `messageArrived`: the record and the words in the box must go together, or the box offers to run it a second time.
import type { ConversationQueueAction } from '../../shared/conversation-queue-channel-types';

type Request = Extract<ConversationQueueAction, { kind: 'enqueue' }>;
/** `request`: the saved enqueue of a Claude Code send, re-sent as it was. `box`: what the message box held. */
export interface UnconfirmedSend { sessionId: string; sendId: string; sent: string; box: string; paths: string[]; at: number; request?: Request }

/** Generous for "it didn't send, press again" (the app itself waits under a minute for an answer), short for typing the same words again as a new message. */
const REUSE_MS = 5 * 60_000;
/** Old ones nobody sent again are let go, oldest first. */
const MAX = 50;
const PREFIX = 'youcoded:unconfirmed-send:';
/** Where YouCoded 1.3.5 and 1.3.6 kept an unanswered Claude Code send: `<name><chat tab>:<number>` holding the request itself. */
const OLD_NAME = /^youcoded:pending-queue-send:([^:]*):/;

/** Numbers of the sends on their way right now: until each answers, its words and its record are its own. */
export const sendsOnTheirWay = new Set<string>();

/** A send saved under the old name is moved to this list, so an update never drops its words. Its age is the time its number was made (send-ids.ts). */
function carryOver(s: Storage, oldKey: string, tab: string): void {
  try {
    const request = JSON.parse(s.getItem(oldKey)!) as Request;
    const { sendId, originalText, attachments } = request.payload;
    if (request.kind !== 'enqueue' || typeof sendId !== 'string' || typeof originalText !== 'string' || !Array.isArray(attachments)) return;
    const made = /^s([0-9a-z]+)-/.exec(sendId);
    s.setItem(PREFIX + sendId, JSON.stringify({ sessionId: decodeURIComponent(tab), sendId, sent: originalText, box: originalText, paths: attachments, at: made ? parseInt(made[1], 36) : 0, request }));
    s.removeItem(oldKey);
  } catch { /* benign: an unreadable row is left where it is, never a reason to refuse a send */ }
}
const carried = new WeakSet<Storage>();
/** The saved list. The old name is read once, before anything else looks at the list. */
function storage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  const s = window.localStorage;
  if (s && !carried.has(s)) {
    carried.add(s);
    // (every key is read before anything is moved: moving a row changes the storage's order)
    for (const k of Array.from({ length: s.length }, (_, n) => s.key(n))) { const m = k?.match(OLD_NAME); if (k && m) carryOver(s, k, m[1]); }
  }
  return s;
}

export function allUnconfirmedSends(): UnconfirmedSend[] {
  const s = storage();
  if (!s) return [];
  const out: UnconfirmedSend[] = [];
  for (let n = 0; n < s.length; n++) {
    const k = s.key(n);
    if (!k?.startsWith(PREFIX)) continue;
    try {
      const r = JSON.parse(s.getItem(k)!) as UnconfirmedSend;
      if (typeof r.sessionId === 'string' && typeof r.sendId === 'string' && typeof r.sent === 'string' && typeof r.box === 'string' && Array.isArray(r.paths)) out.push(r);
    } catch { /* benign: an unreadable row is skipped, never a reason to refuse a send */ }
  }
  return out;
}

/** The earlier try of this very message, when its number may be used again. `queued`: a Claude Code queue send (with its saved request). One still on its way is a separate message the person meant. */
export function reusableSend(queued: boolean, sessionId: string, sent: string | undefined, paths: string[] | undefined): UnconfirmedSend | undefined {
  const files = JSON.stringify(paths);
  return allUnconfirmedSends().find((r) => r.sessionId === sessionId && !!r.request === queued && r.sent === sent && JSON.stringify(r.paths) === files && Date.now() - r.at < REUSE_MS && !sendsOnTheirWay.has(r.sendId));
}
/** Saved BEFORE the send leaves. */
export function saveUnconfirmedSend(r: Omit<UnconfirmedSend, 'at'>): void {
  const s = storage();
  if (!s) return;
  // an earlier try of these words too old to reuse is replaced: left behind, settle would later put its words back in the box although they were sent again
  for (const old of allUnconfirmedSends()) if (old.sessionId === r.sessionId && old.sent === r.sent && JSON.stringify(old.paths) === JSON.stringify(r.paths) && Date.now() - old.at >= REUSE_MS) forgetUnconfirmedSend(old.sendId);
  s.setItem(PREFIX + r.sendId, JSON.stringify({ ...r, at: Date.now() }));
  // (a send's number starts with its time, so sorted numbers are oldest first: state/send-ids.ts)
  const ids = allUnconfirmedSends().map((x) => x.sendId).sort();
  for (const id of ids.slice(0, Math.max(0, ids.length - MAX))) forgetUnconfirmedSend(id);
}
/** It is confirmed, refused or discarded. A message learned to have arrived some other way goes through `messageArrived`. */
export function forgetUnconfirmedSend(sendId: string): void { storage()?.removeItem(PREFIX + sendId); }

/** The message was delivered, and this window had put its words back in the box: InputBar empties the box if it still holds exactly those words and files. */
export const LATE_DELIVERED_EVENT = 'youcoded:late-delivered-text';

// Every window of the app shares the saved list and several can show one chat (the buddy mirror). Only one of them finds the
// record, and the words may be in another's box, so it passes the arrival on. Written and removed at once: only the telling matters.
const TOLD = 'youcoded:message-arrived';
/** Puts the arrival to this window's message box. A send still on its way here keeps the box: it may hold the same words typed again on purpose. */
function toBox(r: UnconfirmedSend): void {
  if (!sendsOnTheirWay.has(r.sendId)) window.dispatchEvent(new CustomEvent(LATE_DELIVERED_EVENT, { detail: { sessionId: r.sessionId, text: r.box, paths: [...r.paths] } }));
}
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key !== TOLD || !e.newValue) return;
    try { toBox(JSON.parse(e.newValue) as UnconfirmedSend); } catch { /* benign: not one of ours */ }
  });
}

/**
 * THIS MESSAGE ARRIVED: the chat shows its line or queue row, the computer says it has it, or its answer came after all.
 * Once per message: without a record there is nothing left to do. A window still waiting for the answer finds the record
 * gone and hands nothing back.
 */
export function messageArrived(sendId: string): void {
  // (one row looked up, not the list: every line of history that carries a number asks)
  if (!isUnconfirmed(sendId)) return;
  const r = allUnconfirmedSends().find((x) => x.sendId === sendId);
  if (!r) return;
  forgetUnconfirmedSend(sendId);
  const s = storage();
  if (!s) return;
  s.setItem(TOLD, JSON.stringify(r));
  s.removeItem(TOLD);
  toBox(r);
}
/** False once the message arrived (or was settled some other way). */
export function isUnconfirmed(sendId: string): boolean { return !!storage()?.getItem(PREFIX + sendId); }
