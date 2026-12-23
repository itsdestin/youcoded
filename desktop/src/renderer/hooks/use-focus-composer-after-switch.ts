import { useCallback, useEffect, useRef } from 'react';

/**
* After a pointer switch in chat view, the message box takes focus. The strip marks which switches count
* (`markPointerSwitch`: not keyboard, not automatic). Known edge: the Shift-hold switcher waits for the box to blur.
* InputBar.focusAfterSwitch decides whether focus may move.
*/
const INTENT_MS = 1500;
let markedAt = -Infinity;
export function markPointerSwitch(): void { markedAt = Date.now(); }

export function useFocusComposerAfterSwitch(
  sessionId: string | null,
  viewMode: 'chat' | 'terminal',
  focusComposer: () => void,
): (id: string) => void {
  const pending = useRef<string | null>(null);
  const noteUserSwitch = useCallback((id: string) => {
    if (Date.now() - markedAt > INTENT_MS) return;
    markedAt = -Infinity;  // single use
    pending.current = id;
  }, []);
  const focusRef = useRef(focusComposer);
  focusRef.current = focusComposer;
  useEffect(() => {
    if (pending.current !== sessionId) return;
    pending.current = null;
    if (viewMode !== 'chat') return;  // terminal view focuses itself
    // The pill takes focus as the press finishes, after this commit.
    const raf = requestAnimationFrame(() => focusRef.current());
    return () => cancelAnimationFrame(raf);
  }, [sessionId, viewMode]);
  return noteUserSwitch;
}
