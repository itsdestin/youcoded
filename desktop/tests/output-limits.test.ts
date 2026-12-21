// Pinning tests for the output-limit rules (plan 2026-12-18 §2). Each rule names its source.
import { describe, it, expect } from 'vitest';
import { outputCapFor, thinkingBudgetFor, boostedOutputCap, affordableTokensFrom402, availableOutputTokensFromError, clampedRetryCap } from '../src/main/providers/output-cap';
import { capRetryFor } from '../src/main/harness/output-cap-retry';
import { planContextBudget } from '../src/main/harness/compaction';

describe('the cap is the model maximum, clamped to the room left in the window', () => {
  it('OpenRouter has no fixed 32k ceiling: it takes the catalog maximum (32k only when the catalog has none)', () => {
    expect(outputCapFor('openrouter', 128_000)).toBe(128_000);
    expect(outputCapFor('openrouter', 8_192)).toBe(8_192);
    expect(outputCapFor('openrouter', null)).toBe(32_000);
  });
  it('local and custom endpoints get up to 32k, never more than half their window', () => {
    expect(outputCapFor('local-engine', null, 131_072)).toBe(32_000);
    expect(outputCapFor('local-engine', null, 32_768)).toBe(16_384);
    expect(outputCapFor('openai-compatible', 64_000, 262_144)).toBe(32_000);
    expect(outputCapFor('openai-compatible', 4_096, 262_144)).toBe(4_096);
  });
  it('the cap that is sent shrinks with the prompt (replyCap) so a long chat never asks for more than fits', () => {
    const plan = planContextBudget({ contextLength: 200_000, fixedCost: 8_000, summaryOverhead: 512, maxTokens: 128_000, estimatedInput: 120_000 });
    expect(plan.replyCap).toBe(200_000 - 120_000 - plan.margin);
    expect(plan.replyCap).toBeLessThan(128_000);
  });
  it('the reply reserve is the cap actually planned (a quarter of the window at most), not a fixed 16k', () => {
    expect(planContextBudget({ contextLength: 200_000, fixedCost: 8_000, summaryOverhead: 512, maxTokens: 8_000 }).replyReserve).toBe(8_000);
    expect(planContextBudget({ contextLength: 200_000, fixedCost: 8_000, summaryOverhead: 512, maxTokens: 128_000 }).replyReserve).toBe(50_000);
  });
});

describe('thinkingBudgetFor: thinking may use the allowance except the answer\'s room (a quarter, at least 1,024)', () => {
  it('lets thinking take three quarters of a large cap', () => { expect(thinkingBudgetFor(32_000)).toBe(24_000); });
  it('leaves at least 1,024 for the answer when the cap is small', () => {
    expect(thinkingBudgetFor(2_048)).toBe(1_024);
    expect(thinkingBudgetFor(1_500)).toBe(476);
    expect(thinkingBudgetFor(1_024)).toBe(0);
    expect(thinkingBudgetFor(0)).toBe(0);
    for (const cap of [1_025, 2_048, 3_000, 10_000, 65_536]) expect(cap - thinkingBudgetFor(cap)).toBeGreaterThanOrEqual(1_024);
  });
});

describe('boostedOutputCap (Hermes turn_truncation.py boosted_output_cap)', () => {
  it('doubles per attempt, never below the failed cap, at most max(32768, 2 x cap)', () => {
    expect(boostedOutputCap(8_192, 1, null)).toBe(16_384);
    expect(boostedOutputCap(8_192, 2, null)).toBe(32_768);
    expect(boostedOutputCap(8_192, 3, null)).toBe(32_768);          // ceiling max(32768, 2*8192)
    expect(boostedOutputCap(16_000, 1, null, 24_000)).toBe(32_000); // base*2 = 32000 >= cap; 2*cap = 48000 > 32768 ceiling
    expect(boostedOutputCap(8_192, 1, null, 20_000)).toBe(20_000);  // never below the cap that failed
  });
  it('never goes above the model maximum, and returns the cap unchanged when already there', () => {
    expect(boostedOutputCap(8_192, 3, 20_000)).toBe(20_000);
    expect(boostedOutputCap(64_000, 1, 64_000)).toBe(64_000);
  });
});

describe('OpenRouter 402 "can only afford N" retries once at N (Hermes turn_recovery.py)', () => {
  const MSG = 'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 56272. To increase, visit https://openrouter.ai/settings/credits and add more credits';
  it('reads the number and keeps a 64-token margin', () => { expect(affordableTokensFrom402(MSG)).toBe(56_272 - 64); });
  it('treats a tiny or absent budget as a real out-of-credit', () => {
    expect(affordableTokensFrom402('You requested up to 65536 tokens, but can only afford 300.')).toBeNull();
    expect(affordableTokensFrom402('Insufficient credits')).toBeNull();
  });
  it('capRetryFor: the ProviderAccountError OpenRouter rethrows (providerMessage) and a plain 402 both qualify, only when lower than the failed cap', () => {
    const wrapped = Object.assign(new Error("There isn't enough OpenRouter credit left for this reply."), { errorCode: 'openrouter-credit-short', providerMessage: MSG });
    expect(capRetryFor(wrapped, 65_536)).toEqual({ cap: 56_208, reason: 'afford-402' });
    const raw = Object.assign(new Error('402'), { statusCode: 402, responseBody: JSON.stringify({ error: { message: MSG, code: 402 } }) });
    expect(capRetryFor(raw, 65_536)).toEqual({ cap: 56_208, reason: 'afford-402' });
    expect(capRetryFor(raw, 40_000)).toBeNull();   // already within budget: do not spin
    expect(capRetryFor(Object.assign(new Error('402'), { statusCode: 402, responseBody: '{"error":{"message":"Insufficient credits"}}' }), 65_536)).toBeNull();
  });
});

describe('"max_tokens too large" retries once with the room the provider names (Hermes model_metadata.py)', () => {
  it('reads Anthropic, OpenRouter-style and DashScope wordings', () => {
    expect(availableOutputTokensFromError('max_tokens: 100000 > 64000, which is the maximum allowed number of output tokens')).toBe(64_000);
    expect(availableOutputTokensFromError('Range of max_tokens should be [1, 8192]')).toBe(8_192);
    expect(availableOutputTokensFromError("This endpoint's maximum context length is 131072 tokens. However, you requested about 140000 tokens (100000 of text input, 5000 of tool input, 35000 in the output)")).toBe(26_072);
  });
  it('ignores a prompt-too-long refusal (that is fixed by summarising, not by a smaller reply)', () => {
    expect(availableOutputTokensFromError('prompt is too long: 213462 tokens > 200000 maximum')).toBeNull();
    expect(availableOutputTokensFromError('Invalid API key')).toBeNull();
  });
  it('lowers the cap by a 64-token margin and never raises it', () => {
    expect(clampedRetryCap(26_072, 32_000)).toBe(26_008);
    expect(clampedRetryCap(40_000, 32_000)).toBeNull();
  });
  it('capRetryFor accepts a 400 with the message in the body', () => {
    const e = Object.assign(new Error('bad request'), { statusCode: 400, responseBody: JSON.stringify({ error: { message: 'Range of max_tokens should be [1, 8192]' } }) });
    expect(capRetryFor(e, 16_000)).toEqual({ cap: 8_128, reason: 'too-large' });
  });
});
