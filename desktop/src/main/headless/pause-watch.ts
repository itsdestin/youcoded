// Notices, from inside the backend, that the whole app was paused and has just been let run again.
//
// WHY (2026-12-04, first overnight on a real iPhone, card #89): the app was opened after about five hours off
// screen and ended on "iOS paused YouCoded for too long". The backend's log for that moment shows the page's
// connection found dead and then nothing: no check of its own door, no reopening. The only thing that made the
// backend check its door was the app's "back on screen" message, and that message travels over a line iOS may
// have cut during the same pause. WHICH of the lines was dead that morning is NOT known. This removes the
// dependence: a paused program's clock jumps, so a timer that expected to tick every few seconds and instead
// ticks minutes late knows a pause just ended, with no message from anyone.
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
