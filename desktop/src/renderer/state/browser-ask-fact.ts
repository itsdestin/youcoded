// The Browser's open approval card as a per-conversation fact (session:live `browser-ask`): a
// phone has no Browser of its own, so this is how it learns the assistant is waiting.
import type { ChatAction, ChatState } from './chat-types';

/** Null for any other action; the same state when the card did not change. */
export function applyBrowserAsk(state: ChatState, action: ChatAction): ChatState | null {
  if (action.type !== 'BROWSER_ASK_CHANGED') return null;
  const session = state.get(action.sessionId);
  if (!session || (session.browserAsk?.id ?? null) === (action.prompt?.id ?? null)) return state;
  const next = new Map(state);
  next.set(action.sessionId, { ...session, browserAsk: action.prompt });
  return next;
}
