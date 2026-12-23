import type { AnimationEvent } from 'react';

/**
 * onAnimationStart for a looping mark: start its loop at the page's time zero, so every copy changes frame together and
 * the screen redraws once for all of them instead of once each (8 status dots: 4 redraws a second, not 32).
 */
export function alignToSharedClock(e: AnimationEvent<HTMLElement>): void {
  // subtree: the loop may run on a child.
  for (const animation of e.currentTarget.getAnimations?.({ subtree: true }) ?? []) animation.startTime = 0;
}
