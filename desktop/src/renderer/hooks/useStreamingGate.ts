import { useCallback } from 'react';
import { useSyncExternalStore } from 'react';
import { useChatStore } from '../state/chat-context';
import type { AttentionState, SessionChatState } from '../state/chat-types';
import { sendsThroughNativeChannel } from '../../shared/session-capabilities';

// Attention states where the turn is over (no Stop button). An exclusion list on purpose: a
// new state fails OPEN, keeping the only way to stop a turn on a phone (no ESC key). 'stuck'
// and 'stalled' are still running, Claude Code's stuck spinner included.
const TURN_IS_OVER = new Set<AttentionState>(['session-died', 'error']);

/** "A reply is still being written". Not raw `isThinking`, which stays true forever in the
*  lost-message state. */
export function isTurnBusy(session: Pick<SessionChatState, 'isThinking' | 'attentionState'>): boolean {
  return session.isThinking && !TURN_IS_OVER.has(session.attentionState);
}

// Returns a boolean from the store so the composer does not re-render on every streamed token
// (useChatState would).
export function useStreamingGate(sessionId: string): boolean {
  const store = useChatStore();

  const getSnapshot = useCallback((): boolean => {
    return isTurnBusy(store.getSession(sessionId));
  }, [store, sessionId]);

  const subscribe = useCallback(
    (cb: () => void) => store.subscribeSession(sessionId, cb),
    [store, sessionId],
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}

/** A summary the app runs itself (built-in or Antigravity chat): it takes minutes and refuses messages, so
 *  Stop shows. Claude Code's own compacting is a turn and is covered by isTurnBusy. */
export function isStoppableCompaction(session: Pick<SessionChatState, 'compactionPending'>, provider: string | undefined): boolean {
  return sendsThroughNativeChannel(provider) && !!session.compactionPending;
}

export function useStoppableCompaction(sessionId: string, provider: string | undefined): boolean {
  const store = useChatStore();
  const getSnapshot = useCallback(() => isStoppableCompaction(store.getSession(sessionId), provider), [store, sessionId, provider]);
  const subscribe = useCallback((cb: () => void) => store.subscribeSession(sessionId, cb), [store, sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

// Is the turn actually WORKING (drives the Stop button's motion, not its visibility): still
// while stuck/parked or while a permission card waits on the user. Walks only
// activeTurnToolIds.
export function useTurnIsWorking(sessionId: string): boolean {
  const store = useChatStore();

  const getSnapshot = useCallback((): boolean => {
    const session = store.getSession(sessionId);
    if (!session.isThinking || session.attentionState !== 'ok') return false;
    for (const id of session.activeTurnToolIds) {
      if (session.toolCalls.get(id)?.status === 'awaiting-approval') return false;
    }
    return true;
  }, [store, sessionId]);

  const subscribe = useCallback(
    (cb: () => void) => store.subscribeSession(sessionId, cb),
    [store, sessionId],
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}
