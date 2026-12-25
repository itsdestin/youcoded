// Sends nobody has confirmed, the one saved list for every kind of chat: a lost answer or a reload must not give the same draft a new number, so the computer that runs the chat takes it once.
// THE RULE for reusing a number: only for the same words and files, only within REUSE_MS, and never once the chat has shown that line or the person discarded it. Past that the same words are a
// NEW message; reusing the number then would report "sent" for something the assistant never gets. A row outlives REUSE_MS only so its words can still be recovered (submit-outgoing.ts settle).
import type { ConversationQueueAction } from '../../shared/conversation-queue-channel-types';

type Request = Extract<ConversationQueueAction, { kind: 'enqueue' }>;
/** `request`: the saved enqueue of a Claude Code send, re-sent as it was. `box`: what the message box held. */
export interface UnconfirmedSend { sessionId: string; sendId: string; sent: string; box: string; paths: string[]; at: number; request?: Request }

/** Generous for "it didn't send, press again" (the app itself waits under a minute for an answer), short for typing the same words again as a new message. */
const REUSE_MS = 5 * 60_000;
/** Old ones nobody sent again are let go, oldest first. */
const MAX = 50;
const PREFIX = 'youcoded:unconfirmed-send:';
const storage = (): Storage | undefined => (typeof window === 'undefined' ? undefined : window.localStorage);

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
export function reusableSend(queued: boolean, sessionId: string, sent: string | undefined, paths: string[] | undefined, inFlight: ReadonlySet<string> = new Set()): UnconfirmedSend | undefined {
  const files = JSON.stringify(paths);
  return allUnconfirmedSends().find((r) => r.sessionId === sessionId && !!r.request === queued && r.sent === sent && JSON.stringify(r.paths) === files && Date.now() - r.at < REUSE_MS && !inFlight.has(r.sendId));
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
/** It is confirmed, refused, shown in the chat, or discarded. */
export function forgetUnconfirmedSend(sendId: string): void { storage()?.removeItem(PREFIX + sendId); }
