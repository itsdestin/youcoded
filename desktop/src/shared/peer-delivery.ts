// What became of a message Claude sent to another of your Claude Code sessions. Claude Code reports it in a hidden
// "[Cross-session delivery notice]" line in the SENDING conversation, repeating the `msg_id` of SendMessage's result, which
// ties it to exactly one card. Wording measured: docs/cc-dependencies.md.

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

/** The card's words for each outcome. */
export const PEER_DELIVERY_WORDS: Record<PeerDeliveryState, string> = {
  held: 'waiting for your OK in that session',
  delivered: 'delivered',
  declined: 'declined in that session',
  expired: 'expired, not delivered',
  'not-delivered': 'not delivered',
};
