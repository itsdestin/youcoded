import type { AssistantTurn, ChatAction, ChatState } from './chat-types';

/** Actions that mean "the reply in progress just changed". Their time becomes the reply's shown time. */
const TURN_ACTIVITY_TYPES: ReadonlySet<ChatAction['type']> = new Set<ChatAction['type']>([
  'TRANSCRIPT_ASSISTANT_TEXT', 'TRANSCRIPT_ASSISTANT_REASONING', 'TRANSCRIPT_TOOL_USE',
  'TRANSCRIPT_TOOL_RESULT', 'TRANSCRIPT_TURN_COMPLETE', 'TRANSCRIPT_INTERRUPT', 'NATIVE_TOOL_PREPARING',
]);

/**
 * Moves the reply's `timestamp` to the latest thing in it, once after every reducer case.
 * Uses the event's recorded time, so replay matches live; only forward.
 */
export function touchTurnTime(prev: ChatState, next: ChatState, id: string, action: ChatAction): ChatState {
  if (!TURN_ACTIVITY_TYPES.has(action.type)) return next;
  const at = (action as { timestamp?: number }).timestamp;
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return next;
  const session = next.get(id);
  if (!session) return next;
  // A turn-ending action has already cleared currentTurnId; the turn it ended is the one before.
  const turnId = session.currentTurnId ?? prev.get(id)?.currentTurnId;
  const turn = turnId ? session.assistantTurns.get(turnId) : undefined;
  if (!turnId || !turn || turn.timestamp === at) return next;
  // A reply THIS action created takes its time outright: some creation paths stamp the screen's
  // clock, which "only forward" could never pull back.
  const created = !prev.get(id)?.assistantTurns.has(turnId);
  // Whole minutes only: the bubble shows minutes, and copying the reply map per tool result is costly.
  if (!created && Math.floor(at / 60_000) <= Math.floor((turn.timestamp ?? 0) / 60_000)) return next;
  // Reuse a map this action already copied.
  const fresh = session.assistantTurns !== prev.get(id)?.assistantTurns;
  const assistantTurns = fresh ? session.assistantTurns as Map<string, AssistantTurn> : new Map(session.assistantTurns);
  assistantTurns.set(turnId, { ...turn, timestamp: at });
  const out = new Map(next);
  out.set(id, { ...session, assistantTurns });
  return out;
}
