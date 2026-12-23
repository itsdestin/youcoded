// A saved reply that never finished (YouCoded's engine): it failed for a passing reason, or it was cut off (chat closed, quit, crash).
// Reopening draws one quiet row for it, until anything newer is said.
import type { SessionChatState } from './chat-types';
import { timelineEntryKey } from './first-draw-plan';
import { interruptedAssistantTurns } from './interrupted-turn';

export type UnfinishedKind = 'failed' | 'cut-off';

export function markUnfinished(session: SessionChatState, kind: UnfinishedKind): SessionChatState {
  const last = session.timeline[session.timeline.length - 1];
  // The row goes with the next message, so the half reply keeps its own mark; the turn closes, as it did live.
  return { ...session, assistantTurns: interruptedAssistantTurns(session), currentTurnId: null, currentGroupId: null,
    unfinishedReply: { kind, after: last ? timelineEntryKey(last) : null } };
}

/** The row to draw now: none while a reply runs, or once a message or reply follows the one that never finished. */
export function unfinishedToShow(session: Pick<SessionChatState, 'unfinishedReply' | 'timeline' | 'isThinking'>): UnfinishedKind | null {
  const u = session.unfinishedReply;
  if (!u || session.isThinking) return null;
  for (let i = session.timeline.length - 1; i >= 0; i--) {
    const entry = session.timeline[i];
    if (timelineEntryKey(entry) === u.after) return u.kind;
    if (entry.kind === 'user' || entry.kind === 'assistant-turn' || entry.kind === 'skill-invocation') return null;
  }
  return null;
}
