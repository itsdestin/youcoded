// Session-so-far totals. useNativeSessionUsage is the LAST turn's (a moment, not a session); deliberately separate.
import { useSessionSelector } from '../state/chat-context';
import type { SessionChatState } from '../state/chat-types';
import type { SessionTotals } from '../state/session-totals';

const totalsOf = (s: SessionChatState): SessionTotals | null => s.totals ?? null;

export function useNativeSessionTotals(sessionId: string | null): SessionTotals | null {
  return useSessionSelector(sessionId, totalsOf, null);
}
