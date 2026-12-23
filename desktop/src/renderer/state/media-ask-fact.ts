// The media money card as a per-conversation fact (session:live `media-ask`; null once any
// window or phone answers). Twin of browser-ask-fact.ts.
import type { ChatAction, ChatState } from './chat-types';

/** Null for any other action; the same state when the card did not change. */
export function applyMediaAsk(state: ChatState, action: ChatAction): ChatState | null {
  if (action.type !== 'MEDIA_ASK_CHANGED') return null;
  const session = state.get(action.sessionId);
  if (!session) return state;
  // Compared by id: the host mints one per ask, and a replay repeats it.
  if ((session.mediaAsk?.id ?? null) === (action.ask?.id ?? null)) return state;
  const next = new Map(state);
  next.set(action.sessionId, { ...session, mediaAsk: action.ask });
  return next;
}
