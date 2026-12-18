// Session-level pinning tests for the limits work (plan 2026-12-18 §2, §4, §5, §6): each drives a real HarnessSession
// over a scripted model and asserts what is SENT or SHOWN, not how it is built.
import { describe, it, expect } from 'vitest';
import { APICallError } from '@ai-sdk/provider';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { HarnessSession } from '../src/main/harness/harness-session';
import { makeOpts, makeSession, drainTurn, FAKE_SUMMARY } from './helpers/harness-fakes';
import { textChunks, finishChunk, stream, scriptedModel } from './helpers/scripted-model';
import { resolveProfile } from '../src/main/harness/capability-profile';
import { planContextBudget, summarizePrompt } from '../src/main/harness/compaction';
import type { TranscriptEvent } from '../src/shared/types';

function collect(session: HarnessSession): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
  return events;
}
const turnUsage = (events: TranscriptEvent[]) => (events.find(e => e.type === 'turn-complete') as any)?.data?.usage;

describe('the AI SDK no longer retries on its own (maxRetries 0): our ladder is the only one', () => {
  it('a retryable 503 is asked exactly 1 + (ladder length) times, not three times that', async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => { calls++; throw new APICallError({ message: 'overloaded', url: 'http://x', requestBodyValues: {}, statusCode: 503, isRetryable: true }); },
    });
    const session = new HarnessSession(makeOpts({ retryDelays: [1, 1] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(calls).toBe(3);   // first ask + the two ladder retries; with the SDK's hidden 2 retries this was 9
    expect(events.some(e => e.type === 'session-error')).toBe(true);
  });
});

describe('a provider refusal that names a smaller reply size is retried once at that size', () => {
  const afford = (n: number) => Object.assign(new Error("There isn't enough OpenRouter credit left for this reply."), {
    errorCode: 'openrouter-credit-short',
    providerMessage: `This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford ${n}. To increase, visit https://openrouter.ai/settings/credits`,
  });
  const run = async (failures: any[]) => {
    const seen: any[] = [];
    let call = 0;
    const inner = scriptedModel([stream(...textChunks('a', 'answer'), finishChunk('stop'))]);
    const model = new MockLanguageModelV4({
      doStream: async (o: any) => { seen.push(o.maxOutputTokens); if (call < failures.length) throw failures[call++]; call++; return inner.doStream(o); },
    });
    const profile = { ...resolveProfile({ providerType: 'openrouter', modelId: 'm', contextLength: 400_000, maxOutputTokens: 128_000 }) };
    const session = makeSession({ model, profile, contextLength: 400_000 });
    const events = collect(session);
    await drainTurn(session, 'go');
    return { seen, events };
  };
  it('402 "can only afford N": one retry at N minus the margin, then the answer arrives', async () => {
    const { seen, events } = await run([afford(56_272)]);
    expect(seen).toEqual([128_000, 56_208]);
    expect(events.some(e => e.type === 'session-error')).toBe(false);
  });
  it('a second 402 is the real out-of-credit error, not another retry', async () => {
    const { seen, events } = await run([afford(56_272), afford(20_000)]);
    expect(seen).toHaveLength(2);
    expect((events.find(e => e.type === 'session-error') as any)?.data.errorCode).toBe('openrouter-credit-short');
  });
  it('"max_tokens too large": one retry with the room the provider names', async () => {
    const tooLarge = Object.assign(new Error('bad request'), { statusCode: 400, responseBody: JSON.stringify({ error: { message: 'Range of max_tokens should be [1, 8192]' } }) });
    const { seen } = await run([tooLarge]);
    expect(seen).toEqual([128_000, 8_128]);
  });
  it('the lowered cap lasts for the rest of the turn only', async () => {
    const seen: any[] = [];
    let call = 0;
    const inner = scriptedModel([stream(...textChunks('a', 'one'), finishChunk('stop'))]);
    const model = new MockLanguageModelV4({ doStream: async (o: any) => { seen.push(o.maxOutputTokens); if (call++ === 0) throw afford(30_000); return inner.doStream(o); } });
    const profile = { ...resolveProfile({ providerType: 'openrouter', modelId: 'm', contextLength: 400_000, maxOutputTokens: 128_000 }) };
    const session = makeSession({ model, profile, contextLength: 400_000 });
    await drainTurn(session, 'first');
    await drainTurn(session, 'second');
    expect(seen).toEqual([128_000, 29_936, 128_000]);
  });
});

