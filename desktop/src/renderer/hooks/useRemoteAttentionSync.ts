import { useEffect, useRef } from 'react';
import { useChatStore } from '../state/chat-context';
import type { AttentionState } from '../state/chat-types';

/** Reports attentionState changes to main, so remote clients' dots match the desktop's. */
export function useRemoteAttentionSync() {
  const store = useChatStore();
  const lastByIdRef = useRef<Map<string, AttentionState>>(new Map());

  // Store subscription; bails for good if the API is absent at mount.
  useEffect(() => {
    const api = (window as any).claude;
    if (typeof api?.fireRemoteAttentionChanged !== 'function') return;
    const sync = () => {
      const last = lastByIdRef.current;
      const chatState = store.getState();
      for (const [sessionId, session] of chatState) {
        const prev = last.get(sessionId);
        if (prev !== session.attentionState) {
          last.set(sessionId, session.attentionState);
          api.fireRemoteAttentionChanged({ sessionId, state: session.attentionState });
        }
      }
      for (const sessionId of Array.from(last.keys())) {
        if (!chatState.has(sessionId)) last.delete(sessionId);
      }
    };
    sync();
    return store.subscribeAll(sync);
  }, [store]);
}
