// What became of each message Claude sent to another of your Claude Code sessions (deck cc-workflows-messaging A-8).
// Claude Code reports it in a hidden notice that names SendMessage's `msg_id`; the sender's card reads this map by that id
// (hooks/usePeerMessage.ts). Kept in its own file, applied by chatReducer's wrapper, like browser-ask-fact.ts.
import type { ChatAction, ChatState } from './chat-types';

/** Most outcomes kept per conversation: one per message sent, so a runaway can never grow it without bound. */
const PEER_DELIVERIES_MAX = 200;

/** Returns the new state for PEER_DELIVERY (the same state when nothing changed), or null for any other action. */
export function applyPeerDelivery(state: ChatState, action: ChatAction): ChatState | null {
  if (action.type !== 'PEER_DELIVERY') return null;
  const session = state.get(action.sessionId);
  if (!session || session.peerDeliveries?.[action.msgId] === action.state) return state;
  const peerDeliveries = { ...session.peerDeliveries };
  // Re-insert so the newest outcome is last; trimming then drops the oldest messages first.
  delete peerDeliveries[action.msgId];
  peerDeliveries[action.msgId] = action.state;
  const keys = Object.keys(peerDeliveries);
  for (let i = 0; i < keys.length - PEER_DELIVERIES_MAX; i++) delete peerDeliveries[keys[i]];
  const next = new Map(state);
  next.set(action.sessionId, { ...session, peerDeliveries });
  return next;
}
