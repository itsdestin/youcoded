// Answering from an Inbox card. The card does not use the chat's state, so the chat's own card is told here:
// a phone hides the computer's "resolved" for answers it sent itself, and would keep live buttons.
import type { ChatAction } from './chat-types';

export type InboxAnswerResult = 'answered' | 'already-answered' | 'closed' | 'failed';

export async function answerFromInbox(o: {
  /** null for a saved question whose chat is not open. */
  sessionId: string | null;
  requestId: string;
  decision: object;
  dispatch(action: ChatAction): void;
}): Promise<InboxAnswerResult> {
  if (await window.claude.session.respondToPermission(o.requestId, o.decision) !== false) {
    if (o.sessionId) o.dispatch({ type: 'PERMISSION_RESPONDED', sessionId: o.sessionId, requestId: o.requestId });
    return 'answered';
  }
  const how = (await window.claude.inbox?.list())?.closed[o.requestId];
  if (how === 'answered') return 'already-answered';
  return how === 'closed' ? 'closed' : 'failed';
}
