import { useEffect, useRef, useState } from 'react';

// The shown progress glides to each reported value and, between reports, creeps toward `ceiling` (never reaching it, never
// going back), so a long step does not look frozen.

/** ms: glide to a report; creep toward the ceiling. */
export const GLIDE_MS = 450;
export const CREEP_MS = 7000;

/** One easing step. Pure. */
export function easeProgress(shown: number, target: number, ceiling: number, dt: number): number {
  const cap = Math.max(target, ceiling);
  if (shown < target) return shown + (target - shown) * (1 - Math.exp(-dt / GLIDE_MS));
  return shown + Math.max(0, cap - shown) * (1 - Math.exp(-dt / CREEP_MS));
}

/** Shown percentage (0–100). */
export function useEasedProgress(target: number, ceiling: number, enabled = true): number {
  const [shown, setShown] = useState(target);
  // `value` accumulates; React hears only of visible (0.05%) moves.
  const live = useRef({ value: target, drawn: target, target, ceiling });
  live.current.target = target; live.current.ceiling = ceiling;
  useEffect(() => {
    const s = live.current;
    if (!enabled) { s.value = s.drawn = s.target; setShown(s.target); return; }
    let raf = 0; let last = performance.now();
    // performance.now(): a throttled browser can repeat frame timestamps.
    const tick = () => {
      const now = performance.now();
      const dt = Math.min(250, Math.max(0, now - last)); last = now; // a backgrounded page must not leap on return
      s.value = easeProgress(s.value, s.target, s.ceiling, dt);
      if (Math.abs(s.value - s.drawn) >= 0.05) { s.drawn = s.value; setShown(s.value); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [enabled]);
  return shown;
}
