// Pinning tests for the overflow wording table, rate-limit exclusion, silent overflow and retry-after-ms (plan §4).
import { describe, it, expect } from 'vitest';
import { isOverflowWording, silentOverflowKind, OVERFLOW_PATTERNS, isCerebrasBodylessOverflow } from '../src/main/providers/overflow-patterns';
import { isContextOverflow, SilentContextOverflow } from '../src/main/providers/context-overflow';
import { classifyFailure, retryAfterSeconds, retryWaitMs } from '../src/main/providers/provider-failure';

describe('provider wording that means "too long" (ported from pi overflow.ts)', () => {
  it.each([
    ['anthropic', 'prompt is too long: 213462 tokens > 200000 maximum'],
    ['openai', 'Your input exceeds the context window of this model'],
    ['litellm', "Requested token count exceeds the model's maximum context length of 131072 tokens"],
    ['google', 'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)'],
    ['xai', "This model's maximum prompt length is 131072 but the request contains 537812 tokens"],
    ['groq', 'Please reduce the length of the messages or completion'],
    ['together', "The input (9000 tokens) is longer than the model's context length (8192 tokens)."],
    ['llama.cpp', 'the request exceeds the available context size, try increasing it'],
    ['lm studio', 'tokens to keep from the initial prompt is greater than the context length'],
    ['kimi', 'Your request exceeded model token limit: 262144 (requested: 300000)'],
    ['ollama', 'prompt too long; exceeded max context length by 12 tokens'],
    ['dashscope', 'Range of input length should be [1, 129024]'],
  ])('%s', (_name, message) => { expect(isOverflowWording(message, 400)).toBe(true); });

  it('has a provider label on every pattern', () => { for (const p of OVERFLOW_PATTERNS) expect(p.provider.length).toBeGreaterThan(0); });

  it('never reads rate-limit wording as overflow, even when it contains an overflow phrase', () => {
    expect(isOverflowWording('ThrottlingException: Too many tokens, please wait before trying again.', 400)).toBe(false);
    expect(isOverflowWording('Rate limit reached: too many tokens per minute', 400)).toBe(false);
    expect(isOverflowWording('Too many requests', 400)).toBe(false);
  });

  it('only for statuses a too-long refusal can have: 429, 401, 402, 403 and 5xx never', () => {
    for (const status of [401, 402, 403, 429, 500, 503]) expect(isOverflowWording('prompt is too long', status)).toBe(false);
    for (const status of [undefined, 400, 413, 422]) expect(isOverflowWording('prompt is too long', status)).toBe(true);
  });

  it("Cerebras' body-less 400/413 counts, from Cerebras only", () => {
    expect(isCerebrasBodylessOverflow('400 status code (no body)', 'https://api.cerebras.ai/v1/chat/completions')).toBe(true);
    expect(isCerebrasBodylessOverflow('400 status code (no body)', 'https://example.com/v1')).toBe(false);
  });

  it('isContextOverflow and classifyFailure agree: status first, wording second', () => {
    const wording = Object.assign(new Error('Please reduce the length of the messages or completion'), { statusCode: 400 });
    expect(isContextOverflow(wording, 'someid', 'openai-compatible')).toBe(true);
    expect(classifyFailure(wording)).toEqual({ kind: 'too-long', code: 'context-too-long' });
    const rate = Object.assign(new Error('Too many tokens, please wait before trying again.'), { statusCode: 429 });
    expect(isContextOverflow(rate, 'someid', 'openai-compatible')).toBe(false);
    expect(classifyFailure(rate).kind).toBe('temporary');
    expect(isContextOverflow(Object.assign(new Error('x'), { statusCode: 413 }), 'someid')).toBe(true);
  });
});

describe('overflow a provider never reports as an error (pi isContextOverflow cases 2 and 3)', () => {
  it('a successful stop whose prompt is bigger than the window (z.ai)', () => {
    expect(silentOverflowKind({ finishReason: 'stop', inputTokens: 140_000, cacheReadTokens: 0, outputTokens: 50, contextWindow: 128_000 })).toBe('accepted-over-window');
    expect(silentOverflowKind({ finishReason: 'stop', inputTokens: 100_000, outputTokens: 50, contextWindow: 128_000 })).toBeNull();
  });
  it('a length stop with zero output and a prompt filling the window (MiMo)', () => {
    expect(silentOverflowKind({ finishReason: 'length', inputTokens: 127_000, outputTokens: 0, contextWindow: 128_000 })).toBe('filled-window-no-room');
    expect(silentOverflowKind({ finishReason: 'length', inputTokens: 127_000, outputTokens: 10, contextWindow: 128_000 })).toBeNull();
    expect(silentOverflowKind({ finishReason: 'length', inputTokens: 1_000, outputTokens: 0, contextWindow: 128_000 })).toBeNull();
  });
  it('nothing is concluded without a known window', () => {
    expect(silentOverflowKind({ finishReason: 'stop', inputTokens: 900_000, outputTokens: 5, contextWindow: null })).toBeNull();
  });
  it('the harness error for it is recognised as overflow', () => {
    expect(isContextOverflow(new SilentContextOverflow('filled-window-no-room'), 'x')).toBe(true);
  });
});

describe('retry-after: honoured from the status header, the millisecond header, or an HTTP date', () => {
  it('reads retry-after-ms first', () => {
    expect(retryAfterSeconds({ responseHeaders: { 'retry-after-ms': '2500', 'retry-after': '9' } })).toBe(2.5);
    expect(retryAfterSeconds({ responseHeaders: { 'retry-after': '9' } })).toBe(9);
  });
  it('the retry wait uses the provider ask over the ladder, up to the cap; unfixable 4xx are not retried', () => {
    const overloaded = Object.assign(new Error('busy'), { statusCode: 429, responseHeaders: { 'retry-after-ms': '4000' } });
    expect(retryWaitMs(overloaded, 0, [100, 200])).toBe(4_000);
    for (const status of [400, 401, 402, 403, 404, 422]) expect(retryWaitMs(Object.assign(new Error('no'), { statusCode: status }), 0, [100, 200])).toBeNull();
  });
});
