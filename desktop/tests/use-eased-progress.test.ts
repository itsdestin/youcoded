import { describe, it, expect } from 'vitest';
import { easeProgress, GLIDE_MS, CREEP_MS } from '../src/renderer/hooks/use-eased-progress';

// Setup's bar (Destin, 2026-12-14): "quickly skips 10 tools, waits around forever on 1 or 2 ... more consistent movement".
// Run the easing the way the screen does: 16 ms frames.
function run(shown: number, target: number, ceiling: number, ms: number): number[] {
  const out = [shown];
  for (let t = 0; t < ms; t += 16) { shown = easeProgress(shown, target, ceiling, 16); out.push(shown); }
  return out;
}

describe('easeProgress', () => {
  it('glides to a higher report instead of jumping: ten tools at once take about a second to cross', () => {
    const f = run(10, 20, 21, 2000);
    expect(f[1] - f[0]).toBeLessThan(0.5);            // the first frame moves a sliver, not ten points
    const at = (ms: number) => f[Math.round(ms / 16)];
    expect(at(GLIDE_MS)).toBeGreaterThan(10 + 10 * 0.55); // past half way after one time constant
    expect(at(2000)).toBeGreaterThan(19.5);          // and has arrived
    for (let i = 1; i < f.length; i++) expect(f[i]).toBeGreaterThanOrEqual(f[i - 1]); // never back
  });

  it('keeps moving while nothing new is reported, but never reaches the ceiling', () => {
    const f = run(20, 20, 21.5, 60_000);
    expect(f[Math.round(3000 / 16)]).toBeGreaterThan(20.3); // visibly alive within 3 s
    expect(Math.max(...f)).toBeLessThan(21.5);               // a minute on, still below the cap
    for (let i = 1; i < f.length; i++) expect(f[i]).toBeGreaterThanOrEqual(f[i - 1]);
  });

  it('slows as it nears the ceiling (no end-of-step lurch)', () => {
    const f = run(20, 20, 21.5, 30_000);
    const early = f[Math.round(3000 / 16)] - f[0];
    const late = f[f.length - 1] - f[f.length - 1 - Math.round(3000 / 16)];
    expect(late).toBeLessThan(early / 3);
  });

  it('a new report that lands inside the creep is reached smoothly, without going back', () => {
    const creeping = run(20, 20, 21.5, 4000);
    const shown = creeping[creeping.length - 1];
    const f = run(shown, 22.4, 23.9, 1500);
    expect(f[f.length - 1]).toBeGreaterThan(22);
    for (let i = 1; i < f.length; i++) expect(f[i]).toBeGreaterThanOrEqual(f[i - 1]);
  });

  it('a stage that has the same ceiling as its report does not move', () => {
    const f = run(30, 30, 30, 5000);
    expect(f[f.length - 1]).toBe(30);
  });

  it('exposes sane time constants', () => { expect(GLIDE_MS).toBeLessThan(CREEP_MS); });
});
