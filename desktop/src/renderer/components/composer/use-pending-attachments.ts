// Files still on their way into a chat's box (a phone uploads them one at a time). Like a long paste: that chat shows a
// waiting card and holds Send until they land, so a message never goes without its file.
import { useCallback, useRef, useState } from 'react';

export function usePendingAttachments() {
  const pending = useRef(new Map<string, number>());
  const [, redraw] = useState(0);

  /** Starts one wait for this chat; call the answer once it has landed or failed (calling again does nothing). */
  const hold = useCallback((sessionId: string): (() => void) => {
    const count = (by: number) => { pending.current.set(sessionId, (pending.current.get(sessionId) ?? 0) + by); redraw((n) => n + 1); };
    count(1);
    let held = true;
    return () => { if (held) { held = false; count(-1); } };
  }, []);

  /** Read at send time: state would be a render behind. */
  const busy = useCallback((sessionId: string) => (pending.current.get(sessionId) ?? 0) > 0, []);

  return { hold, busy };
}
