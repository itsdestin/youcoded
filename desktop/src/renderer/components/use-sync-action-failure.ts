// Backup & sync: the one "that action failed" notice at the top of the popup, and scrolling it into view.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTheme } from '../state/theme-context';
import { plainMessage } from '../utils/ipc-error';

export type FailAction = (message: string, e: unknown, retry: () => void) => void;

export function useSyncActionFailure() {
  // WHY (card #134, error inventory Settings rows for Back up all now / Pause / Remove / Edit / Dismiss / rename device /
  // all-backups toggle): each of these ended in `catch {}`, so a failed action looked like a button that did nothing, and a
  // failed save looked saved. One notice at the top of the main view says which action failed, with the real reason under
  // Details and Try again re-running that same action. A success clears it.
  const [actionFailure, setActionFailure] = useState<{ message: string; details?: string; retry: () => void } | null>(null);
  // N2 (Destin): scroll the failure notice into view when a NEW failure arrives. The effect depends on the notice object, which
  // is created once per failure, so ordinary re-renders and later successes do not scroll. Reduced motion (the OS setting or the
  // app's Reduced effects) jumps instead of animating.
  const failureRef = useRef<HTMLDivElement>(null);
  const { reducedEffects } = useTheme();
  useEffect(() => {
    if (!actionFailure) return;
    const osReduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const el = failureRef.current;
    if (!el) return;
    const behavior = osReduced || reducedEffects ? 'auto' : 'smooth';
    // Scroll ONLY the popup's own scroller (never the page behind it): scrollIntoView would also move every scrollable ancestor.
    // The popup's header sits outside that scroller, so nothing sticky can cover the notice; 8px of air above it.
    const scroller = el.closest('.dialog-scroll') as HTMLElement | null;
    if (scroller && typeof scroller.scrollTo === 'function') {
      const box = el.getBoundingClientRect();
      const view = scroller.getBoundingClientRect();
      if (box.top >= view.top && box.bottom <= view.bottom) return; // already fully in view: no needless movement
      const top = scroller.scrollTop + (box.top - view.top) - 8;
      scroller.scrollTo({ top: Math.max(0, top), behavior });
    } else {
      el.scrollIntoView?.({ block: 'start', behavior });
    }
  }, [actionFailure]); // eslint-disable-line react-hooks/exhaustive-deps -- reducedEffects is read at the moment of a new failure only
  const failAction = useCallback((message: string, e: unknown, retry: () => void) => {
    setActionFailure({ message, details: plainMessage(e, ''), retry });
  }, []);
  const clearFailure = useCallback(() => setActionFailure(null), []);
  return { actionFailure, setActionFailure, clearFailure, failAction, failureRef };
}
