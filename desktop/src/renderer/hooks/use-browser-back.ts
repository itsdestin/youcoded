// In a phone web browser on remote access, Back would leave the app. While anything can be dismissed, hold ONE extra
// history entry; Back spends it and closes the top of the dismissal stack. Closing another way takes the entry back.
// Not in the phone app (it has its own Back) or a computer's browser.
import { useEffect, useRef } from 'react';

const MARK = 'youcoded-dismiss';

export function useBrowserBackDismiss(enabled: boolean, depth: number, dismissTop: () => void): void {
  const dismiss = useRef(dismissTop);
  dismiss.current = dismissTop;
  // Our entry is on top; the next popstate is our own take-back.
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
      // A Back that closed nothing leaves the depth unchanged, so re-hold by timer or the next Back leaves the app.
      rehold = window.setTimeout(() => {
        if (depthNow.current > 0 && !held.current) { history.pushState({ [MARK]: true }, ''); held.current = true; }
      }, 0);
    };
    window.addEventListener('popstate', onPop);
    // The re-hold must not outlive the layout.
    return () => { window.removeEventListener('popstate', onPop); window.clearTimeout(rehold); };
  }, [enabled]);

  // Every depth change: hold an entry again as needed.
  useEffect(() => {
    if (!enabled) return;
    if (depth > 0 && !held.current) {
      history.pushState({ [MARK]: true }, '');
      held.current = true;
    } else if (depth === 0 && held.current) {
      held.current = false;
      // Only take back an entry still ours on top, or going back would undo a navigation.
      if ((history.state as Record<string, unknown> | null)?.[MARK]) { quiet.current = true; history.back(); }
    }
  }, [enabled, depth]);
}
