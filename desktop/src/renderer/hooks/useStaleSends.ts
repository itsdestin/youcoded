// The clock for stale-sends.ts: one timer per chat store finds sent bubbles waiting too long for their echo (SENDS_STALE).
// A poll, not a timer per send, so reloaded and refilled bubbles are seen too.
import { useEffect } from 'react';
import { useChatDispatch, useChatStore } from '../state/chat-context';
import { peekFirstMessage } from '../state/past-chat-reader';
import { dueStaleSends } from '../state/stale-sends';

const CHECK_EVERY_MS = 5_000;
/** Grace after the window is shown again, while it catches up. */
const SHOWN_GRACE_MS = 15_000;

export function useStaleSends(): void {
  const dispatch = useChatDispatch();
  const store = useChatStore();
  useEffect(() => {
    let shownAt = 0;
    const onVisibility = () => { if (!document.hidden) shownAt = Date.now(); };
    const tick = () => {
      // Hidden means idle.
      if (document.hidden) return;
      const now = Date.now();
      if (now - shownAt < SHOWN_GRACE_MS) return;
      for (const [sessionId, session] of store.getState()) {
        const messageIds = dueStaleSends(session.timeline, now, peekFirstMessage(sessionId)?.sendId);
        if (messageIds.length) dispatch({ type: 'SENDS_STALE', sessionId, messageIds, now });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    const timer = setInterval(tick, CHECK_EVERY_MS);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisibility); };
  }, [dispatch, store]);
}
