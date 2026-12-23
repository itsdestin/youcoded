// A file picked, pasted or dropped on a phone or browser takes a while to reach the computer. The chat it is
// meant for shows that, and holds Send, until it has arrived.
import { useCallback, useRef, useState } from 'react';

export function usePendingUploads() {
  const pending = useRef(new Map<string, number>());
  const [, redraw] = useState(0);

  /** Returns the call that ends this one. */
  const start = useCallback((sessionId: string): (() => void) => {
    const count = (by: number) => { pending.current.set(sessionId, (pending.current.get(sessionId) ?? 0) + by); redraw((n) => n + 1); };
    count(1);
    return () => count(-1);
  }, []);

  return {
    start,
    /** Read at send time: state would be a render behind. */
    busy: (sessionId: string) => (pending.current.get(sessionId) ?? 0) > 0,
  };
}
