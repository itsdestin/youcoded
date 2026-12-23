// True for one animation window after `key` changes, never on mount (a cold launch is not a
// switch). The window opens DURING RENDER, not in an effect, or one frame paints the new
// content before the fade starts from invisible. It opens on any change; for one direction,
// AND in the state: `useOneShotWindow(active) && active`.
import { useEffect, useState } from 'react';

/** Used if the stylesheet cannot be read: today's --dur-switch plus the slack below. */
export const MOTION_WINDOW_FALLBACK_MS = 500;
/** The animation starts at first paint, after our clock; removing the class early cancels it. */
const MOTION_WINDOW_SLACK_MS = 120;

let defaultWindowMs: number | null = null;

/** The default window, read ONCE off `--dur-switch` (theme-independent :root, pinned by
*  animation-frame-budget.test.ts), so the two cannot drift apart. */
export function defaultMotionWindowMs(): number {
  if (defaultWindowMs != null) return defaultWindowMs;
  let ms = NaN;
  if (typeof document !== 'undefined') {
    const v = getComputedStyle(document.documentElement).getPropertyValue('--dur-switch').trim();
    const n = parseFloat(v);
    ms = v.endsWith('ms') ? n : v.endsWith('s') ? n * 1000 : NaN;
  }
  defaultWindowMs = Number.isFinite(ms) && ms > 0 ? Math.round(ms + MOTION_WINDOW_SLACK_MS) : MOTION_WINDOW_FALLBACK_MS;
  return defaultWindowMs;
}

/** Test seam. */
export function resetDefaultMotionWindowForTests(): void { defaultWindowMs = null; }

interface Window { key: unknown; open: boolean; gen: number }

export function useOneShotWindow(key: unknown, durationMs = defaultMotionWindowMs()): boolean {
  const [win, setWin] = useState<Window>({ key, open: false, gen: 0 });

  // Derived state: a new `gen` restarts the clock on back-to-back changes.
  if (win.key !== key) setWin({ key, open: true, gen: win.gen + 1 });

  useEffect(() => {
    if (!win.open) return;
    const t = setTimeout(() => setWin(w => (w.gen === win.gen ? { ...w, open: false } : w)), durationMs);
    return () => clearTimeout(t);
  }, [win.open, win.gen, durationMs]);

  return win.open;
}
