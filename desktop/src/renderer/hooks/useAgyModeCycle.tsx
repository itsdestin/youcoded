// The mode chip and Shift+Tab in an Antigravity chat (state/agy-mode.ts). Auto is the last stop: the first time it shows the
// same warning as Full auto, and Cancel goes on to Default.
import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { useFirstTimeGate } from '../components/FirstTimeWarning';
import { getAgySide, setAgyModePending } from '../state/agy-side-store';
import { AUTO_SETTLE_MS, applyAgyMode, isLooseAgyMode, nextAgyMode } from '../state/agy-mode';

/** `shown`: the chat on screen. */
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
  // Also dropped on chat switch: Auto must not come on where nobody is looking.
  useEffect(() => () => { drop(); }, [drop, shown]);

  const go = useCallback((sessionId: string, mode: string) => {
    const retry = () => { if (getAgySide(sessionId).modeId !== mode) go(sessionId, mode); };
    if (!isLooseAgyMode(mode)) { void applyAgyMode(sessionId, mode, retry); return; }
    const from = getAgySide(sessionId).modeId;
    let asked = false;  // warning on screen: accepting it is the choice
    gate(() => {
      if (asked) { void applyAgyMode(sessionId, mode, retry); return; }
      setAgyModePending(sessionId, true);
      held.current = { sessionId, mode, timer: setTimeout(() => {
        drop();
        // The chat may have closed, or the mode changed, while we waited.
        if (getAgySide(sessionId).modeId === from) void applyAgyMode(sessionId, mode, retry);
      }, AUTO_SETTLE_MS) };
    }, () => { const next = nextAgyMode(sessionId, mode); if (next) go(sessionId, next); });
    asked = true;
  }, [gate, drop]);

  const cycle = useCallback((sessionId: string) => {
    const was = drop();
    const passing = was?.sessionId === sessionId ? was.mode : undefined;
    // Both presses would count from the same mode and one would be lost.
    if (getAgySide(sessionId).modePending) return;
    const next = nextAgyMode(sessionId, passing);
    if (next) go(sessionId, next);
  }, [drop, go]);

  return { cycle, gate, dialog };
}