describe('usage records: reasoning is a subset of output, failed attempts are counted, cost prefers the provider', () => {
  it('reasoning tokens ride the turn usage without changing output', async () => {
    const model = scriptedModel([stream(...textChunks('a', 'hi'), { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' },
      usage: { inputTokens: { total: 100 }, outputTokens: { total: 50, reasoning: 30 } } })]);
    const session = makeSession({ model });
    const events = collect(session);
    await drainTurn(session, 'go');
    expect(turnUsage(events)).toMatchObject({ inputTokens: 100, outputTokens: 50, reasoningTokens: 30 });
  });
  it('the context meter does not add thinking that will not be replayed', async () => {
    const model = scriptedModel([stream(...textChunks('a', 'hi'), { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' },
      usage: { inputTokens: { total: 22_823 }, outputTokens: { total: 32_000, reasoning: 31_990 } } })]);
    const session = makeSession({ model });
    const events = collect(session);
    await drainTurn(session, 'go');
    expect(turnUsage(events).contextUsedTokens).toBe(22_823 + 10);   // never 54,823
  });
  it('a failed attempt that had begun streaming is counted in the turn total (estimated)', async () => {
    const failure = Object.assign(new Error('overloaded'), { statusCode: 503 });
    const model = scriptedModel([
      stream(...textChunks('old', 'x'.repeat(400)), { type: 'error', error: failure }),
      stream(...textChunks('new', 'done'), finishChunk('stop', 100, 5)),
    ]);
    const session = new HarnessSession(makeOpts({ retryDelays: [1] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const u = turnUsage(events);
    expect(u.outputTokens).toBeGreaterThanOrEqual(5 + 100);   // the 400 streamed characters (~100 tokens) are part of the bill
    expect(u.inputTokens).toBeGreaterThan(100);
  });
  it('the status bar figure is the provider-reported cost when every step reported one', async () => {
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: stream(...textChunks('a', 'hi'),
      { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 1000 }, outputTokens: { total: 100 } }, providerMetadata: { openrouter: { costUsd: 0.5 } } }) }) }) });
    const session = new HarnessSession(makeOpts({ pricing: { in: 1, out: 2 } as any, profile: resolveProfile({ providerType: 'openrouter', modelId: 'm', contextLength: 100_000 }) }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    const u = turnUsage(events);
    expect(u.providerCostUsd).toBe(0.5);
    expect(u.costUsd).toBe(0.5);        // ours would be 0.0012
  });
});

describe('summaries: the structured template, asked again once when its headings are missing', () => {
  const seedAndRun = async (answers: string[]) => {
    const prompts: any[] = [];
    let call = 0;
    const model = new MockLanguageModelV4({ doStream: async (o: any) => {
      prompts.push(o.prompt);
      const text = call < answers.length ? answers[call] : 'answer';
      call++;
      return { stream: simulateReadableStream({ chunks: stream(...textChunks(`t${call}`, text), finishChunk('stop')) }) };
    } });
    const profile = resolveProfile({ providerType: 'openai-compatible', modelId: 'm', contextLength: null, onThisComputer: true });
    const events: TranscriptEvent[] = [];
    const session = makeSession({ profile, seedBulkHistoryTokens: 22_000, model, onEvent: e => events.push(e) });
    await drainTurn(session, 'continue');
    return { prompts, events };
  };
  it('the prompt carries the template headings', () => {
    for (const h of ['## Objective', '## Requirements', '## Decisions', '## Work State', '## Next Move', '## Relevant Files', '## Important Context']) expect(summarizePrompt()).toContain(h);
  });
  it('a summary with the headings is used as it is (one summary request)', async () => {
    const { prompts, events } = await seedAndRun([FAKE_SUMMARY, 'answer']);
    expect(events.filter(e => e.type === 'compact-summary')).toHaveLength(1);
    expect(prompts).toHaveLength(2);
  });
  it('prose without the headings is asked for once more, naming the template; the filled-in second answer is used', async () => {
    const prose = 'The user is working through a task and asked the assistant for help. '.repeat(12);
    const { prompts, events } = await seedAndRun([prose, FAKE_SUMMARY, 'answer']);
    expect(prompts).toHaveLength(3);
    expect(JSON.stringify(prompts[1])).toContain('did not fill in the required summary template');
    const summary = events.find(e => e.type === 'compact-summary') as any;
    expect(JSON.stringify(summary)).toContain('## Objective');
  });
  it('a model that cannot follow the template twice still gets its prose used, not lost', async () => {
    const prose = 'The user is working through a task and asked the assistant for help. '.repeat(12);
    const { events } = await seedAndRun([prose, prose, 'answer']);
    expect(events.filter(e => e.type === 'compact-summary')).toHaveLength(1);
  });
});

describe('the summarise line is window - max(15% of window, 16k)', () => {
  it.each([[200_000, 30_000], [1_000_000, 150_000], [64_000, 16_000]])('window %i keeps %i free', (window, buffer) => {
    const plan = planContextBudget({ contextLength: window, fixedCost: 4_000, summaryOverhead: 0, maxTokens: 4_096 });
    expect(plan.trigger).toBe(window - Math.max(buffer, plan.summaryAllowance) - plan.margin);
  });
  it('a small window keeps its quarter-window working room instead of a flat 16k (a 32k model would otherwise summarise at half)', () => {
    const plan = planContextBudget({ contextLength: 32_768, fixedCost: 4_000, summaryOverhead: 0, maxTokens: 4_096 });
    expect(plan.trigger).toBe(32_768 - 8_192 - plan.margin);
  });
});

describe('an overflow the provider never reports as an error (MiMo style) is summarised and retried once', () => {
  it('a "length" stop with zero output and a prompt filling the window triggers one summary, then the answer', async () => {
    const prompts: any[] = [];
    let call = 0;
    const model = new MockLanguageModelV4({ doStream: async (o: any) => {
      prompts.push(o.prompt);
      const n = call++;
      const chunks = n === 0 ? stream(finishChunk('length', 127_000, 0))
        : n === 1 ? stream(...textChunks('s', FAKE_SUMMARY), finishChunk('stop'))
        : stream(...textChunks('a', 'answer'), finishChunk('stop'));
      return { stream: simulateReadableStream({ chunks }) };
    } });
    const events: TranscriptEvent[] = [];
    const session = makeSession({ model, contextLength: 128_000, seedBulkHistoryTokens: 40_000, onEvent: e => events.push(e) });
    await drainTurn(session, 'go');
    expect(events.filter(e => e.type === 'compact-summary')).toHaveLength(1);
    expect(prompts).toHaveLength(3);
    expect(events.some(e => e.type === 'session-error')).toBe(false);
  });
});
