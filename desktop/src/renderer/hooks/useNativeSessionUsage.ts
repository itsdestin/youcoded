import type { SessionChatState, SessionContext, TurnUsage } from '../state/chat-types';
import { useSessionSelector } from '../state/chat-context';
import { selectNativeUsage, nativeContextWindow } from '../state/usage-snapshot';

// The status bar's per-chat readings, each a primitive or a store-owned object.

const windowOf = (s: SessionChatState) => nativeContextWindow(s);
const sizeOf = (s: SessionChatState): SessionContext['contextSize'] => s.sessionContext?.contextSize ?? null;
const effortOf = (s: SessionChatState): SessionContext['effort'] => s.sessionContext?.effort ?? null;
const overrideOf = (s: SessionChatState) => s.contextUsedOverride ?? null;

/** Completed turns with usage, capped at 2 ("nothing to reuse yet" vs "nothing reused"). */
function turnsWithUsageOf(session: SessionChatState): 0 | 1 | 2 {
  let seen = 0;
  // Backward: normally stops after a few.
  for (let i = session.timeline.length - 1; i >= 0; i--) {
    const entry = session.timeline[i];
    if (entry.kind !== 'assistant-turn') continue;
    if (!session.assistantTurns.get(entry.turnId)?.usage) continue;
    seen++;
    if (seen === 2) return 2;
  }
  return seen as 0 | 1;
}

/** Measured progress, else the latest turn's usage, else null. */
export const useNativeSessionUsage = (sessionId: string | null): TurnUsage | null =>
  useSessionSelector(sessionId, selectNativeUsage, null);

/** The context chip's divisor (see nativeContextWindow). */
export const useNativeContextWindow = (sessionId: string | null): number | null =>
  useSessionSelector(sessionId, windowOf, null);

/** For the Context popup. */
export const useNativeContextSize = (sessionId: string | null): SessionContext['contextSize'] =>
  useSessionSelector(sessionId, sizeOf, null);

/** The model picker's Effort row. */
export const useNativeEffort = (sessionId: string | null): SessionContext['effort'] =>
  useSessionSelector(sessionId, effortOf, null);

/** Occupancy re-based after /compact or /clear, or null (selectNativeStatusChips combines). */
export const useNativeContextOverride = (sessionId: string | null): number | null =>
  useSessionSelector(sessionId, overrideOf, null);

export const useTurnsWithUsage = (sessionId: string | null): 0 | 1 | 2 =>
  useSessionSelector(sessionId, turnsWithUsageOf, 0);
