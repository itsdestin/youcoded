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
  const depthNow = useRef(depth);
  depthNow.current = depth;

  useEffect(() => {
    if (!enabled) return;
    let rehold = 0;
    const onPop = () => {
      if (quiet.current) { quiet.current = false; return; }
      if (!held.current) return;
      held.current = false;
      dismiss.current();
      // WHY (fresh review, 2026-12-10): a Back that closed nothing (the top layer refused, or kept its count) leaves the
      // depth unchanged, so the effect below never re-runs, and the NEXT Back would leave the app. Re-hold once the
      // close has had its turn if something is still open and nothing held an entry meanwhile.
      rehold = window.setTimeout(() => {
        if (depthNow.current > 0 && !held.current) { history.pushState({ [MARK]: true }, ''); held.current = true; }
      }, 0);
    };
    window.addEventListener('popstate', onPop);
    // The re-hold must not outlive the screen layout that asked for it (second review).
    return () => { window.removeEventListener('popstate', onPop); window.clearTimeout(rehold); };
  }, [enabled]);

  // Runs on every change of depth: 0 → 1 holds an entry; after a Back closed one of two, 2 → 1 holds a fresh one.
  useEffect(() => {
    if (!enabled) return;
    if (depth > 0 && !held.current) {
      history.pushState({ [MARK]: true }, '');
      held.current = true;
    } else if (depth === 0 && held.current) {
      held.current = false;
      // Only take back an entry that is still ours on top: if the page's history moved on (a link, a hash change),
      // going back would undo that instead. Either way nothing is held any more, so the next open holds afresh.
      if ((history.state as Record<string, unknown> | null)?.[MARK]) { quiet.current = true; history.back(); }
    }
  }, [enabled, depth]);
}
