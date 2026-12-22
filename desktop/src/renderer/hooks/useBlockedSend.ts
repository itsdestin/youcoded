// App's refusal of a send and its notice. Every automated PTY writer asks the same gate (pty-input-gate.ts sendBlock).
import { useCallback, useRef } from 'react';
import { useChatStore } from '../state/chat-context';
import { sendBlock, pendingCardRef } from '../state/pty-input-gate';
import { clearChatNotice, showChatNotice } from '../state/chat-notice-store';
import { blockedSendNotice } from '../utils/blocked-send-toast';

export type SendBlock = NonNullable<ReturnType<typeof sendBlock>>;

interface Io {
  openTerminal: (sessionId: string) => void;
}

export function useBlockedSend(io: Io) {
  // Latest callbacks, stable functions.
  const ioRef = useRef(io);
  ioRef.current = io;
  const store = useChatStore();

  /** `retry` adds "Send anyway". */
  const showBlockedSend = useCallback((sid: string, block: SendBlock, retry?: () => void) => {
    const { openTerminal } = ioRef.current;
    const notice = blockedSendNotice(block, pendingCardRef(store.getState().get(sid)), {
      dismiss: () => clearChatNotice(sid, 'held'), retry,
      openTerminal: () => openTerminal(sid),
    });
    showChatNotice(sid, {
      ...notice,
      // Derived, so the notice leaves by itself once the card is answered.
      stillTrue: () => !!sendBlock(store.getSession(sid), sid),
      // For hosts reading terminal text themselves (ChatNotice.recheckEverySecond).
      recheckEverySecond: true,
    });
  }, [store]);

  /** True, with the notice shown, when a send must not happen now. */
  const notifyIfPtyBlocked = useCallback((sid: string): boolean => {
    const block = sendBlock(store.getState().get(sid), sid);
    if (block) showBlockedSend(sid, block);
    return !!block;
  }, [showBlockedSend]);

  return { showBlockedSend, notifyIfPtyBlocked };
}
