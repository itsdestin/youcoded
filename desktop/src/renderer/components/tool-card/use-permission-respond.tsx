// How an answer to a waiting ask is delivered, shared by the approval row and the question card.
import { useCallback, useState } from 'react';

/**
 * Three outcomes of a respond:
 *  - `false`: the host says the request is already closed, so it expired (`onFailed`);
 *  - a rejection: UNANSWERED, not expired. Over remote access that includes the 30 s timeout, and the
 *    request MAY have run; marking it expired on every device would claim the answer was lost. The
 *    card stays answerable and says only what is known;
 *  - anything else: delivered (`onResponded`; `responding` stays true until the card goes away).
 */
export function usePermissionRespond(onResponded?: () => void, onFailed?: () => void) {
  const [responding, setResponding] = useState(false);
  // Set when an answer got no reply; `refusal` is the host's own reason when it refused one. Cleared on the next try.
  const [failure, setFailure] = useState<{ refusal?: string } | null>(null);
  const respond = useCallback(async (send: () => Promise<unknown>) => {
    setResponding(true);
    setFailure(null);
    try {
      if ((await send()) === false) {
        console.warn('Permission response not delivered — socket already closed');
        setResponding(false);
        onFailed?.();
        return;
      }
      onResponded?.();
    } catch (err) {
      console.error('Failed to respond to permission:', err);
      setResponding(false);
      const why = (err as { refusal?: unknown } | null)?.refusal;
      setFailure(typeof why === 'string' && why ? { refusal: why } : {});
    }
  }, [onResponded, onFailed]);
  return { responding, failure, respond };
}

/** The line under an answer that got no reply: its fate is unknown, so it says only that. */
export function UnconfirmedNote() {
  return (
    <p role="alert" className="text-3xs text-fg-muted leading-relaxed">
      YouCoded couldn&apos;t confirm your answer reached the session. If this is still waiting for you, answer again.
    </p>
  );
}
