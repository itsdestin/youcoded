// "Close your dialog", for the tour: settings dialogs keep their own `open` state, so each
// listens for a window event.
import { useEffect } from 'react';

const RESET_EVENT = 'youcoded:guide-reset';
const ADVANCE_EVENT = 'youcoded:guide-advance';

export function requestGuideAdvance(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(ADVANCE_EVENT));
}

export function useGuideAdvance(next: () => void): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.addEventListener(ADVANCE_EVENT, next);
    return () => window.removeEventListener(ADVANCE_EVENT, next);
  }, [next]);
}

export function requestGuideReset(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(RESET_EVENT));
}

export function useGuideReset(close: () => void): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.addEventListener(RESET_EVENT, close);
    return () => window.removeEventListener(RESET_EVENT, close);
  }, [close]);
}
