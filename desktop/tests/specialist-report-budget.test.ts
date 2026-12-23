import { describe, it, expect } from 'vitest';
import { computeReportBudget } from '../src/main/harness/specialists/report-budget';

// The report cap is sized against what the parent can still afford, not a fixed number.
describe('computeReportBudget', () => {
  it('caps at the static budget when the parent has room', () =>
    expect(computeReportBudget({ staticCapTokens: 2000, parentRemainingTokens: 50_000, concurrentReporters: 1 })).toBe(2000));

  it('shrinks with parent headroom divided across reporters', () =>
    expect(computeReportBudget({ staticCapTokens: 2000, parentRemainingTokens: 8_000, concurrentReporters: 4 }))
      .toBe(Math.floor((8_000 * 0.5) / 4)));   // fraction 0.5, spec §3 (Hermes)

  it('never returns below a floor of 200 tokens', () =>
    expect(computeReportBudget({ staticCapTokens: 2000, parentRemainingTokens: 400, concurrentReporters: 4 })).toBe(200));

  // Infinity = the parent's occupancy is unmeasured: use the static cap, never the floor.
  it('falls back to the static cap when the parent headroom is unknown (Infinity)', () =>
    expect(computeReportBudget({ staticCapTokens: 2000, parentRemainingTokens: Infinity, concurrentReporters: 1 })).toBe(2000));

  // A parent already over its window reports negative remaining. The floor is
  // what keeps that from becoming a zero/negative budget (which truncateOutput
  // would render as an empty report with a notice — worse than a short answer).
  it('floors a negative headroom rather than returning zero', () =>
    expect(computeReportBudget({ staticCapTokens: 2000, parentRemainingTokens: -5_000, concurrentReporters: 1 })).toBe(200));

  // The real caller (formatSpecialistReport) passes `window - used` and several
  // concurrent reporters; this pins that shape.
  it('the window-minus-used case with concurrentReporters > 1 — the real delivery-time call shape', () => {
    const window = 32_000;
    const used = 12_000;
    const remaining = window - used; // 20,000 — exactly what formatSpecialistReport computes
    const budget = computeReportBudget({ staticCapTokens: 4_000, parentRemainingTokens: remaining, concurrentReporters: 3 });
    expect(budget).toBe(Math.floor((remaining * 0.5) / 3)); // 3,333 — headroom half, split three ways
  });
});
