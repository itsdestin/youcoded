import { useEffect, useRef, useState } from 'react';

// A progress bar that moves like one (Destin, 2026-12-14, first-run setup on his iPhone: "the downloading bar is a bit jumpy
// (quickly skips 10 tools, waits around forever on 1 or 2) ... make it look like it's making progress mid-step"). The box
// reports what it knows only now and then: a tool count, a download's bytes every few seconds. Drawn as they arrive, the bar
// leaps when several land together and freezes on one big package. So the bar SHOWN is not the number reported:
//   · it glides to a higher reported value instead of jumping (a skip of ten tools takes about a second to cross);
//   · with nothing new, it creeps forward, slower and slower, toward `ceiling` — a little past what is known, never beyond
//     the end of the stage — so a long step still reads as working. It never reaches the ceiling, and it never goes back.
// The page does not claim more than "a bit further along than the last report": the ceiling is the next report's worth.

/** Time constants, ms: how fast the shown value closes on a higher report, and how slowly it creeps toward the ceiling. */
export const GLIDE_MS = 450;
export const CREEP_MS = 7000;

/** One step of the easing: `shown` after `dt` ms, given the latest report and the ceiling it may creep to. Pure. */
export function easeProgress(shown: number, target: number, ceiling: number, dt: number): number {
  const cap = Math.max(target, ceiling);
  if (shown < target) return shown + (target - shown) * (1 - Math.exp(-dt / GLIDE_MS));
  // Creeping: an exponential approach to the cap, so it slows as it nears it and can never pass it.
  return shown + Math.max(0, cap - shown) * (1 - Math.exp(-dt / CREEP_MS));
}

/** The shown percentage for `target` (0–100). `ceiling` is how far it may creep while no new report comes. */
export function useEasedProgress(target: number, ceiling: number, enabled = true): number {
  const [shown, setShown] = useState(target);
  // `value` is the exact easing state; `drawn` is what was last handed to React. Creeping moves ~0.003 points a frame, so
  // the state must keep adding up on its own and React is told only once it has moved a visible amount (0.05% of the bar).
  const live = useRef({ value: target, drawn: target, target, ceiling });
  live.current.target = target; live.current.ceiling = ceiling;
  useEffect(() => {
    const s = live.current;
    if (!enabled) { s.value = s.drawn = s.target; setShown(s.target); return; }
    let raf = 0; let last = performance.now();
    // WHY performance.now() and not the frame's own timestamp: a headless or throttled browser can hand every frame the same
    // timestamp, which made dt 0 and froze the bar; the clock itself is always right.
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
