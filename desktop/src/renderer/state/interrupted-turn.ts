import type { AssistantTurn, SessionChatState } from './chat-types';

/** Mark the affected bubble without changing its partial text, segments or measured usage. */
export function interruptedAssistantTurns(session: Pick<SessionChatState, 'assistantTurns' | 'currentTurnId' | 'timeline'>): Map<string, AssistantTurn> {
  const assistantTurns = new Map(session.assistantTurns);
  const turnId = session.currentTurnId ?? cutOffTurnId(session);
  const turn = turnId ? assistantTurns.get(turnId) : undefined;
  // Interruption is a lifecycle fact, not new content or usage.
  if (turnId && turn) {
    assistantTurns.set(turnId, {
      ...turn,
      stopReason: 'interrupted',
    });
  }
  return assistantTurns;
}

/** The newest reply when it never finished, for an interrupt with no turn in flight: after a
 *  restart, history pages never set `currentTurnId`, yet Claude Code's resume placeholder
 *  arrives live. Only unconfirmed bubbles may sit below it, and it has no stop reason. */
function cutOffTurnId(session: Pick<SessionChatState, 'assistantTurns' | 'timeline'>): string | null {
  for (let i = session.timeline.length - 1; i >= 0; i--) {
    const entry = session.timeline[i];
    if (entry.kind === 'user' && entry.pending) continue;
    if (entry.kind !== 'assistant-turn') return null;
    return session.assistantTurns.get(entry.turnId)?.stopReason ? null : entry.turnId;
  }
  return null;
}
