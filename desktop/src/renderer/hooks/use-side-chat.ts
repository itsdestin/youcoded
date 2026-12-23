// What a chat shown outside the main window's chat area (the buddy, the chat beside a page) needs to behave like the
// full one: the waiting-card check before a send, and the queued-message buttons. One copy for both.
import { useCallback, useRef, useState } from 'react';
import type { InputBarHandle } from '../components/InputBar';
import { useChatDispatch, useChatStore } from '../state/chat-context';
import { createConversationQueueActions } from '../state/conversation-queue-actions';
import { showRoutineToast } from '../state/floating-notices';
import { useBlockedSend, type SendBlock } from './useBlockedSend';

export function useSideChat(sessionId: string | null, provider: string | undefined, openTerminal: (sessionId: string) => void) {
  const chatStore = useChatStore();
  const dispatch = useChatDispatch();
  const getSessionState = useCallback((sid: string) => chatStore.getState().get(sid), [chatStore]);
  const { showBlockedSend } = useBlockedSend({ openTerminal });
  const onSendBlocked = useCallback((retry: () => void, block: SendBlock) => {
    if (sessionId) showBlockedSend(sessionId, block, retry);
  }, [sessionId, showBlockedSend]);
  const inputBarRef = useRef<InputBarHandle>(null);
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const [queueActions] = useState(() => createConversationQueueActions({
    provider: () => providerRef.current,
    composer: () => inputBarRef.current, session: getSessionState, dispatch, toast: showRoutineToast,
  }));
  return { inputBarRef, getSessionState, onSendBlocked, queueActions };
}
