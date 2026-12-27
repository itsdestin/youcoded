import { useEffect } from 'react';

const SIGNS_OF_SOMEBODY = ['focus', 'pointermove', 'pointerdown', 'keydown', 'wheel'] as const;
const SAY_AGAIN_MS = 2000;

/**
 * Tells the computer somebody is looking at this terminal: a size lent to a phone goes back then (session-manager.ts).
 * WHY an action and not just focus: a computer left with this window in front has nobody at it.
 */
export function useTerminalLooked(sessionId: string, visible: boolean): void {
  useEffect(() => {
    if (!visible) return;
    let said = -Infinity;
    const say = () => {
      if (!document.hasFocus() || Date.now() - said < SAY_AGAIN_MS) return;
      said = Date.now();
      window.claude.session.terminalLooked?.(sessionId);
    };
    say(); // coming to this terminal is such an action
    for (const sign of SIGNS_OF_SOMEBODY) window.addEventListener(sign, say, { capture: true, passive: true });
    return () => { for (const sign of SIGNS_OF_SOMEBODY) window.removeEventListener(sign, say, true); };
  }, [visible, sessionId]);
}
