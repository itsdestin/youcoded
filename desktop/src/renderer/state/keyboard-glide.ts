// The keyboard glide's arithmetic (pure). Page effects: hooks/keyboard-live-lift.ts; the height
// source and frame clock: hooks/useVisualViewport.ts.

/** Glide length and curve follow Android's keyboard slide. */
const IME_GLIDE_MS = 300;

/** cubic-bezier(0.2, 0, 0, 1) at progress t (0-1): x(u) is solved for u by bisection, then y(u). */
function imeEase(t: number): number {
  const bez = (a: number, b: number, u: number) => 3 * a * u * (1 - u) ** 2 + 3 * b * u * u * (1 - u) + u ** 3;
  let lo = 0, hi = 1, u = t;
  for (let i = 0; i < 20; i++) { u = (lo + hi) / 2; if (bez(0.2, 0, u) < t) lo = u; else hi = u; }
  return bez(0, 1, u);
}

export type Glide = { from: number; to: number; start: number; cur: number };
export const newGlide = (): Glide => ({ from: 0, to: 0, start: 0, cur: 0 });

/** Point the glide at a new height. `glide: false` jumps there at once. */
export function aimGlide(g: Glide, to: number, glide: boolean, now: number): void {
  if (to === g.to) return;
  g.from = g.cur; g.to = to; g.start = now;
  if (!glide) g.cur = to;
}

/** Advance to `now`. True while the glide is still moving. */
export function stepGlide(g: Glide, now: number): boolean {
  if (g.cur === g.to) return false;
  const t = Math.min(1, (now - g.start) / IME_GLIDE_MS);
  g.cur = t >= 1 ? g.to : g.from + (g.to - g.from) * imeEase(t);
  return t < 1;
}
