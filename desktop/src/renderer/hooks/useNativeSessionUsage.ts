import type { SessionChatState, SessionContext, TurnUsage } from '../state/chat-types';
import { useSessionSelector } from '../state/chat-context';
import { selectNativeUsage, nativeContextWindow } from '../state/usage-snapshot';

// The status bar's readings of one chat. Each hands useSessionSelector a primitive or an object the chat store owns.
// WHY the last two are records and not merged objects: the reducer replaces them only when they change.

const windowOf = (s: SessionChatState) => nativeContextWindow(s);
const sizeOf = (s: SessionChatState): SessionContext['contextSize'] => s.sessionContext?.contextSize ?? null;
const effortOf = (s: SessionChatState): SessionContext['effort'] => s.sessionContext?.effort ?? null;
const overrideOf = (s: SessionChatState) => s.contextUsedOverride ?? null;

/** Completed turns carrying usage, saturating at 2: the cache-reuse chip only asks "is this the first one?", which
 *  tells "nothing to reuse yet" from "nothing was reused". */
function turnsWithUsageOf(session: SessionChatState): 0 | 1 | 2 {
  let seen = 0;
  // Backward: the turns that count are the recent ones, so this normally stops after a couple of entries.
  for (let i = session.timeline.length - 1; i >= 0; i--) {
    const entry = session.timeline[i];
    if (entry.kind !== 'assistant-turn') continue;
    if (!session.assistantTurns.get(entry.turnId)?.usage) continue;
    seen++;
    if (seen === 2) return 2;
  }
  return seen as 0 | 1;
}

/** Measured progress, else the latest completed turn's usage, else null. */
export const useNativeSessionUsage = (sessionId: string | null): TurnUsage | null =>
  useSessionSelector(sessionId, selectNativeUsage, null);

/** The window the context chip divides by — see nativeContextWindow for why it is not simply the last turn's. */
export const useNativeContextWindow = (sessionId: string | null): number | null =>
  useSessionSelector(sessionId, windowOf, null);

/** How this native chat's size is decided (the host's session record), for the Context popup. */
export const useNativeContextSize = (sessionId: string | null): SessionContext['contextSize'] =>
  useSessionSelector(sessionId, sizeOf, null);

/** The model picker's Effort row for this built-in chat: the levels the model supports, whether thinking can be
 *  switched off, and what the chat is set to. */
export const useNativeEffort = (sessionId: string | null): SessionContext['effort'] =>
  useSessionSelector(sessionId, effortOf, null);

/** Occupancy the harness re-based after a /compact or /clear, or null. Kept apart from the usage object, which the
 *  store owns; selectNativeStatusChips combines the two. */
export const useNativeContextOverride = (sessionId: string | null): number | null =>
  useSessionSelector(sessionId, overrideOf, null);

export const useTurnsWithUsage = (sessionId: string | null): 0 | 1 | 2 =>
  useSessionSelector(sessionId, turnsWithUsageOf, 0);
