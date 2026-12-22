import { useEffect, useRef } from 'react';

/** `pty:reset:<sessionId>`: clear the terminal, a full redraw follows. Only the remote shim fires it. Callback read through a ref. */
export function usePtyReset(sessionId: string | null, onReset: () => void): void {
  const cbRef = useRef(onReset);
  cbRef.current = onReset;

  useEffect(() => {
    if (!sessionId) return;
    const subscribe = window.claude?.on?.ptyResetForSession as
      | ((sid: string, cb: () => void) => () => void)
      | undefined;
    if (typeof subscribe !== 'function') return;
    return subscribe(sessionId, () => cbRef.current());
  }, [sessionId]);
}
