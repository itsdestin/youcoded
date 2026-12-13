// The media money card as a per-conversation fact (card #267), the twin of browser-ask-fact.ts. The computer publishes it
// (session:live `media-ask`); every window and a paired phone draw the same card from it, and it is cleared (published as null) the moment
// any of them answers. Kept in its own file, applied by chatReducer's wrapper, so the reducer's cases stay as they were.
import type { ChatAction, ChatState } from './chat-types';

/** Returns the new state for MEDIA_ASK_CHANGED (the same state when the card did not change), or null for any other action. */
export function applyMediaAsk(state: ChatState, action: ChatAction): ChatState | null {
  if (action.type !== 'MEDIA_ASK_CHANGED') return null;
  const session = state.get(action.sessionId);
  if (!session) return state;
  // WHY id (and not deep equality): the host mints a new id for every ask, so same id = same card; a replay to a late window repeats it.
  if ((session.mediaAsk?.id ?? null) === (action.ask?.id ?? null)) return state;
  const next = new Map(state);
  next.set(action.sessionId, { ...session, mediaAsk: action.ask });
  return next;
}
