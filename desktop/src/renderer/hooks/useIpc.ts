import { useEffect, useRef } from 'react';
// window.claude's type is in shared/backend-contract.ts.

export function usePtyOutput(
  sessionId: string | null,
  onData: (data: string) => void,
) {
  const cbRef = useRef(onData);
  cbRef.current = onData;

  useEffect(() => {
    if (!sessionId) return;

    // Per-session channel: a global listener per terminal would run every callback for every chunk.
    return window.claude.on.ptyOutputForSession(sessionId, (data: string) => cbRef.current(data));
  }, [sessionId]);
}
