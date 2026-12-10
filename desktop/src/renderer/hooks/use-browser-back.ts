// The browser's own Back closes the top screen, menu or popup (Destin, 2026-12-10: "we should also apply this new ui to
// browser remote access when opened on mobile").
//
// WHY: in the phone app, Back reaches the app (MainActivity → system:back → useDismissTop), so it closes Settings, the
// ☰ menu or a popup. In a phone's web browser on remote access, Back (the swipe from the screen's edge) is the
// browser's: with nothing in the page's history, it left YouCoded altogether. So while anything can be dismissed, the
// page holds ONE extra history entry; Back spends it, and that closes the top of the dismissal stack instead. If
// something is still open under it, a fresh entry is held for the next Back. When the stack empties another way (the
// ✕, Escape), the entry is taken back quietly so history never piles up.
//
// Only in a phone-layout web browser: the phone app has its own Back, and a computer's browser keeps its Back button
// for leaving the page (a desktop user does not expect it to close a popup).
import { useEffect, useRef } from 'react';

const MARK = 'youcoded-dismiss';

export function useBrowserBackDismiss(enabled: boolean, depth: number, dismissTop: () => void): void {
  const dismiss = useRef(dismissTop);
  dismiss.current = dismissTop;
  // Whether our entry is on top of the history now, and whether the next popstate is our own quiet take-back.
  const held = useRef(false);
  const quiet = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    const onPop = () => {
      if (quiet.current) { quiet.current = false; return; }
      if (!held.current) return;
      held.current = false;
      dismiss.current();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [enabled]);

  // Runs on every change of depth: 0 → 1 holds an entry; after a Back closed one of two, 2 → 1 holds a fresh one.
  useEffect(() => {
    if (!enabled) return;
    if (depth > 0 && !held.current) {
      history.pushState({ [MARK]: true }, '');
      held.current = true;
    } else if (depth === 0 && held.current && (history.state as Record<string, unknown> | null)?.[MARK]) {
      held.current = false;
      quiet.current = true;
      history.back();
    }
  }, [enabled, depth]);
}
