import { useEffect, useRef } from 'react';
// WHY (2026-09-29 one-core R2): the `declare global` that described window.claude lived here
// (~540 lines, a second copy of the bridge types). It now lives in shared/backend-contract.ts,
// which declares Window['claude'] from the one contract preload, remote-shim and the workbench's
// mock-shim are all checked against (tsconfig includes src/**, so it is always in the program).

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
