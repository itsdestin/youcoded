import { useEffect } from 'react';

/** Tells the computer whether somebody is looking at this terminal: a size lent to a phone goes back then (session-manager.ts). */
export function useTerminalLooked(sessionId: string, visible: boolean): void {
  useEffect(() => {
    if (!visible) return;
    const say = () => window.claude.session.terminalLooked?.(sessionId, document.hasFocus());
    say();
    window.addEventListener('focus', say);
    window.addEventListener('blur', say);
    return () => {
      window.removeEventListener('focus', say);
      window.removeEventListener('blur', say);
      window.claude.session.terminalLooked?.(sessionId, false);
    };
  }, [visible, sessionId]);
}
