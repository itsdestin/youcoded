// The chip and Shift+Tab in an Antigravity chat: one press moves to the next mode (state/agy-mode.ts). A mode that asks less (Auto) is the
// last stop: the first time it shows the same warning Full auto does, and Cancel there goes on to Default.
import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { useFirstTimeGate } from '../components/FirstTimeWarning';
import { getAgySide, setAgyModePending } from '../state/agy-side-store';
import { AUTO_SETTLE_MS, applyAgyMode, isLooseAgyMode, nextAgyMode } from '../state/agy-mode';

/** `shown` is the chat on screen. */
export function useAgyModeCycle(shown: string | null): { cycle: (sessionId: string) => void; gate: (proceed: () => void, declined?: () => void) => void; dialog: ReactNode } {
  const { gate, dialog } = useFirstTimeGate('agy-auto');
  /** A loose mode waiting to be switched on. */
  const held = useRef<{ sessionId: string; mode: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const drop = useCallback(() => {
    const was = held.current;
    if (!was) return null;
    clearTimeout(was.timer);
    held.current = null;
    setAgyModePending(was.sessionId, false);
    return was;
  }, []);
  // WHY also when another chat is opened: Auto would come on where nobody is looking. The chip there still says the mode it is really in.
  useEffect(() => () => { drop(); }, [drop, shown]);

  const go = useCallback((sessionId: string, mode: string) => {
    const retry = () => { if (getAgySide(sessionId).modeId !== mode) go(sessionId, mode); };
    if (!isLooseAgyMode(mode)) { void applyAgyMode(sessionId, mode, retry); return; }
    const from = getAgySide(sessionId).modeId;
    let asked = false; // true once the warning is on screen: accepting it is the choice, so there is nothing left to wait for
    gate(() => {
      if (asked) { void applyAgyMode(sessionId, mode, retry); return; }
      setAgyModePending(sessionId, true);
      held.current = { sessionId, mode, timer: setTimeout(() => {
        drop();
        // WHY checked again: the chat may have been closed, or Antigravity may have changed the mode itself, while we waited.
        if (getAgySide(sessionId).modeId === from) void applyAgyMode(sessionId, mode, retry);
      }, AUTO_SETTLE_MS) };
    }, () => { const next = nextAgyMode(sessionId, mode); if (next) go(sessionId, next); });
    asked = true;
  }, [gate, drop]);

  const cycle = useCallback((sessionId: string) => {
    const was = drop();
    const passing = was?.sessionId === sessionId ? was.mode : undefined;
    // WHY a press waits for a change that is being answered: both would count from the same mode and one press would be lost.
    if (getAgySide(sessionId).modePending) return;
    const next = nextAgyMode(sessionId, passing);
    if (next) go(sessionId, next);
  }, [drop, go]);

  return { cycle, gate, dialog };
}
