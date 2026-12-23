// What became of each message Claude sent another session: a hidden notice names SendMessage's
// `msg_id`, and the sender's card reads this map (hooks/usePeerMessage.ts).
import type { ChatAction, ChatState } from './chat-types';

/** Outcomes kept per conversation. */
const PEER_DELIVERIES_MAX = 200;

/** Returns the new state for PEER_DELIVERY (the same state when nothing changed), or null for any other action. */
export function applyPeerDelivery(state: ChatState, action: ChatAction): ChatState | null {
  if (action.type !== 'PEER_DELIVERY') return null;
  const session = state.get(action.sessionId);
  if (!session || session.peerDeliveries?.[action.msgId] === action.state) return state;
  const peerDeliveries = { ...session.peerDeliveries };
  // Re-insert so trimming drops the oldest first.
  delete peerDeliveries[action.msgId];
  peerDeliveries[action.msgId] = action.state;
  const keys = Object.keys(peerDeliveries);
  for (let i = 0; i < keys.length - PEER_DELIVERIES_MAX; i++) delete peerDeliveries[keys[i]];
  const next = new Map(state);
  next.set(action.sessionId, { ...session, peerDeliveries });
  return next;
}
