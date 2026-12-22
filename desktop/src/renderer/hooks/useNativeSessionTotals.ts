// Session-so-far totals for the active session (spec §2). Sibling of
// useNativeSessionUsage, which returns the LAST TURN's usage and still feeds the
// context and speed chips — those two measure a moment, these measure a session.
// Keeping them separate is deliberate: merging them would force one of the two
// meanings onto chips that need the other.
//
import { useSessionSelector } from '../state/chat-context';
import type { SessionChatState } from '../state/chat-types';
import type { SessionTotals } from '../state/session-totals';

const totalsOf = (s: SessionChatState): SessionTotals | null => s.totals ?? null;

export function useNativeSessionTotals(sessionId: string | null): SessionTotals | null {
  return useSessionSelector(sessionId, totalsOf, null);
}
