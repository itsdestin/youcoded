// Notices from inside the backend that the whole app was paused and resumed: a timer that fires very late
// knows it. Needed because iOS may have cut the line the app's "back on screen" message travels over.
export interface PauseWatchOptions {
  /** How often to look at the clock. */
  tickMs?: number;
  /** A tick this late means the app was paused, not merely busy. */
  gapMs?: number;
  now?: () => number;
}

/** Calls `onResume(pausedMs)` each time the backend runs again after a pause. Returns a stop function. */
export function watchForPause(onResume: (pausedMs: number) => void, opts: PauseWatchOptions = {}): () => void {
  const tickMs = opts.tickMs ?? 5_000;
  const gapMs = opts.gapMs ?? 30_000;
  const now = opts.now ?? Date.now;
  let last = now();
  const timer = setInterval(() => {
    const at = now();
    const late = at - last - tickMs;
    last = at;
    if (late >= gapMs) onResume(late);
  }, tickMs);
  // Never the reason the backend stays alive.
  timer.unref?.();
  return () => clearInterval(timer);
}
