// Pinning tests for the honest numbers (plan 2026-12-18 §5): meter math, provider cost preference, tiered prices,
// reasoning as a subset, and the retry cost guard.
import { describe, it, expect } from 'vitest';
import { contextUsedAfterStep, replayedOutputTokens, carriesReasoning } from '../src/main/harness/context-meter';
import { costForUsage, costForSteps, preferredCostUsd, ratesForPrompt, isFreePricing } from '../src/main/harness/pricing';
import { EmptyRetryGuard, EMPTY_COST_THRESHOLD_USD } from '../src/main/harness/empty-retry-guard';

describe('context meter: real prompt tokens plus what the step added that stays in the chat', () => {
  it('the reported case: 22,823 in + 32,000 out that was all thinking reads 22,823, not 54,823', () => {
    expect(contextUsedAfterStep({ inputTokens: 22_823, outputTokens: 32_000, reasoningTokens: 32_000, reasoningReplayed: false })).toBe(22_823);
  });
  it('reasoning counts only when it will be replayed', () => {
    const u = { inputTokens: 10_000, outputTokens: 3_000, reasoningTokens: 2_000 };
    expect(contextUsedAfterStep({ ...u, reasoningReplayed: false })).toBe(11_000);
    expect(contextUsedAfterStep({ ...u, reasoningReplayed: true })).toBe(13_000);
  });
  it('a provider that does not report reasoning subtracts nothing; a bogus reasoning count cannot go below zero', () => {
    expect(replayedOutputTokens({ outputTokens: 500, reasoningReplayed: false })).toBe(500);
    expect(replayedOutputTokens({ outputTokens: 500, reasoningTokens: 900, reasoningReplayed: false })).toBe(0);
  });
  it('the reserved output cap is never added (only reported output is)', () => {
    expect(contextUsedAfterStep({ inputTokens: 5_000, outputTokens: 0, reasoningReplayed: false })).toBe(5_000);
  });
  it('detects whether a saved assistant message carries thinking', () => {
    expect(carriesReasoning([{ role: 'assistant', content: [{ type: 'reasoning', text: 'x' }, { type: 'text', text: 'y' }] }])).toBe(true);
    expect(carriesReasoning([{ role: 'assistant', content: [{ type: 'text', text: 'y' }] }, { role: 'user', content: 'hi' }])).toBe(false);
  });
});

describe('cost shown: provider-reported when present, our estimate otherwise', () => {
  it('prefers the provider figure, including a reported zero', () => {
    expect(preferredCostUsd({ free: false, providerCostUsd: 0.31, estimatedCostUsd: 0.2 })).toBe(0.31);
    expect(preferredCostUsd({ free: false, providerCostUsd: 0, estimatedCostUsd: 0.2 })).toBe(0);
  });
  it('falls back to the estimate when the provider said nothing, and stays null for free models', () => {
    expect(preferredCostUsd({ free: false, providerCostUsd: undefined, estimatedCostUsd: 0.2 })).toBe(0.2);
    expect(preferredCostUsd({ free: false, providerCostUsd: undefined, estimatedCostUsd: null })).toBeNull();
    expect(preferredCostUsd({ free: true, providerCostUsd: 0.5, estimatedCostUsd: null })).toBeNull();
  });
});

describe('tiered prices (pi calculateCost, opencode usage.ts)', () => {
  const pricing = { in: 3, out: 15, tiers: [{ aboveTokens: 200_000, in: 6, out: 22.5 }] };
  const usage = (inputTokens: number, outputTokens = 0) => ({ inputTokens, outputTokens, cacheReadTokens: 0, cacheCreationTokens: 0 });
  it('a request up to the threshold uses the base card, above it the tier', () => {
    expect(ratesForPrompt(pricing, 200_000)).toBe(pricing);
    expect(ratesForPrompt(pricing, 200_001)).toBe(pricing.tiers[0]);
    expect(costForUsage(usage(100_000), pricing)).toBeCloseTo(0.3, 6);
    expect(costForUsage(usage(300_000), pricing)).toBeCloseTo(1.8, 6);
  });
  it('a turn is priced per request, so many small requests never cross the threshold together', () => {
    const steps = [usage(150_000), usage(150_000)];
    const total = usage(300_000);
    expect(costForSteps(steps, total, pricing)).toBeCloseTo(0.9, 6);       // 2 x (150k at $3/M)
    expect(costForUsage(total, pricing)).toBeCloseTo(1.8, 6);               // the one-sum shortcut would be wrong here
    expect(costForSteps(steps, total, { in: 3, out: 15 })).toBeCloseTo(0.9, 6); // no tiers: unchanged arithmetic
  });
  it('a card with a charging tier is not free', () => {
    expect(isFreePricing({ in: 0, out: 0, tiers: [{ aboveTokens: 1, in: 1, out: 1 }] })).toBe(false);
    expect(isFreePricing({ in: 0, out: 0 })).toBe(true);
  });
});

describe('retry cost guard for empty replies (Hermes empty_response_guard.py)', () => {
  const empty = (over: Partial<Parameters<EmptyRetryGuard['record']>[0]> = {}) => ({ model: 'm', finishReason: 'stop', usagePresent: true, zeroOutput: true, costUsd: 0.01, ...over });
  it('two proven zero-output empties in a row stop retrying', () => {
    const g = new EmptyRetryGuard();
    g.record(empty()); expect(g.mayRetry(0)).toBe(true);
    g.record(empty()); expect(g.deterministic()).toBe(true); expect(g.mayRetry(1)).toBe(false);
  });
  it('fails open: missing usage, generated tokens or a different finish reason never classify', () => {
    for (const second of [empty({ usagePresent: false, zeroOutput: false }), empty({ zeroOutput: false }), empty({ finishReason: 'other' })]) {
      const g = new EmptyRetryGuard(); g.record(empty()); g.record(second);
      expect(g.deterministic()).toBe(false);
    }
  });
  it('an attempt costing $0.25 or more leaves a budget of one retry; unknown cost keeps the default of three', () => {
    const g = new EmptyRetryGuard();
    g.record(empty({ zeroOutput: false, costUsd: EMPTY_COST_THRESHOLD_USD }));
    expect(g.budget()).toBe(1); expect(g.mayRetry(0)).toBe(true); expect(g.mayRetry(1)).toBe(false);
    const h = new EmptyRetryGuard(); h.record(empty({ zeroOutput: false, costUsd: null }));
    expect(h.budget()).toBe(3);
  });
  it('a real step resets the streak', () => {
    const g = new EmptyRetryGuard(); g.record(empty()); g.record(empty()); g.reset();
    expect(g.deterministic()).toBe(false); expect(g.mayRetry(0)).toBe(true);
  });
});
