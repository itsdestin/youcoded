import { useSyncExternalStore } from 'react';
import { useOnScreen } from '../state/on-screen-context';

// One clock for every seconds counter: one interval, only while subscribed, paused while
// document.hidden with an immediate tick on return. The snapshot is the time in ms, so a
// pause loses nothing.

let now = Date.now();
let timerId: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function tick(): void {
  now = Date.now();
  listeners.forEach((cb) => cb());
}

function start(): void {
  if (timerId === null && !document.hidden) timerId = setInterval(tick, 1000);
}

function stop(): void {
  if (timerId !== null) {
    clearInterval(timerId);
    timerId = null;
  }
}

function onVisibilityChange(): void {
  if (document.hidden) {
    stop();
  } else if (listeners.size > 0) {
    tick(); // catch the counters up at once rather than after a further second
    start();
  }
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (listeners.size === 1) {
    // Refresh, or the first subscriber after idle reads a stale clock.
    now = Date.now();
    document.addEventListener('visibilitychange', onVisibilityChange);
    start();
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) {
      stop();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}

const subscribeNever = () => () => {};

/** Text from the clock; re-renders only when the TEXT changes. */
export function useClockText(active: boolean, textAt: (now: number) => string): string {
  const onScreen = useOnScreen();
  const counting = active && onScreen;
  if (counting && timerId === null && !document.hidden) now = Date.now();
  const read = () => textAt(now);
  return useSyncExternalStore(counting ? subscribe : subscribeNever, read, read);
}
const getNow = () => now;

/**
* The clock in ms, updated each second while `active` (pass "still counting"). Also still in a
* chat that is off screen (OnScreenContext).
*/
export function useSecondsTick(active: boolean): number {
  // Hidden chats stay mounted; they must not tick.
  const onScreen = useOnScreen();
  const counting = active && onScreen;
  // With no clock running the reading may be minutes old; freshen before the first frame.
  if (counting && timerId === null && !document.hidden) now = Date.now();
  return useSyncExternalStore(counting ? subscribe : subscribeNever, getNow, getNow);
}
