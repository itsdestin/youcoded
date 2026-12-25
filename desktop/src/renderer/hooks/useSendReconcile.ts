// Says on a message whether the computer got it after a dropped connection: on reconnect, on an unanswered request and on
// demand (SEND_CHECK_EVENT). It never sends anything; "Send again" is the person's.
import { useEffect, useRef } from 'react';
import { useChatDispatch, useChatStore } from '../state/chat-context';
import { REMOTE_RECONNECTED_EVENT, OUTCOME_UNKNOWN_EVENT } from '../remote-events';
import { reconcileSends, SEND_CHECK_EVENT } from '../state/send-reconcile';
import { settleSavedQueueSends } from '../state/submit-outgoing';
import { KEPT_ID_PREFIX } from '../state/send-ids';
import { peekFirstMessage } from '../state/past-chat-reader';

export function useSendReconcile(): void {
  const dispatch = useChatDispatch();
  const store = useChatStore();
  const busy = useRef(false);
  const again = useRef(false);

  useEffect(() => {
    const run = async () => {
      // One at a time; a request meanwhile runs once more.
      if (busy.current) { again.current = true; return; }
      busy.current = true;
      try {
        do {
          again.current = false;
          // Queue sends are settled against the queue; their bubbles bind by sendId (queue-bubbles.ts).
          await settleSavedQueueSends();
          await reconcileSends({
            unconfirmed: () => {
              const out: Array<{ sessionId: string; sendId: string }> = [];
              for (const [sessionId, session] of store.getState()) {
                const held = peekFirstMessage(sessionId)?.sendId; // waits for the chat to start: never sent, so there is nothing to ask
                for (const e of session.timeline) if (e.kind === 'user' && e.pending === true && e.sendId && e.sendId !== held && !e.sendId.startsWith(KEPT_ID_PREFIX)) out.push({ sessionId, sendId: e.sendId });
              }
              return out;
            },
            ask: (sessionId, ids) => {
              const ask = (window.claude?.session as { sendOutcomes?: (s: string, i: string[]) => Promise<any> } | undefined)?.sendOutcomes;
              return ask ? ask(sessionId, ids) : Promise.resolve(undefined);
            },
            apply: (sessionId, sendId, note) => dispatch({ type: 'SEND_NOTE', sessionId, sendId, note }),
          });
        } while (again.current);
      } finally { busy.current = false; }
    };
    const onEvent = () => { void run(); };
    // Only chat messages carry a `sendId`.
    const onOutcome = (e: Event) => { if ((e as CustomEvent).detail?.sendId) void run(); };
    // Also at start, for sends saved before the app closed.
    void settleSavedQueueSends();
    window.addEventListener(REMOTE_RECONNECTED_EVENT, onEvent);
    window.addEventListener(OUTCOME_UNKNOWN_EVENT, onOutcome);
    window.addEventListener(SEND_CHECK_EVENT, onEvent);
    return () => {
      window.removeEventListener(REMOTE_RECONNECTED_EVENT, onEvent);
      window.removeEventListener(OUTCOME_UNKNOWN_EVENT, onOutcome);
      window.removeEventListener(SEND_CHECK_EVENT, onEvent);
    };
  }, [dispatch, store]);
}
