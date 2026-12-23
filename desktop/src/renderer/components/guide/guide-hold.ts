// What keeps the buddy quiet. A window the app raises by itself, or a button the person needs, must not be
// covered by (or compete with) the tour or a tip. Counted, so two holders cannot release each other.
import { useEffect, useSyncExternalStore } from 'react';

/** 'all' holds the tour and tips; 'tips' holds tips only; 'top' docks the tour at the top. */
export type GuideHold = 'all' | 'tips' | 'top';

const held: Record<GuideHold, number> = { all: 0, tips: 0, top: 0 };
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export function useHoldGuide(active: boolean, what: GuideHold): void {
  useEffect(() => {
    if (!active) return;
    held[what] += 1;
    emit();
    return () => { held[what] -= 1; emit(); };
  }, [active, what]);
}

export const useTourHeld = () => useSyncExternalStore(subscribe, () => held.all > 0);
export const useTipsHeld = () => useSyncExternalStore(subscribe, () => held.all > 0 || held.tips > 0);
export const useGuideAtTop = () => useSyncExternalStore(subscribe, () => held.top > 0);
