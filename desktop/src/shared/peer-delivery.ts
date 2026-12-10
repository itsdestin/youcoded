// peer-delivery.ts — what became of a message Claude sent to one of your OTHER Claude Code sessions.
//
// WHY (Destin, 2026-12-08, deck cc-workflows-messaging A-8 / C-8): the sender's card always read "Sent", so a message the
// other session held for its person's OK, or declined, looked delivered. Claude Code says what happened in a hidden
// "[Cross-session delivery notice]" line it writes into the SENDING conversation (isMeta, so the chat never shows it), and
// each notice repeats the `msg_id` that SendMessage's own result carried. Matching on that id ties a notice to exactly one
// card, never a guess by recipient. Wording measured on Claude Code 2.1.339 (docs/cc-dependencies.md).

/** The four outcomes the card can say, plus Claude Code's other "not delivered" reasons (refused, dropped at the inbox). */
export type PeerDeliveryState = 'held' | 'delivered' | 'declined' | 'expired' | 'not-delivered';

const NOTICE_PREFIX = '[Cross-session delivery notice]';

/** The message id and outcome a delivery notice reports, or null for any other text. */
export function parsePeerDeliveryNotice(text: string): { msgId: string; state: PeerDeliveryState } | null {
  if (!text || !text.trimStart().startsWith(NOTICE_PREFIX)) return null;
  const msgId = /msg_id:\s*([0-9a-f-]{8,})/i.exec(text)?.[1];
  if (!msgId) return null;
  // Order matters: "held by that session" notices also say "NOT delivered", so the positive phrases are checked first.
  const state: PeerDeliveryState = /approved and released/i.test(text) ? 'delivered'
    : /was held by that session/i.test(text) ? 'held'
    : /declined/i.test(text) ? 'declined'
    : /expir/i.test(text) ? 'expired'
    : 'not-delivered';
  return { msgId, state };
}

/** The `msg_id` SendMessage's result carries (`{"success":true,"message":"…","msg_id":"…"}`), if any. */
export function peerMessageIdOf(response: string | undefined): string | undefined {
  if (!response || !response.includes('msg_id')) return undefined;
  return /"msg_id"\s*:\s*"([0-9a-f-]{8,})"/i.exec(response)?.[1];
}

/** The card's words for each outcome (deck C-8). */
export const PEER_DELIVERY_WORDS: Record<PeerDeliveryState, string> = {
  held: 'waiting for your OK in that session',
  delivered: 'delivered',
  declined: 'declined in that session',
  expired: 'expired, not delivered',
  'not-delivered': 'not delivered',
};
