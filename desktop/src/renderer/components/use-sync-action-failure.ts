// Backup & sync: the one "that action failed" notice at the top of the popup, and scrolling it into view.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTheme } from '../state/theme-context';
import { plainMessage } from '../utils/ipc-error';

export type FailAction = (message: string, e: unknown, retry: () => void) => void;

export function useSyncActionFailure() {
  // A failed action must not look like a dead button. A success clears it.
  const [actionFailure, setActionFailure] = useState<{ message: string; details?: string; retry: () => void } | null>(null);
  // Scroll a new failure into view.
  const failureRef = useRef<HTMLDivElement>(null);
  const { reducedEffects } = useTheme();
  useEffect(() => {
    if (!actionFailure) return;
    const osReduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const el = failureRef.current;
    if (!el) return;
    const behavior = osReduced || reducedEffects ? 'auto' : 'smooth';
    // Scroll ONLY the popup's scroller: scrollIntoView moves every scrollable ancestor.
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
