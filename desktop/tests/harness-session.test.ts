// The built-in assistant's turn loop (HarnessSession), followed turn by turn: a person sends a message, the model
// streams text, calls tools, the turn ends, fails, is stopped or is retried. Everything runs through the real
// HarnessSession over a scripted model; the rig and stream builders live in helpers/harness-turn.ts and
// helpers/harness-fakes.ts. Tool/permission/picture turns are in harness-session-tools.test.ts, context-window
// turns in harness-session-compaction.test.ts and stall turns in harness-session-watchdogs.test.ts.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { HarnessSession, describeProviderError } from '../src/main/harness/harness-session';
import { summaryProvenanceNote, markAppGenerated, isAppGenerated } from '../src/main/harness/compaction';
import { rebuildHistory } from '../src/main/harness/history-rebuild';
import { bindOpenAIContinuationModel } from '../src/main/harness/openai-continuation';
import { looseData, type TranscriptEvent } from '../src/shared/types';
import type { TriggerIndex } from '../src/main/harness/injection/path-triggers';
import type { AskDecision } from '../src/main/harness/permission-broker';
import { resolveProfile } from '../src/main/harness/capability-profile';
import { textChunks, toolCallChunk, toolInputChunks, finishChunk, stream, scriptedModel, reasoningChunks } from './helpers/scripted-model';
import { makeOpts, makeSession, fakeTool, scriptModel, drainTurn } from './helpers/harness-fakes';
import { ALLOW, ASK, collect, typesOf, ofType, stopReasonOf, playing, rig, runTurn, answering, expectPaired, hangingStream } from './helpers/harness-turn';

const uuidOfText = (events: TranscriptEvent[], text: string) => events.find((e) => e.type === 'assistant-text' && e.data.text === text)!.uuid;
const contentEvents = (events: TranscriptEvent[]) =>
  events.filter((e) => e.type === 'user-message' || e.type === 'assistant-text' || e.type === 'tool-use' || e.type === 'tool-result');
const progressOf = (events: TranscriptEvent[]) => events.filter((e) => looseData(e).usageProgress).map((e) => looseData(e).usageProgress!);
const usageFinish = (reason: string, usage: any, extra: any = {}) => ({ type: 'finish', finishReason: { unified: reason, raw: reason }, usage, ...extra });

afterEach(() => { vi.useRealTimers(); });

describe('a conversation turn', () => {
  it('streams a reply, completes with usage, and carries the conversation into the next turn', async () => {
    const seen: any[] = []; const keys: Array<string | undefined> = [];
    const decide = vi.fn(async () => ALLOW);
    const askUser = answering({ behavior: 'allow' });
    const model = playing(seen,
      stream(...textChunks('a', 'Hi there'), finishChunk('stop', 12, 4)),
      stream(...reasoningChunks('r1', 'thinking...'), { type: 'text-start', id: 'p1' }, { type: 'text-delta', id: 'p1', delta: 'Hel' },
        { type: 'text-delta', id: 'p1', delta: 'lo!' }, { type: 'text-end', id: 'p1' }, ...textChunks('p2', 'two'), finishChunk('stop', 1, 1)));
    const session = new HarnessSession(makeOpts({ sessionId: 'sess-abc', decide, askUser }), async (_b: any, o?: { cacheKey?: string }) => { keys.push(o?.cacheKey); return model as any; });
    const events = collect(session);

    await session.send('hi');
    // No tools anywhere: the plain-text turn touches no permission machinery and keeps its exact event order.
    expect(typesOf(events)).toEqual(['user-message', 'assistant-text', 'assistant-thinking', 'turn-complete']);
    expect(looseData(events[0]).text).toBe('hi');
    const done = events.find((e) => e.type === 'turn-complete')!;
    expect(done.data.usage).toMatchObject({ inputTokens: 12, outputTokens: 4 });
    expect(done.data.usage).not.toHaveProperty('servedBy');   // a provider that names no company leaves the key absent
    expect(typeof done.data.usage!.tokensPerSecond).toBe('number');
    expect(done.data.model).toBe('m');
    expect(done.data.stopReason).toBe('end_turn');
    expect(decide).not.toHaveBeenCalled();
    expect(askUser).not.toHaveBeenCalled();

    events.length = 0;
    await session.send('second');
    // Streamed as deltas that share their part id; reasoning shows as thinking WITH its text; separate parts keep their ids.
    const texts = ofType(events, 'assistant-text');
    expect(texts.map((e) => ({ id: e.data.partId, t: e.data.text }))).toEqual([{ id: 'p1', t: 'Hel' }, { id: 'p1', t: 'lo!' }, { id: 'p2', t: 'two' }]);
    const think = ofType(events, 'assistant-thinking').find((e) => e.data.text)!;
    expect(think.data).toMatchObject({ text: 'thinking...' });
    expect(think.data.partId).toBeTruthy();
    // The second request carries the first exchange.
    expect(JSON.stringify(seen[1])).toContain('hi');
    expect(JSON.stringify(seen[1])).toContain('Hi there');
    expect(JSON.stringify(seen[1])).toContain('second');
    // The session id is the cache key on the turn path, so a provider that bills cached prefixes can find it.
    expect(keys).toEqual(['sess-abc', 'sess-abc']);
  });

  it('runs a tool turn in order, hands the model the result, and sums every step into one usage', async () => {
    const read = fakeTool('Read');
    const seen: any[] = [];
    const model = playing(seen,
      stream(...textChunks('a', 'reading two'), toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), toolCallChunk('c2', 'Read', { file_path: 'b.ts' }),
        usageFinish('tool-calls', { inputTokens: { total: 5 }, outputTokens: { total: 3 } }, { providerMetadata: { openrouter: { servedBy: 'DeepInfra' } } })),
      stream(...textChunks('b', 'done'), usageFinish('stop', { inputTokens: { total: 7 }, outputTokens: { total: 4 } }, { providerMetadata: { openrouter: { servedBy: 'Fireworks' } } })));
    const { session, events } = await runTurn(model, { tools: [read], decide: async () => ALLOW }, 'inspect');

    // Both calls are announced before either result, so a reopened chat rebuilds the same step grouping.
    expect(typesOf(events)).toEqual(['user-message', 'assistant-text', 'assistant-thinking', 'tool-use', 'tool-use', 'tool-result', 'tool-result',
      'assistant-text', 'assistant-thinking', 'turn-complete']);
    const texts = ofType(events, 'assistant-text');
    expect(texts[0].data.partId).toBeTruthy();
    expect(texts[1].data.partId).not.toBe(texts[0].data.partId);
    const use = events.find((e) => e.type === 'tool-use')!;
    expect(use.data).toMatchObject({ toolName: 'Read', toolInput: { file_path: 'a.ts' } });
    expect(ofType(events, 'tool-result').map((e) => [e.data.toolUseId, e.data.toolResult, e.data.isError])).toEqual([['c1', 'Read ran', false], ['c2', 'Read ran', false]]);
    expect((read as any).calls).toHaveLength(2);
    // The model's second request holds the user message, its own text, the calls and the results.
    const p = JSON.stringify(seen[1]);
    for (const part of ['inspect', 'reading two', 'tool-call', 'Read ran']) expect(p).toContain(part);
    // One assistant message [text, call, call] then one tool message [result, result].
    const history = (session as any).history as any[];
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(history[1].content.map((c: any) => c.type)).toEqual(['text', 'tool-call', 'tool-call']);
    expect(history[2].content.map((c: any) => c.toolCallId)).toEqual(['c1', 'c2']);
    const done = events.find((e) => e.type === 'turn-complete')!.data;
    expect(done.usage).toMatchObject({ inputTokens: 12, outputTokens: 7, servedBy: ['DeepInfra', 'Fireworks'] });
    // What the chat saved and what the model remembers are one list of events, in emit order; the accepted list is a copy.
    const accepted = session.acceptedHistory();
    expect(accepted.eventUuids).toEqual(contentEvents(events).map((e) => e.uuid));
    expect(accepted.messages).toEqual(history);
    expect(accepted.messages).not.toBe(history);
    expect(accepted.binding).toBe('openrouter\u0000m');
    expect(accepted.transformation).toBeUndefined();
    // A resume point can start at a user turn or an assistant message, never at a tool result whose call is retired.
    expect((session as any).modelHistory.firstEventForCut(0)).toBe(contentEvents(events)[0].uuid);
    expect((session as any).modelHistory.firstEventForCut(1)).toBe(contentEvents(events)[1].uuid);
    expect((session as any).modelHistory.firstEventForCut(2)).toBeNull();
    expect((session as any).modelHistory.firstEventForCut(3)).toBe(contentEvents(events)[contentEvents(events).length - 1].uuid);
    expect((session as any).modelHistory.firstEventForCut(4)).toBeNull();
  });

  it('shows a "preparing" card while a tool call is typed out, withdraws one that never completed, and does not flood', async () => {
    // WHY: a "Preparing…" card for a call the model dropped must go before the real card goes up, or it spins for the rest of the turn.
    const read = fakeTool('Read', { schema: z.object({ file_path: z.string() }).strict() });
    const deltas = Array.from({ length: 40 }, (_, i) => `chunk${i}`);
    const model = scriptedModel([
      stream(...toolInputChunks('c2', 'Write', '{"file_pa'), ...toolInputChunks('c1', 'Read', ...deltas),
        toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream({ type: 'tool-input-start', id: 'c3', toolName: 'Read' }, { type: 'tool-input-end', id: 'c3' }, toolCallChunk('c3', 'Read', { file_path: 'y.ts' }), finishChunk('tool-calls')),
      stream(...textChunks('b', 'done'), finishChunk('stop')),
    ]);
    const { events } = await runTurn(model, { tools: [read], decide: async () => ALLOW });
    const prep = events.filter((e) => looseData(e).toolPreparing && !looseData(e).toolPreparing!.cleared);
    expect(prep[0].type).toBe('assistant-thinking');
    expect(looseData(prep[0]).toolPreparing).toMatchObject({ toolCallId: 'c2', toolName: 'Write', chars: 0 });
    for (const e of prep) { expect(looseData(e).text).toBeUndefined(); expect(looseData(e).partId).toBeUndefined(); }   // so the saved chat drops them
    // 40 argument deltas arrive in one tick: far fewer events than deltas, and an end marker alone emits nothing.
    expect(prep.filter((e) => looseData(e).toolPreparing!.toolCallId === 'c1').length).toBeLessThan(10);
    expect(prep.filter((e) => looseData(e).toolPreparing!.toolCallId === 'c3')).toHaveLength(1);
    const cleared = events.filter((e) => looseData(e).toolPreparing?.cleared);
    expect(cleared.map((e) => looseData(e).toolPreparing!.toolCallId)).toEqual(['c2']);
    expect(events.indexOf(cleared[0])).toBeLessThan(events.findIndex((e) => e.type === 'tool-use'));
    expect(ofType(events, 'tool-result')).toHaveLength(2);   // the completed calls still ran
  });

  it('bills the turn by generation time, not by the time spent waiting for tools', async () => {
    // WHY: tokens/second once divided by the whole turn, so a slow tool dragged the rate toward zero.
    const TOOL_MS = 600;
    const slow = fakeTool('Read', { onExecute: async () => { await new Promise((r) => setTimeout(r, TOOL_MS)); return { text: 'done' }; } });
    const model = scriptedModel([
      stream(...textChunks('a', 'x'.repeat(80)), toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), finishChunk('tool-calls', 10, 100)),
      stream(...textChunks('b', 'y'.repeat(80)), finishChunk('stop', 10, 100)),
    ]);
    const { events } = await runTurn(model, { tools: [slow], decide: async () => ALLOW });
    const usage = events.find((e) => e.type === 'turn-complete')!.data.usage as any;
    expect(usage.tokensPerSecond).toBeGreaterThan(200 / (TOOL_MS / 1000));
    // No output at all: zero, not a division by zero.
    const empty = await runTurn(scriptedModel([stream(finishChunk('stop', 10, 0))]));
    expect(ofType(empty.events, 'turn-complete')[0].data.usage!.tokensPerSecond).toBe(0);
  });
});

describe('live usage while a turn runs', () => {
  it('shows cumulative measured usage and cost after each step, never for a specialist, and clears it when the turn ends', async () => {
    const first = stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }),
      { ...finishChunk('tool-calls', 10, 2), providerMetadata: { openrouter: { costUsd: 12 } } });
    const second = stream(...textChunks('b', 'done'), finishChunk('stop', 20, 3));
    const { session, events } = rig(scriptedModel([first, second]), { tools: [fakeTool('Read')], decide: async () => ALLOW,
      pricing: { in: 1_000_000, out: 2_000_000 }, contextLength: 8192, free: false });
    expect(session.currentUsageProgress).toBeNull();
    session.on('transcript-event', (e: TranscriptEvent) => {
      if (looseData(e).usageProgress?.inputTokens === 10) {
        expect(session.currentUsageProgress).toBe(e);
        // WHY: a model swap mid-turn must not re-price tokens the old model already produced.
        session.setBinding({ providerId: 'openrouter', modelId: 'new' }, 16_384, undefined, { in: 9_000_000, out: 9_000_000 }, true);
      }
    });
    await session.send('go');
    const progress = events.filter((e) => e.type === 'assistant-thinking' && e.data.usageProgress);
    expect(progress).toHaveLength(2);
    expect(progress[0].data).not.toHaveProperty('text');
    expect(progress[0].data).not.toHaveProperty('partId');
    expect(looseData(progress[0]).usageProgress).toMatchObject({ inputTokens: 10, outputTokens: 2, costUsd: 12, free: false, contextLength: 8192, contextUsedTokens: 12, providerCostUsd: 12 });
    expect(looseData(progress[1]).usageProgress).toMatchObject({ inputTokens: 30, outputTokens: 5, costUsd: 40, free: false, contextLength: 8192, contextUsedTokens: 23 });
    expect(looseData(progress[1]).usageProgress).not.toHaveProperty('providerCostUsd');
    expect(events.indexOf(progress[0])).toBeLessThan(events.findIndex((e) => e.type === 'tool-use'));
    expect(events.indexOf(progress[1])).toBeLessThan(events.findIndex((e) => e.type === 'turn-complete'));
    const done = events.find((e) => e.type === 'turn-complete')!.data;
    expect(done.usage).toMatchObject({ costUsd: 40, free: false, contextLength: 8192 });
    expect(done.model).toBe('m');                       // the rate card and model that STARTED the turn price it...
    expect(session.binding.modelId).toBe('new');        // ...while the swap still takes for the next one
    expect(session.currentUsageProgress).toBeNull();

    const child = await runTurn(scriptedModel([second]), { isSpecialistChild: true });
    expect(child.events.some((e) => looseData(e).usageProgress)).toBe(false);
  });

  it('keeps unmeasured steps out of the live numbers instead of inventing them', async () => {
    const silent = { inputTokens: {}, outputTokens: {} };
    // A step that reported nothing is estimated for the final bill but never shown as measured, and a later measured
    // step shows no cost because the silent step's bill is unknown.
    const a = await runTurn(scriptedModel([
      stream(...textChunks('a', 'eight888'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), usageFinish('tool-calls', silent)),
      stream(...textChunks('b', 'done'), finishChunk('stop', 20, 3))]),
    { tools: [fakeTool('Read')], decide: async () => ALLOW, pricing: { in: 1_000_000, out: 2_000_000 }, contextLength: 8192 });
    expect(progressOf(a.events)).toHaveLength(1);
    expect(progressOf(a.events)[0]).toMatchObject({ inputTokens: 20, outputTokens: 3, contextUsedTokens: 23, contextLength: 8192, free: false, liveProgress: true });
    expect(progressOf(a.events)[0]).not.toHaveProperty('costUsd');
    expect(ofType(a.events, 'turn-complete')[0].data.usage).toMatchObject({ inputTokens: 20, outputTokens: 5, costUsd: 30 });

    // Measured, then silent: the live cost is withdrawn.
    const b = await runTurn(scriptedModel([
      stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 10, 2)),
      stream(...textChunks('b', 'done'), usageFinish('stop', silent))]),
    { tools: [fakeTool('Read')], decide: async () => ALLOW, pricing: { in: 1_000_000, out: 2_000_000 } });
    expect(progressOf(b.events)).toHaveLength(2);
    expect(progressOf(b.events)[0]).toMatchObject({ inputTokens: 10, outputTokens: 2, costUsd: 14 });
    expect(progressOf(b.events)[1]).toMatchObject({ inputTokens: 10, outputTokens: 2, liveProgress: true });
    expect(progressOf(b.events)[1]).not.toHaveProperty('costUsd');

    // Only cache counts arrive in provider metadata: reported as such, with no invented output or cost.
    const c = await runTurn(scriptedModel([stream(...textChunks('a', 'done'),
      usageFinish('stop', silent, { providerMetadata: { local: { cacheReadTokens: 7 }, openrouter: { cacheWriteTokens: 5 } } }))]),
    { pricing: { in: 1_000_000, out: 2_000_000, cacheRead: 500_000 }, contextLength: 8192 });
    expect(progressOf(c.events)[0]).toMatchObject({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 7, cacheCreationTokens: 5, contextLength: 8192 });
    expect(progressOf(c.events)[0]).not.toHaveProperty('contextUsedTokens');
    expect(progressOf(c.events)[0]).not.toHaveProperty('costUsd');
    expect(ofType(c.events, 'turn-complete')[0].data.usage).toMatchObject({ inputTokens: 0, outputTokens: 1, cacheReadTokens: 7, cacheCreationTokens: 5 });

    // Input measured, output not: no cost and no context estimate until both are known.
    const d = await runTurn(scriptedModel([stream(...textChunks('a', 'eight888'), usageFinish('stop', { inputTokens: { total: 10 }, outputTokens: {} }))]),
      { pricing: { in: 1_000_000, out: 2_000_000 }, contextLength: 8192 });
    expect(progressOf(d.events)[0]).toMatchObject({ inputTokens: 10, outputTokens: 0, liveProgress: true });
    expect(progressOf(d.events)[0]).not.toHaveProperty('costUsd');
    expect(progressOf(d.events)[0]).not.toHaveProperty('contextUsedTokens');
    expect(ofType(d.events, 'turn-complete')[0].data.usage).toMatchObject({ inputTokens: 10, outputTokens: 2, costUsd: 14 });
    // Output measured, input not: no context estimate either.
    const e = await runTurn(scriptedModel([stream(...textChunks('a', 'done'), finishChunk('stop', 0, 3))]), { contextLength: 8192 });
    expect(progressOf(e.events)[0]).toMatchObject({ inputTokens: 0, outputTokens: 3, contextLength: 8192 });
    expect(progressOf(e.events)[0]).not.toHaveProperty('contextUsedTokens');
    // A genuinely missing rate card stays "unpriced"; a provider that reports nothing shows nothing.
    const f = await runTurn(scriptedModel([stream(...textChunks('a', 'done'), finishChunk('stop', 10, 2))]), { pricing: null, free: false });
    expect(progressOf(f.events)[0]).toMatchObject({ costUsd: null, free: false });
    const g = await runTurn(scriptedModel([stream(...textChunks('a', 'done'), { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' } })]));
    expect(progressOf(g.events)).toHaveLength(0);
    expect(g.session.currentUsageProgress).toBeNull();
  });

  it('clears the live figure when the turn is stopped, fails, or the session is destroyed', async () => {
    const stopped = rig(scriptedModel([stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 10, 2))]),
      { tools: [fakeTool('Read')], decide: async () => ALLOW });
    stopped.session.on('transcript-event', (e: TranscriptEvent) => { if (e.type === 'tool-result') stopped.session.interrupt(); });
    await stopped.session.send('go');
    expect(progressOf(stopped.events)).toHaveLength(1);
    expect(stopped.events.some((e) => e.type === 'user-interrupt')).toBe(true);
    expect(stopped.session.currentUsageProgress).toBeNull();

    const failed = await runTurn(scriptedModel([
      stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 10, 2)),
      stream({ type: 'error', error: new Error('provider unavailable') })]), { tools: [fakeTool('Read')], decide: async () => ALLOW });
    expect(progressOf(failed.events)).toHaveLength(1);
    expect(ofType(failed.events, 'session-error')).toHaveLength(1);
    expect(failed.session.currentUsageProgress).toBeNull();

    const next = rig(scriptedModel([stream(...textChunks('b', 'done'), finishChunk('stop', 1, 1))]));
    next.session.on('transcript-event', (e: TranscriptEvent) => {
      if (e.type === 'assistant-thinking' && e.data.usageProgress) {
        expect(next.session.currentUsageProgress).toBe(e);
        next.session.destroy();
        expect(next.session.currentUsageProgress).toBeNull();
      }
    });
    await next.session.send('go');
    expect(next.session.currentUsageProgress).toBeNull();
  });

  it('reports what an abandoned turn already spent, exactly once, and never a made-up zero', async () => {
    // WHY: a turn that never reaches turn-complete still cost real money; Stop is ordinary working style.
    const read = fakeTool('Read'); const write = fakeTool('Write');
    const canceled = await runTurn(scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 5, 3)),
      stream(toolCallChunk('c2', 'Write', { file_path: 'y.ts' }), finishChunk('tool-calls', 9, 2))]),
    { tools: [read, write], decide: async (t: any) => (t === 'Write' ? ASK : ALLOW), askUser: async () => ({ behavior: 'canceled' }) });
    expect(canceled.events.some((e) => e.type === 'turn-complete')).toBe(false);
    expect(ofType(canceled.events, 'user-interrupt')[0].data.usage).toMatchObject({ inputTokens: 14, outputTokens: 5 });

    const failed = await runTurn(scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 11, 4)),
      stream({ type: 'error', error: new Error('provider exploded') })]), { tools: [read], decide: async () => ALLOW, retryDelays: [] });
    expect(ofType(failed.events, 'session-error')[0].data.usage).toMatchObject({ inputTokens: 11, outputTokens: 4 });

    const unmeasured = await runTurn(scriptedModel([stream(toolCallChunk('c1', 'Write', { file_path: 'y.ts' }), finishChunk('tool-calls', 0, 0))]),
      { tools: [write], decide: async () => ASK, askUser: async () => ({ behavior: 'canceled' }) });
    expect(ofType(unmeasured.events, 'user-interrupt')[0].data.usage).toBeUndefined();

    // A completed turn whose listener throws on turn-complete must not bill the same tokens again under a session-error.
    const session = new HarnessSession(makeOpts({}), async () => scriptedModel([stream(...textChunks('a', 'hi'), finishChunk('stop', 100, 20))]) as any);
    const events: TranscriptEvent[] = []; let thrown = false;
    session.on('transcript-event', (e: TranscriptEvent) => { events.push(e); if (e.type === 'turn-complete' && !thrown) { thrown = true; throw new Error('persistence wire exploded'); } });
    await session.send('go');
    const billed = events.filter((e) => looseData(e).usage && ['turn-complete', 'session-error', 'user-interrupt'].includes(e.type));
    expect(billed.map((e) => e.type)).toEqual(['turn-complete']);
  });
});

describe('stopping and failing a turn', () => {
  it('Stop mid-reply ends the turn as an interrupt, refuses a second send meanwhile, and keeps only the visible text', async () => {
    let opened = false;
    const model = new MockLanguageModelV4({ doStream: async () => { opened = true; return { stream: hangingStream(...reasoningChunks('r', 'thinking out loud'), ...textChunks('a', 'visible partial')) as any }; } });
    const { session, events } = rig(model);
    let exploded = false;
    session.on('transcript-event', (e: TranscriptEvent) => {
      // WHY: the persistence wire throwing on the interrupt emit must not make the catch push the partial a second time.
      if (e.type === 'user-interrupt' && !exploded) { exploded = true; throw new Error('persistence wire exploded'); }
    });
    const sent = session.send('go');
    await vi.waitFor(() => expect(opened && events.some((e) => e.type === 'assistant-text')).toBe(true), { timeout: 5000 });
    await expect(session.send('second')).rejects.toThrow(/serialize/i);
    session.interrupt();
    await sent;
    expect(ofType(events, 'user-interrupt').length).toBeGreaterThan(0);
    expect(events.some((e) => e.type === 'session-error')).toBe(false);
    const accepted = session.acceptedHistory();
    const reasoning = events.find((e) => e.type === 'assistant-thinking' && e.data.text === 'thinking out loud')!;
    expect(accepted.eventUuids).toContain(uuidOfText(events, 'visible partial'));
    expect(accepted.eventUuids).not.toContain(reasoning.uuid);
    expect(accepted.messages.at(-1)).toEqual({ role: 'assistant', content: 'visible partial' });
    expect(JSON.stringify((session as any).history).match(/visible partial/g)).toHaveLength(1);
    expect((session as any).modelHistory.firstEventForCut(1)).toBe(uuidOfText(events, 'visible partial'));
  });

  it('Stop while a tool is running still resolves the turn, leaves every call answered, and the next send works', async () => {
    let started = false;
    const slow = fakeTool('Write', { onExecute: (_a, ctx) => new Promise((resolve) => {
      started = true;
      ctx.signal.addEventListener('abort', () => resolve({ text: 'Canceled: the user interrupted this operation.', isError: true }), { once: true });
    }) });
    const { session, events } = rig(scriptModel([{ toolCalls: [{ name: 'Write', input: { file_path: 'x.ts' } }], usage: { inputTokens: 10 } }, { text: 'unreached' }, { text: 'second turn' }]),
      { tools: [slow], decide: async () => ALLOW });
    const p = session.send('go');
    await vi.waitFor(() => expect(started).toBe(true));
    session.interrupt();
    await p;
    expect(events.some((e) => e.type === 'user-interrupt')).toBe(true);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(false);
    expect(session.currentUsageProgress).toBeNull();
    const { calls, results } = expectPaired(session);
    expect(calls.length).toBeGreaterThan(0);
    expect(results).toEqual(calls);
    const toolMsgs = ((session as any).history as any[]).filter((m) => m.role === 'tool');
    expect(toolMsgs.at(-1).content.every((c: any) => c.type === 'tool-result')).toBe(true);
    // A turn can follow the interrupted one on the same history.
    await session.send('again');
    expect(ofType(events, 'turn-complete')).toHaveLength(1);
  });

  it('a failure becomes a session error with the provider\'s real words, never a hang, a raw dump or "[object Object]"', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // The model factory itself throws (no API key): the turn ends with the error, not a hang.
      const noKey = rig(null, {});
      (noKey.session as any).modelFactory = async () => { throw new Error('OpenRouter needs an API key.'); };
      await noKey.session.send('hi');
      expect(ofType(noKey.events, 'session-error')[0].data.text).toContain('API key');
      expect(noKey.events.find((e) => e.type === 'turn-complete')).toBeUndefined();

      // An error PART after partial text: error, not interrupt; partial text kept once; whitespace-only partial adds no message.
      const mid = await runTurn(scriptedModel([stream(...[{ type: 'text-start', id: 'p1' }, { type: 'text-delta', id: 'p1', delta: 'partial ' }], { type: 'error', error: new Error('upstream 502 from the provider') })]));
      expect(ofType(mid.events, 'session-error')[0].data.text).toMatch(/502/);
      expect(mid.events.some((e) => e.type === 'user-interrupt')).toBe(false);
      expect(mid.events.find((e) => e.type === 'turn-complete')).toBeUndefined();
      expect(mid.session.acceptedHistory().messages.at(-1)).toEqual({ role: 'assistant', content: 'partial ' });
      expect(mid.session.acceptedHistory().eventUuids).toEqual(contentEvents(mid.events).map((e) => e.uuid));
      const blank = await runTurn(scriptedModel([stream({ type: 'text-start', id: 'p1' }, { type: 'text-delta', id: 'p1', delta: '\n  \n' }, { type: 'error', error: new Error('upstream 502') })]));
      expect(ofType(blank.events, 'session-error')).toHaveLength(1);
      expect(((blank.session as any).history as any[]).some((m) => m.role === 'assistant')).toBe(false);

      // The error part carries a plain object (not an Error) holding a cookie header: its detail surfaces, the log line is bounded text.
      spy.mockClear();
      const plain = await runTurn(scriptedModel([stream(...textChunks('p1', 'partial '), { type: 'error', error: {
        name: 'AI_APICallError', statusCode: 402,
        message: 'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 29029.',
        responseHeaders: { 'set-cookie': 'sess=abc123; Path=/; HttpOnly; Secure' },
      } })]));
      const text = ofType(plain.events, 'session-error')[0].data.text;
      expect(text).not.toBe('[object Object]');
      expect(text).toMatch(/more credits/);
      expect(text).toMatch(/402/);
      expect(spy).toHaveBeenCalled();
      for (const call of spy.mock.calls) {
        expect(call).toHaveLength(1);
        expect(typeof call[0]).toBe('string');
        expect(call[0]).not.toContain('set-cookie');
        expect(call[0].length).toBeLessThan(500);
      }

      // A wrapped retry error shows the upstream reason, not the wrapper.
      const apiErr: any = Object.assign(new Error('Provider returned error'), { name: 'AI_APICallError', statusCode: 429, responseBody: JSON.stringify({
        error: { message: 'Provider returned error', code: 429, metadata: { raw: 'moonshotai/kimi-k3 is temporarily rate-limited upstream. Please retry shortly, or add your own key.' } } }) });
      const retryErr: any = Object.assign(new Error('Failed after 3 attempts. Last error: Provider returned error'), { name: 'AI_RetryError', lastError: apiErr });
      const wrapped = rig(null);
      (wrapped.session as any).modelFactory = async () => { throw retryErr; };
      await wrapped.session.send('hi');
      const wrappedText = ofType(wrapped.events, 'session-error')[0].data.text;
      expect(wrappedText).toMatch(/rate-limited upstream/);
      expect(wrappedText).toMatch(/add your own key/);
      expect(wrappedText).toMatch(/429/);
      expect(wrappedText).not.toMatch(/Failed after 3 attempts/);
    } finally { spy.mockRestore(); }

    const wrapped = (status: number, body: unknown) => Object.assign(new Error('x'), { statusCode: status, responseBody: typeof body === 'string' ? body : JSON.stringify(body) });
    expect(describeProviderError(Object.assign(new Error('Failed after 3 attempts.'), { lastError: wrapped(402, { error: { metadata: { raw: 'Insufficient credits.' } } }) })))
      .toBe('Insufficient credits. (provider error 402)');
    expect(describeProviderError(wrapped(400, { error: { message: 'model not found' } }))).toBe('model not found (provider error 400)');
    expect(describeProviderError(Object.assign(new Error('x'), { statusCode: 401, data: { error: { message: 'invalid api key' } } }))).toBe('invalid api key (provider error 401)');
    expect(describeProviderError(new Error('fetch failed'))).toBe('fetch failed');
    expect(describeProviderError(undefined)).toBe('The model request failed.');
  });

  it('retries a transient failure with the abandoned attempt withdrawn from the screen, the saved chat and the model\'s memory', async () => {
    // WHY: text streamed by an attempt that then failed must not stay on screen or be re-read by the model.
    for (const failure of [Object.assign(new Error('transient'), { statusCode: 503 }), Object.assign(new Error('transient'), { statusCode: 429 }), Object.assign(new Error('transient'), { code: 'ECONNRESET' })]) {
      const seen: any[] = [];
      const read = fakeTool('Read');
      const model = playing(seen,
        stream(toolCallChunk('read-once', 'Read', { file_path: 'a' }), finishChunk('tool-calls')),
        stream(...textChunks('old', 'ABANDONED_ATTEMPT'), ...reasoningChunks('old-reasoning', 'abandoned thought'), ...toolInputChunks('pending', 'Read', '{"file_path":"p"}'), { type: 'error', error: failure }),
        stream(...textChunks('new', 'SUCCESSFUL_ATTEMPT'), finishChunk('stop')));
      const { session, events } = await runTurn(model, { retryDelays: [1], tools: [read], decide: async () => ALLOW });
      const dropAt = events.findIndex((e) => looseData(e).dropPart);
      expect(dropAt).toBeGreaterThanOrEqual(0);
      expect(dropAt).toBeLessThan(events.findIndex((e) => e.type === 'assistant-text' && e.data.text === 'SUCCESSFUL_ATTEMPT'));
      expect(looseData(events[dropAt]).dropPart!.partIds).toEqual(['old', 'old-reasoning']);
      expect(events.some((e) => looseData(e).toolPreparing?.toolCallId === 'pending' && looseData(e).toolPreparing?.cleared)).toBe(true);
      const accepted = session.acceptedHistory();
      expect(accepted.eventUuids).not.toContain(uuidOfText(events, 'ABANDONED_ATTEMPT'));
      expect(accepted.eventUuids).toContain(uuidOfText(events, 'SUCCESSFUL_ATTEMPT'));
      expect(JSON.stringify(accepted.messages)).not.toContain('ABANDONED_ATTEMPT');
      expect(accepted.messages).toEqual((session as any).history);
      expect((read as any).calls).toHaveLength(1);   // the finished tool step is not redone
      expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
      expect(seen).toHaveLength(3);
    }
    // A clean second attempt shows no duplicate of the first and raises no error.
    const clean = await runTurn(scriptedModel([stream({ type: 'error', error: Object.assign(new Error('temporary upstream'), { statusCode: 503 }) }),
      stream(...textChunks('a', 'Hello!'), finishChunk('stop'))]), { tools: [] });
    expect(ofType(clean.events, 'assistant-text').map((e) => e.data.text).join('')).toBe('Hello!');
    expect(clean.events.some((e) => e.type === 'session-error')).toBe(false);

    // Every retry fails before writing: the half-written answer stays, on screen and in history.
    const failure = Object.assign(new Error('temporary'), { statusCode: 503 });
    const dead = await runTurn(scriptedModel([stream(...textChunks('old', 'HALF_ANSWER'), { type: 'error', error: failure }), stream({ type: 'error', error: failure }), stream({ type: 'error', error: new Error('replacement failed') })]), { retryDelays: [1, 1] });
    expect(dead.events.filter((e) => looseData(e).dropPart)).toHaveLength(0);
    expect(dead.events.some((e) => e.type === 'session-error')).toBe(true);
    expect(JSON.stringify((dead.session as any).history)).toContain('HALF_ANSWER');
    expect(JSON.stringify(dead.session.acceptedHistory())).toContain('HALF_ANSWER');
    const spent = await runTurn(scriptedModel([stream(...textChunks('old', 'abandoned'), { type: 'error', error: failure }), stream(...textChunks('new', 'final partial'), { type: 'error', error: failure })]), { retryDelays: [1] });
    expect(spent.events.filter((e) => looseData(e).dropPart)).toHaveLength(1);
    expect(JSON.stringify((spent.session as any).history)).toContain('final partial');
    expect(JSON.stringify((spent.session as any).history)).not.toContain('abandoned');
    expect(spent.events.some((e) => e.type === 'session-error')).toBe(true);
  });

  const halfThenFail = () => stream(...textChunks('t', 'HALF_ANSWER'),
    { type: 'error', error: Object.assign(new Error('temporary'), { statusCode: 503 }) });
  const expectHalfKept = (session: HarnessSession, events: TranscriptEvent[]) => {
    expect(events.filter((e) => looseData(e).dropPart?.partIds.includes('t'))).toHaveLength(0);
    expect(JSON.stringify((session as any).history).split('HALF_ANSWER')).toHaveLength(2);
    expect(JSON.stringify(session.acceptedHistory())).toContain('HALF_ANSWER');
  };

  it('keeps the half-written answer when the retry only thinks and then fails', async () => {
    const { session, events } = await runTurn(scriptedModel([halfThenFail(),
      stream(...reasoningChunks('r', 'hmm'), { type: 'error', error: new Error('replacement failed') })]), { retryDelays: [1] });
    expect(events.some((e) => e.type === 'session-error')).toBe(true);
    expectHalfKept(session, events);
  });

  it.each([
    ['only thinks', [...reasoningChunks('r', 'hmm')]],
    ['writes nothing', []],
    ['writes only blank space', [...textChunks('t', '  \n')]],
  ])('keeps the half-written answer when the retry %s and ends, twice', async (_name, chunks) => {
    const empty = () => stream(...chunks, finishChunk('stop'));
    const { session, events } = await runTurn(scriptedModel([halfThenFail(), empty(), empty()]), { retryDelays: [1] });
    expect(ofType(events, 'turn-complete')[0].data.stopReason).toBe('empty_response');
    expectHalfKept(session, events);
  });

  it('keeps the half-written answer ahead of a background report that arrives after an empty retry', async () => {
    const model = scriptedModel([halfThenFail(), stream(finishChunk('stop')), stream(...textChunks('t', 'AFTER_REPORT'), finishChunk('stop'))]);
    const session = new HarnessSession(makeOpts({ retryDelays: [1] }), async () => model as any);
    let spliced = false;
    session.setDeliveryBoundary(async () => { if (!spliced) { spliced = true; await session.spliceNotice('REPORT_TOKEN'); } });
    const events = collect(session);
    await session.send('go');
    expectHalfKept(session, events);
    const history = JSON.stringify((session as any).history);
    expect(history.indexOf('HALF_ANSWER')).toBeLessThan(history.indexOf('REPORT_TOKEN'));
    expect(history).toContain('AFTER_REPORT');
  });

  it('replaces the half-written answer once a retry thinks and then writes, thinking first', async () => {
    const { session, events } = await runTurn(scriptedModel([halfThenFail(),
      stream(...reasoningChunks('r', 'NEW_THOUGHT'), ...textChunks('t', 'WHOLE_ANSWER'), finishChunk('stop'))]), { retryDelays: [1] });
    const at = (f: (e: TranscriptEvent) => boolean) => events.findIndex(f);
    const drop = at((e) => !!looseData(e).dropPart);
    const thought = at((e) => looseData(e).text === 'NEW_THOUGHT');
    const answer = at((e) => e.type === 'assistant-text' && e.data.text === 'WHOLE_ANSWER');
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(thought).toBeGreaterThan(drop);
    expect(answer).toBeGreaterThan(thought);
    expect(JSON.stringify((session as any).history)).not.toContain('HALF_ANSWER');
  });

  it('replaces the half-written answer when the retry goes straight to a tool call', async () => {
    const { session, events } = await runTurn(scriptedModel([halfThenFail(),
      stream(toolCallChunk('c1', 'Read', { file_path: 'a' }), finishChunk('tool-calls')),
      stream(...textChunks('done', 'DONE'), finishChunk('stop'))]), { retryDelays: [1], tools: [fakeTool('Read')], decide: async () => ALLOW });
    expect(events.filter((e) => looseData(e).dropPart)).toHaveLength(1);
    expect(JSON.stringify((session as any).history)).not.toContain('HALF_ANSWER');
  });

  it('sorts a provider failure before deciding to retry: only what can pass is retried', async () => {
    const err = (statusCode: number, type: string, message: string, more: Record<string, unknown> = {}) =>
      Object.assign(new Error(message), { statusCode, responseBody: JSON.stringify({ type: 'error', error: { type, message, ...more } }) });
    const failing = (prompts: any[], errs: any[]) => {
      let i = 0;
      return new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); const e = errs[i++];
        return { stream: simulateReadableStream({ chunks: e ? stream({ type: 'error', error: e }) : stream(...textChunks('a', 'ok'), finishChunk('stop')) }) }; } });
    };
    const networkDown = () => Object.assign(new Error('Cannot connect to API: getaddrinfo ENOTFOUND api.example.com'), { code: 'ENOTFOUND' });
    const run = async (errs: any[], over: any = {}) => { const prompts: any[] = []; const r = await runTurn(failing(prompts, errs), { tools: [], decide: async () => ALLOW, retryDelays: [1, 1, 1], ...over }, 'hi'); return { ...r, prompts }; };

    // A spend cap is a 429 but never passes by waiting; the error says what kind it was.
    const cap = await run([err(429, 'rate_limit_error', 'You have reached your monthly spend cap', { details: { error_code: 'enforced_spend_limit_reached' } })]);
    expect(cap.prompts).toHaveLength(1);
    expect(ofType(cap.events, 'session-error')[0].data).toMatchObject({ errorKind: 'account', errorCode: 'spend-limit' });
    // Offline: ends at once as no-internet. A server on this machine or the LAN is never called "no internet"; online keeps the ladder.
    const offline = await run([networkDown(), networkDown(), networkDown()], { checkInternet: async () => false });
    expect(offline.prompts).toHaveLength(1);
    expect(ofType(offline.events, 'session-error')[0].data).toMatchObject({ errorCode: 'no-internet', errorKind: 'temporary' });
    for (const url of ['http://127.0.0.1:11434/v1/chat/completions', 'http://192.168.1.20:1234/v1/chat/completions']) {
      const check = vi.fn(async () => false);
      const lan = await run([Object.assign(networkDown(), { url }), null], { checkInternet: check });
      expect(check).not.toHaveBeenCalled();
      expect(lan.prompts).toHaveLength(2);
      expect(lan.events.some((e) => e.type === 'session-error')).toBe(false);
    }
    const online = await run([networkDown()], { checkInternet: async () => true });
    expect(online.prompts).toHaveLength(2);
    expect(online.events.some((e) => e.type === 'turn-complete')).toBe(true);
    // An unrecognised error is reported as unknown in the provider's own words, not retried.
    const unknown = await run([err(400, 'invalid_request_error', 'messages: text content blocks must be non-empty')]);
    expect(unknown.prompts).toHaveLength(1);
    const data = ofType(unknown.events, 'session-error')[0].data as any;
    expect(data.errorKind).toBe('unknown');
    expect(data.errorCode).toBeUndefined();
    expect(data.text).toContain('text content blocks must be non-empty');

    // A local engine's verdict on a failed LOAD: permanent is asked ONCE; a passing condition is retried twice then reported.
    const loadFailure = (kind: string, code: string) => Object.assign(new Error('load failed'), { statusCode: 500, responseBody: JSON.stringify({
      error: { code: 500, message: "engine's words", type: 'model_load_failed', metadata: { loadFailure: { kind, code } } } }) });
    const never = await run([loadFailure('permanent', 'newer-engine'), null], { retryDelays: [1, 1, 1, 1, 1, 1] });
    expect(never.prompts).toHaveLength(1);
    expect(ofType(never.events, 'session-error')[0].data).toMatchObject({ errorKind: 'model-load', errorCode: 'newer-engine', text: "engine's words" });
    expect(never.events.some((e) => e.type === 'assistant-thinking' && looseData(e).stallWarning)).toBe(false);
    const busy = await run(Array.from({ length: 5 }, () => loadFailure('temporary', 'engine-busy')), { retryDelays: [1, 1, 1, 1, 1, 1] });
    expect(busy.prompts).toHaveLength(3);
    expect(ofType(busy.events, 'session-error')).toHaveLength(1);

    // An overload is retried behind a visible countdown, and the turn completes.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const prompts: any[] = [];
    const { session, events } = rig(failing(prompts, [err(529, 'overloaded_error', 'Overloaded')]), { tools: [], decide: async () => ALLOW, retryDelays: [1000] });
    const turn = session.send('hi');
    await vi.waitFor(() => expect(events.some((e) => e.type === 'assistant-thinking' && (e.data as any).stallWarning?.willRetry === true)).toBe(true));
    await vi.advanceTimersByTimeAsync(1000);
    await turn;
    expect(prompts).toHaveLength(2);
    expect(events.some((e) => e.type === 'session-error')).toBe(false);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
  });

  it('"Try again" re-runs on the same history without a new message, and adds a quiet "continue" after a kept partial', async () => {
    const prompts: any[] = [];
    let i = 0;
    const model = new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o);
      return { stream: simulateReadableStream({ chunks: i++ === 0
        ? stream({ type: 'error', error: Object.assign(new Error('bad'), { statusCode: 400, responseBody: JSON.stringify({ error: { message: 'unrecognised' } }) }) })
        : stream(...textChunks('a', 'Here it is.'), finishChunk('stop')) }) }; } });
    const { session, events } = rig(model, { tools: [], decide: async () => ALLOW, retryDelays: [] });
    await session.send('write the plan');
    expect(events.some((e) => e.type === 'session-error')).toBe(true);
    const from = events.length;
    await session.continueTurn();
    // Said before the model answers, so the screen shows a running turn at once.
    expect(events[from]).toMatchObject({ type: 'assistant-thinking', data: { turnStarted: true } });
    expect(ofType(events, 'user-message')).toHaveLength(1);
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1].prompt.at(-1))).toContain('write the plan');
    expect(stopReasonOf(events)).toBe('end_turn');

    const tail: any[] = [];
    const partial = rig(playing(tail, stream(...textChunks('a', 'more'), finishChunk('stop'))), { tools: [], decide: async () => ALLOW });
    partial.session.seedHistory([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'half a pla' }] as any);
    await partial.session.continueTurn();
    expect(tail[0].prompt.at(-1).role).toBe('user');
    expect(JSON.stringify(tail[0].prompt.at(-1))).toContain('Continue from where you left off');
    expect(partial.events.some((e) => e.type === 'user-message')).toBe(false);
  });
});

describe('a turn that gets new input while it runs', () => {
  type Queued = { id: string; text: string; attachments: string[]; restore?: () => void };

  it('takes a message the person sent mid-turn after the whole tool batch, however it arrived', async () => {
    for (const arrival of ['before calls', 'during first call', 'after final text'] as const) {
      const queue: Queued[] = [];
      const read = fakeTool('Read', { onExecute: () => {
        if (arrival === 'during first call' && !(read as any).calls.slice(1).length) queue.push({ id: 'follow', text: 'correct this', attachments: [] });
        return { text: 'done' };
      } });
      const prompts: any[] = [];
      const model = playing(prompts, ...(arrival === 'after final text'
        ? [stream(...textChunks('a', 'first answer'), finishChunk('stop')), stream(...textChunks('b', 'updated'), finishChunk('stop'))]
        : [stream(toolCallChunk('c1', 'Read', { file_path: 'a' }), toolCallChunk('c2', 'Read', { file_path: 'b' }), finishChunk('tool-calls')), stream(...textChunks('b', 'updated'), finishChunk('stop'))]));
      const { session, events } = rig(model, { tools: [read], decide: async () => ALLOW, takeReadyBusyMessage: () => queue.shift() });
      if (arrival !== 'during first call') session.on('transcript-event', (e: TranscriptEvent) => {
        if (arrival === 'before calls' && e.type === 'tool-use' && e.data.toolUseId === 'c2') queue.push({ id: 'follow', text: 'correct this', attachments: [] });
        if (arrival === 'after final text' && e.type === 'assistant-text' && !events.some((x) => x.type === 'user-message' && x.data.text === 'correct this') && queue.length === 0) queue.push({ id: 'follow', text: 'correct this', attachments: [] });
      });
      await session.send('original');
      expect(prompts, arrival).toHaveLength(2);
      expect(ofType(events, 'user-message').map((e) => e.data.text)).toEqual(['original', 'correct this']);
      expect((read as any).calls).toHaveLength(arrival === 'after final text' ? 0 : 2);   // the batch already chosen runs in full
      if (arrival !== 'after final text') {
        const results = ofType(events, 'tool-result');
        expect(results).toHaveLength(2);
        expect(results.every((e) => !/not run/i.test(e.data.toolResult ?? ''))).toBe(true);
        expect(events.indexOf(results[1])).toBeLessThan(events.findIndex((e) => e.type === 'user-message' && e.data.text === 'correct this'));
      }
      expect(JSON.stringify(prompts[1])).toContain('correct this');
      expect(session.acceptedHistory().eventUuids).toContain(events.find((e) => e.type === 'user-message' && e.data.text === 'correct this')!.uuid);
    }
  });

  it('consumes several ready messages in order inside one turn, restores one whose event could not be saved, and leaves an open approval alone', async () => {
    const queue: Queued[] = ['same', 'same', 'last'].map((text, n) => ({ id: String(n), text, attachments: [] }));
    const prompts: any[] = [];
    const fifo = rig(playing(prompts, ...Array.from({ length: 4 }, (_, n) => stream(...textChunks(`reply-${n}`, `answer-${n}`), finishChunk('stop')))), { takeReadyBusyMessage: () => queue.shift() });
    await fifo.session.send('first');
    expect(ofType(fifo.events, 'user-message').map((e) => e.data.text)).toEqual(['first', 'same', 'same', 'last']);
    expect(ofType(fifo.events, 'turn-complete')).toHaveLength(1);
    expect(prompts).toHaveLength(4);
    expect(queue).toHaveLength(0);

    const held: Queued[] = [{ id: 'follow', text: 'survive', attachments: [] }]; const restored: string[] = [];
    const flaky = rig(scriptedModel([stream(...textChunks('a', 'first'), finishChunk('stop'))]), { tools: [], takeReadyBusyMessage: () => {
      const item = held.shift();
      return item && { ...item, restore: () => { restored.push(item.id); held.unshift(item); } };
    } });
    flaky.session.on('transcript-event', (e: TranscriptEvent) => { if (e.type === 'user-message' && e.data.text === 'survive') throw new Error('append refused'); });
    await flaky.session.send('first');
    expect(restored).toEqual(['follow']);
    expect(held.map((item) => item.text)).toEqual(['survive']);

    // While an approval card is open, a new message waits for the answer, then joins the same turn.
    for (const behavior of ['allow', 'deny'] as const) {
      let answer!: (d: AskDecision) => void; let asked!: () => void;
      const open = new Promise<void>((r) => { asked = r; });
      const decision = new Promise<AskDecision>((r) => { answer = r; });
      const waiting: Queued[] = []; const read = fakeTool('Read'); const seen: any[] = [];
      const { session, events } = rig(playing(seen,
        stream(toolCallChunk('c1', 'Read', { file_path: 'a' }), toolCallChunk('c2', 'Read', { file_path: 'b' }), finishChunk('tool-calls')),
        stream(...textChunks('b', 'updated'), finishChunk('stop'))),
      { tools: [read], decide: async () => ASK, askUser: () => { asked(); return decision; }, takeReadyBusyMessage: () => waiting.shift() });
      const turn = session.send('first');
      await open;
      waiting.push({ id: 'follow', text: 'new instructions', attachments: [] });
      expect(ofType(events, 'user-message')).toHaveLength(1);
      expect((read as any).calls).toHaveLength(0);
      answer({ behavior } as AskDecision);
      await turn;
      expect((read as any).calls).toHaveLength(behavior === 'allow' ? 2 : 0);
      expect(ofType(events, 'tool-result')).toHaveLength(2);
      expect(ofType(events, 'user-message').map((e) => e.data.text)).toEqual(['first', 'new instructions']);
      expect(JSON.stringify(seen[1])).toContain('new instructions');
    }
  });

  it('lands a steer before the NEXT model step, never mid-step, and hands back one posted too late', async () => {
    const seen: any[] = []; let session!: HarnessSession; let call = 0;
    const read = fakeTool('Read', { onExecute: async () => { expect(session.postSteer('focus on X')).toBe(true); return { text: 'Read ran' }; } });
    const model = new MockLanguageModelV4({ doStream: async (req: any) => {
      seen.push(req.prompt);
      call++;
      // A steer posted from inside the LAST step can never land: no later iteration reads it.
      if (call === 3) expect(session.postSteer('the steer')).toBe(true);
      const chunks = call === 1 ? stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls'))
        : stream(...textChunks(`t${call}`, 'done'), finishChunk(call === 2 ? 'tool-calls' : 'stop'));
      return { stream: simulateReadableStream({ chunks: call === 2 ? stream(toolCallChunk('c2', 'Read', { file_path: 'y.ts' }), finishChunk('tool-calls')) : chunks }) };
    } });
    session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(JSON.stringify(seen[0])).not.toContain('<steer>');
    const p2 = JSON.stringify(seen[1]);
    expect(p2).toContain('<steer>');
    expect(p2).toContain('focus on X');
    expect(p2.indexOf('Read ran')).toBeLessThan(p2.indexOf('<steer>'));
    // History only: no new event type and nothing on the existing events mentions it.
    expect(JSON.stringify(events)).not.toContain('<steer>');
    expect(session.drainUnappliedSteers()).toEqual(['the steer']);
    expect(seen.some((p, n) => n === 2 && JSON.stringify(p).includes('the steer'))).toBe(false);
    expect(JSON.stringify((session as any).history)).not.toContain('the steer');
    expect(session.drainUnappliedSteers()).toEqual([]);

    // With no turn running a steer is refused and nothing is injected.
    const idle = new HarnessSession(makeOpts({}), async () => { throw new Error('model factory should not be called'); });
    expect(idle.postSteer('late note')).toBe(false);
    expect((idle as any).history).toHaveLength(0);
    expect(idle.drainUnappliedSteers()).toEqual([]);
  });

  it('records a steer, an injected rule, a spliced report, a skill and a clear in the accepted history the right way', async () => {
    const READ = fakeTool('Read', { permissionSubject: (a: any) => a.file_path });
    const build = (over: Parameters<typeof makeOpts>[0] = {}) => new HarnessSession(makeOpts({ tools: [READ], decide: async () => ALLOW, ...over }),
      async () => scriptModel([{ toolCalls: [{ name: 'Read', input: { file_path: 'a.txt' } }] }, { text: 'done' }]) as any);
    const baseline = build(); await baseline.send('go');
    const plain = baseline.acceptedHistory();
    const steered = build();
    steered.on('transcript-event', (e: TranscriptEvent) => { if (e.type === 'tool-use') steered.postSteer('actually, stop'); });
    await steered.send('go');
    expect(steered.acceptedHistory().eventUuids).toHaveLength(plain.eventUuids.length);
    expect(steered.acceptedHistory().revision).toBe(plain.revision + 1);
    expect((steered as any).modelHistory.firstEventForCut(1)).toBeNull();   // a later synthetic steer cannot be rebuilt from event ids
    const triggers: TriggerIndex = { match: () => [{ id: 'r1', source: '.claude/rules/api.md', body: 'Always validate input.' }] };
    const injected = build({ triggers }); await injected.send('go');
    expect(injected.acceptedHistory().eventUuids).toHaveLength(plain.eventUuids.length);
    expect(injected.acceptedHistory().revision).toBe(plain.revision + 1);
    expect(JSON.stringify(injected.acceptedHistory().messages)).toContain('Always validate input');
    expect((injected as any).modelHistory.firstEventForCut(1)).toBeNull();

    // A restored rule is kept once, with its source.
    const text = '<project-rule source="rules/one.md">\nCAPTURED-RULE\n</project-rule>';
    const seen: any[] = [];
    const restored = new HarnessSession(makeOpts({ tools: [fakeTool('Read', { permissionSubject: (a: any) => a.file_path })], decide: async () => ALLOW,
      triggers: { match: () => [{ id: 'rule:/project/one.md', source: 'rules/one.md', body: 'CAPTURED-RULE' }] } }),
    async () => scriptedModel([stream(toolCallChunk('c1', 'Read', { file_path: 'a.ts' }), finishChunk('tool-calls')), stream(...textChunks('done', 'done'), finishChunk('stop'))], seen) as any);
    restored.seedHistory([{ role: 'user', content: 'old' }, markAppGenerated({ role: 'user', content: text } as any)] as any, { eventUuids: ['old'], revision: 2, messageOrigins: [['old'], null] });
    await restored.send('touch');
    expect(JSON.stringify(seen.at(-1)).split('CAPTURED-RULE').length - 1).toBe(1);
    expect(restored.acceptedHistory().messages.filter((m) => isAppGenerated(m) && m.content === text)).toHaveLength(1);

    // A report spliced in after Stop is its own event and moves the revision once.
    const idle = rig(scriptModel([{ text: 'ok' }]), {}).session;
    const idleEvents = collect(idle);
    const before = idle.acceptedHistory();
    await idle.spliceNotice('[Background specialist] Nadia finished: the answer is 42.');
    const spliced = idleEvents.find((e) => e.type === 'user-message' && e.data.injected === 'specialist-report')!;
    expect(spliced).toBeDefined();
    const after = idle.acceptedHistory();
    expect(after.eventUuids).toContain(spliced.uuid);
    expect(after.eventUuids).toHaveLength(before.eventUuids.length + 1);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.messages.at(-1)).toEqual({ role: 'user', content: '[Background specialist] Nadia finished: the answer is 42.' });

    // A skill's own instructions are labelled as written by the app, the person's arguments are not.
    const skilled = makeSession({ model: scriptModel([{ text: 'done' }]) });
    await skilled.runSkill({ skillId: 'demo', displayName: 'Demo', body: 'skill instructions', args: 'user arguments' });
    expect(skilled.acceptedHistory().messages[0].content).toBe('skill instructions\n\nuser arguments');
    expect(summaryProvenanceNote(skilled.acceptedHistory().messages)).toContain('"skill instructions user arguments"');

    // /clear empties the accepted list and counts as a durable change.
    const talked = makeSession({ model: scriptModel([{ text: 'ok' }]) });
    await drainTurn(talked, 'hello');
    const was = talked.acceptedHistory();
    expect(was.eventUuids.length).toBeGreaterThan(0);
    expect(talked.clearHistory()).toEqual({ ok: true });
    expect(talked.acceptedHistory().eventUuids).toEqual([]);
    expect(talked.acceptedHistory().revision).toBe(was.revision + 1);
  });

  it('a listener that throws mid-turn never makes the model read its own accepted answer twice', async () => {
    // WHY: the step's text is accepted at the top of the loop, but a throw from the persistence wire lands in send()'s catch,
    // which pushes whatever partial is still in hand.
    const read = fakeTool('Read');
    const exploding = rig(scriptModel([{ text: 'first answer', toolCalls: [{ name: 'Read', input: { file_path: 'a.txt' } }] }, { text: 'unreached' }]), { tools: [read], decide: async () => ALLOW });
    let exploded = false;
    exploding.session.on('transcript-event', (e: TranscriptEvent) => { if (e.type === 'tool-use' && !exploded) { exploded = true; throw new Error('persistence wire exploded'); } });
    await exploding.session.send('go');
    expect(exploded).toBe(true);
    let history = (exploding.session as any).history as any[];
    expect(JSON.stringify(history).match(/first answer/g)).toHaveLength(1);
    expect(exploding.session.acceptedHistory().eventUuids.filter((u) => u === uuidOfText(exploding.events, 'first answer'))).toHaveLength(1);
    expect(exploding.session.acceptedHistory().messages).toEqual(history);

    // Same promise when the throw comes from the work between two steps (the loop's own ordering).
    const events: TranscriptEvent[] = [];
    const session = makeSession({ onEvent: (e) => events.push(e), tools: [fakeTool('Read')],
      model: scriptModel([{ text: 'first answer', toolCalls: [{ name: 'Read', input: { file_path: 'a.txt' } }] }, { text: 'unreached' }]) });
    let compactCalls = 0; const real = (session as any).maybeCompact.bind(session);
    (session as any).maybeCompact = async (...args: any[]) => { if (++compactCalls === 2) throw new Error('compaction exploded'); return real(...args); };
    await session.send('go');
    history = (session as any).history as any[];
    expect(JSON.stringify(history).match(/first answer/g)).toHaveLength(1);
    expect(session.acceptedHistory().eventUuids.filter((u) => u === uuidOfText(events, 'first answer'))).toHaveLength(1);
    expect(session.acceptedHistory().messages).toEqual(history);
  });
});

describe('a step that comes back empty', () => {
  it('is silently re-run once, then ends honestly, billing every attempt and never putting an empty message in history', async () => {
    const read = fakeTool('Read');
    // Empty after a tool result -> one re-run -> real answer.
    const a: any[] = [];
    const first = await runTurn(playing(a, stream(...textChunks('a', 'reading'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(...reasoningChunks('r', 'thinking but silent'), finishChunk('stop')), stream(...textChunks('b', 'recovered'), finishChunk('stop'))), { tools: [read], decide: async () => ALLOW });
    expect(a).toHaveLength(3);
    expect(stopReasonOf(first.events)).toBe('end_turn');
    expect(ofType(first.events, 'assistant-text').map((e) => e.data.text)).toEqual(['reading', 'recovered']);
    // The silent re-run carries a note asking for a written reply.
    expect(((first.session as any).history as any[]).map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
    expect(JSON.stringify(a[2])).toContain('You thought about this but did not write a reply');
    const silent = first.events.find((e) => e.type === 'assistant-thinking' && e.data.text === 'thinking but silent')!;
    expect(first.session.acceptedHistory().eventUuids).not.toContain(silent.uuid);   // the empty step backs no message
    expect(first.session.acceptedHistory().eventUuids).toEqual(contentEvents(first.events).map((e) => e.uuid));

    // Empty twice: two attempts only, both billed, nothing pushed. Child sessions follow the same ladder and settle.
    for (const isSpecialistChild of [false, true]) {
      const p: any[] = [];
      const second = await runTurn(playing(p, stream(finishChunk('stop', 10, 2)), stream(finishChunk('stop', 11, 3))), { isSpecialistChild });
      expect(p).toHaveLength(2);
      expect(stopReasonOf(second.events)).toBe('empty_response');
      expect(ofType(second.events, 'turn-complete')[0].data.usage).toMatchObject({ inputTokens: 21, outputTokens: 5 });
      expect(((second.session as any).history as any[]).map((m) => m.role)).toEqual(['user']);
    }
    const child: any[] = [];
    const recovered = await runTurn(playing(child, stream(finishChunk('stop')), stream(...textChunks('a', 'report'), finishChunk('stop'))), { isSpecialistChild: true });
    expect(child).toHaveLength(2);
    expect(stopReasonOf(recovered.events)).toBe('end_turn');
    expect(ofType(recovered.events, 'assistant-text').map((e) => e.data.text)).toEqual(['report']);

    // The count resets after a real step: a later empty step gets its own retry.
    const c: any[] = [];
    const reset = await runTurn(playing(c, stream(finishChunk('stop')), stream(...textChunks('a', 'ok'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls')),
      stream(finishChunk('stop')), stream(...textChunks('b', 'done'), finishChunk('stop'))), { tools: [read], decide: async () => ALLOW });
    expect(c).toHaveLength(4);
    expect(stopReasonOf(reset.events)).toBe('end_turn');

    // Shapes that count as empty: reasoning only, whitespace only (and kept out of history), an orderly 'error' finish, a 'tool-calls' finish with no call.
    for (const [label, empty] of [
      ['reasoning only', stream(...reasoningChunks('r1', 'pondering'), finishChunk('stop'))],
      ['whitespace', stream(...textChunks('a', '\n  \n'), finishChunk('stop'))],
      ['malformed call', stream(finishChunk('error'))],
      ['tool-calls without a call', stream(...toolInputChunks('c1', 'Read', '{"file_pa'), finishChunk('tool-calls'))],
    ] as const) {
      const p: any[] = [];
      const r = await runTurn(playing(p, empty, stream(...textChunks('z', 'recovered'), finishChunk('stop'))));
      expect(p, label).toHaveLength(2);
      expect(stopReasonOf(r.events), label).toBe('end_turn');
      expect(((r.session as any).history as any[]).map((m) => m.role), label).toEqual(label === 'reasoning only' ? ['user', 'user', 'assistant'] : ['user', 'assistant']);
      expect(JSON.stringify((r.session as any).history.at(-1))).toContain('recovered');
      if (label === 'tool-calls without a call') expect(r.events.filter((e) => looseData(e).toolPreparing?.cleared).map((e) => looseData(e).toolPreparing!.toolCallId)).toEqual(['c1']);
    }
    // A cut-off empty step gets ONE no-thinking retry, then says the thinking used up the reply.
    const l: any[] = [];
    const cut = await runTurn(scriptedModel([stream(finishChunk('length'))], l));
    expect(l).toHaveLength(2);
    expect(stopReasonOf(cut.events)).toBe('thinking_exhausted');
    // Empty tool-calls twice end as empty_response, not the raw finish reason.
    const t: any[] = [];
    const twice = await runTurn(scriptedModel([stream(finishChunk('tool-calls'))], t));
    expect(t).toHaveLength(2);
    expect(stopReasonOf(twice.events)).toBe('empty_response');
  });

  it('accepts a message that arrived while the model kept answering nothing, and lets Stop win over a retry', async () => {
    const queue: Array<{ id: string; text: string; attachments: string[] }> = []; const prompts: any[] = [];
    const scripts = [stream(finishChunk('stop')), stream(finishChunk('stop')), stream(finishChunk('stop')), stream(...textChunks('reply', 'answer to correction'), finishChunk('stop'))];
    let requests = 0;
    const model = new MockLanguageModelV4({ doStream: async (request: any) => {
      prompts.push(request.prompt);
      const index = requests++;
      if (index === 1) queue.push({ id: 'correction', text: 'please correct that', attachments: [] });
      return { stream: simulateReadableStream({ chunks: scripts[index] ?? scripts.at(-1)! }) };
    } });
    const { session, events } = rig(model, { takeReadyBusyMessage: () => queue.shift() });
    await session.send('original');
    expect(prompts).toHaveLength(4);   // two empty attempts, then one allowed retry after the new input
    expect(JSON.stringify(prompts[2])).toContain('please correct that');
    expect(ofType(events, 'user-message').map((e) => e.data.text)).toEqual(['original', 'please correct that']);
    expect(ofType(events, 'turn-complete').map((e) => e.data.stopReason)).toEqual(['end_turn']);
    expect(session.acceptedHistory().eventUuids).toContain(events.find((e) => e.type === 'user-message' && e.data.text === 'please correct that')!.uuid);

    let stopper!: HarnessSession; let call = 0;
    const stopModel = new MockLanguageModelV4({ doStream: async () => { if (++call === 2) stopper.interrupt(); return { stream: simulateReadableStream({ chunks: stream(finishChunk('stop')) }) }; } });
    stopper = new HarnessSession(makeOpts({}), async () => stopModel as any);
    const stopEvents = collect(stopper);
    await stopper.send('go');
    expect(call).toBe(2);
    expect(typesOf(stopEvents)).toContain('user-interrupt');
    expect(typesOf(stopEvents)).not.toContain('turn-complete');
  });
});

describe('a reply cut off at the output limit', () => {
  const lastUserText = (prompt: any) => JSON.stringify(prompt.prompt.filter((m: any) => m.role === 'user').at(-1));

  it('asks the model to continue where it stopped, keeps a delivered helper report, and reopens as one valid assistant message', async () => {
    const prompts: any[] = [];
    const { session, events } = rig(playing(prompts, stream(...textChunks('a', 'Here is the first half'), finishChunk('length')), stream(...textChunks('b', ' and the rest.'), finishChunk('stop'))),
      { tools: [], decide: async () => ALLOW, contextLength: 128_000 });
    let spliced = false;
    // WHY: delivering a helper's report at the gap must not swallow the continuation request.
    session.setDeliveryBoundary(async () => { if (!spliced) { spliced = true; await session.spliceNotice('REPORT-TOKEN'); } });
    await session.send('write it');
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1].prompt)).toContain('REPORT-TOKEN');
    expect(lastUserText(prompts[1])).toContain('Continue exactly where you stopped');
    expect(stopReasonOf(events)).toBe('end_turn');
    // The continue message is history-only; the saved events still rebuild into [user, ONE assistant message], neither half lost.
    const plainPrompts: any[] = [];
    const plain = await runTurn(playing(plainPrompts, stream(...textChunks('a', 'First half'), finishChunk('length')), stream(...textChunks('b', ' second half.'), finishChunk('stop'))),
      { tools: [], decide: async () => ALLOW, contextLength: 128_000 }, 'write it');
    const rebuilt = rebuildHistory(plain.events as any);
    expect(rebuilt.map((m: any) => m.role)).toEqual(['user', 'assistant']);
    expect(JSON.stringify(rebuilt[1].content)).toContain('First half second half.');
  });

  it('never runs a tool call that was cut off mid-arguments, tells the model to split it, and stops asking after two tries', async () => {
    const prompts: any[] = [];
    const write = fakeTool('Write', { schema: z.object({ file_path: z.string(), content: z.string() }) });
    const { events } = await runTurn(playing(prompts,
      stream(...textChunks('a', 'Writing the plan.'), ...toolInputChunks('w1', 'Write', '{"file_path":"/tmp/plan.md","content":"# Plan\\n'), finishChunk('length')),
      stream(...textChunks('b', 'Written in parts.'), finishChunk('stop'))), { tools: [write], decide: async () => ALLOW, contextLength: 128_000 }, 'write the plan');
    expect((write as any).calls).toHaveLength(0);
    expect(prompts).toHaveLength(2);
    expect(lastUserText(prompts[1])).toContain('Write call was cut off');
    expect(lastUserText(prompts[1])).toContain('NOT run');
    expect(events.some((e) => e.type === 'assistant-thinking' && (e.data as any).toolPreparing?.cleared === true)).toBe(true);
    expect(stopReasonOf(events)).toBe('end_turn');

    const cuts: any[] = [];
    const cut = () => stream(...textChunks(`t${cuts.length}`, 'more'), finishChunk('length'));
    const stuck = await runTurn(playing(cuts, cut(), cut(), cut(), cut()), { tools: [], decide: async () => ALLOW, contextLength: 128_000 });
    expect(cuts).toHaveLength(3);
    expect(stopReasonOf(stuck.events)).toBe('max_tokens');
  });

  it('sends the provider\'s output cap: the published maximum on an Anthropic key and on OpenRouter', async () => {
    for (const [providerType, published, expected] of [['anthropic', 128_000, 128_000], ['openrouter', 128_000, 128_000], ['openrouter', 8_192, 8_192]] as const) {
      const prompts: any[] = [];
      const profile = resolveProfile({ providerType, modelId: 'm', contextLength: 1_000_000, maxOutputTokens: published });
      await runTurn(playing(prompts), { tools: [], decide: async () => ALLOW, contextLength: 1_000_000, profile }, 'hi');
      expect(prompts[0].maxOutputTokens).toBe(expected);
    }
  });
});

describe('what the session remembers across a restart', () => {
  it('restores the accepted list and revision from a checkpoint, never guesses a resume point from a flat seed, and fences ciphertext from another identity', async () => {
    const session = makeSession({});
    const identity = ['chatgpt', 'gpt-test', 'hashed-account', 'epoch-1'].join('\u0000');
    session.seedHistory([{ role: 'user', content: 'earlier' }] as any, { eventUuids: ['e1', 'e2'], revision: 9, transformation: { kind: 'pruned' }, continuationBinding: identity });
    expect(session.acceptedHistory()).toMatchObject({ eventUuids: ['e1', 'e2'], revision: 9, transformation: { kind: 'pruned' }, binding: identity });
    session.seedHistory([{ role: 'user', content: 'earlier' }] as any);   // no seed: an empty capture at the next revision
    expect(session.acceptedHistory()).toMatchObject({ eventUuids: [], revision: 10, transformation: undefined });
    session.seedHistory([{ role: 'user', content: 'old' }, { role: 'assistant', content: 'same text' }] as any, { eventUuids: ['a', 'b'], revision: 2 });
    expect((session as any).modelHistory.firstEventForCut(1)).toBeNull();
    expect((session as any).modelHistory.firstEventForCut(0)).toBeNull();

    const cipher = (identityNow: string) => {
      const model = bindOpenAIContinuationModel(scriptModel([{ text: 'ok' }]) as any, identityNow);
      const s = new HarnessSession(makeOpts({ binding: { providerId: 'chatgpt', modelId: 'gpt-test' } }), async () => model as any);
      s.seedHistory([{ role: 'user', content: 'earlier' }, { role: 'assistant', content: [
        { type: 'reasoning', text: 'private', providerOptions: { openai: { itemId: 'rs-1', reasoningEncryptedContent: 'CIPHERTEXT' } } },
        { type: 'text', text: 'visible', providerOptions: { openai: { itemId: 'msg-1' } } }] }] as any, { eventUuids: ['u1', 'a1'], revision: 3, continuationBinding: identity });
      return s;
    };
    const switched = cipher(['chatgpt', 'gpt-test', 'hashed-account', 'epoch-2'].join('\u0000'));
    await switched.send('again');
    expect(JSON.stringify(switched.acceptedHistory().messages)).not.toContain('CIPHERTEXT');
    expect(JSON.stringify(switched.acceptedHistory().messages)).toContain('visible');
    const same = cipher(identity);
    await same.send('again');
    expect(JSON.stringify(same.acceptedHistory().messages)).toContain('CIPHERTEXT');

    // The same binding re-applied keeps the seeded identity; a real swap reports the new one and moves the fence only if it removed ciphertext.
    const kept = new HarnessSession(makeOpts({ binding: { providerId: 'chatgpt', modelId: 'gpt-test' } }), async () => scriptModel([{ text: 'ok' }]) as any);
    kept.seedHistory([{ role: 'user', content: 'earlier' }] as any, { eventUuids: ['u1'], revision: 4, continuationBinding: identity });
    kept.setBinding({ providerId: 'chatgpt', modelId: 'gpt-test' });
    expect(kept.acceptedHistory().binding).toBe(identity);
    kept.setBinding({ providerId: 'openrouter', modelId: 'other-model' });
    expect(kept.acceptedHistory().binding).toBe('openrouter\u0000other-model');
    const plain = makeSession({});
    plain.seedHistory([{ role: 'user', content: 'earlier' }, { role: 'assistant', content: [{ type: 'text', text: 'visible' }] }] as any, { eventUuids: ['u1', 'a1'], revision: 5 });
    plain.setBinding({ providerId: 'openrouter', modelId: 'other-model' });
    expect(plain.acceptedHistory().revision).toBe(5);
    const withCipher = makeSession({});
    withCipher.seedHistory([{ role: 'user', content: 'earlier' }, { role: 'assistant', content: [
      { type: 'reasoning', text: 'private', providerOptions: { openai: { itemId: 'rs-1', reasoningEncryptedContent: 'CIPHERTEXT' } } }, { type: 'text', text: 'visible', providerOptions: { openai: { itemId: 'msg-1' } } }] }] as any, { eventUuids: ['u1', 'a1'], revision: 5 });
    withCipher.setBinding({ providerId: 'openrouter', modelId: 'other-model' });
    expect(withCipher.acceptedHistory().revision).toBe(6);
    expect(JSON.stringify(withCipher.acceptedHistory().messages)).not.toContain('CIPHERTEXT');

    // The assembly digest is stable for an identical session and moves with the system prompt or tool list.
    const base = makeSession({ systemPrompt: 'you are an agent' }).assemblyDigest();
    expect(makeSession({ systemPrompt: 'you are an agent' }).assemblyDigest()).toBe(base);
    expect(makeSession({ systemPrompt: 'you are a different agent' }).assemblyDigest()).not.toBe(base);
    expect(makeSession({ systemPrompt: 'you are an agent', tools: [fakeTool('Read'), fakeTool('Write')] }).assemblyDigest()).not.toBe(base);
  });

  it('refuses every change to model history until startup finishes, and never swaps tools under a live turn', async () => {
    const TEXT = stream(...textChunks('a', 'Hello'), finishChunk('stop'));
    for (const kind of ['send', 'skill', 'compact', 'clear', 'binding', 'splice'] as const) {
      const model = vi.fn(async () => scriptedModel([TEXT]) as any);
      const session = new HarnessSession(makeOpts({ assertReady: () => { throw new Error('still initializing'); } }), model);
      session.seedHistory([{ role: 'user', content: 'saved history' }]);
      const before = JSON.stringify((session as any).history);
      const events = collect(session);
      if (kind === 'clear') expect(() => session.clearHistory()).toThrow('still initializing');
      else if (kind === 'binding') expect(() => session.setBinding({ providerId: 'other', modelId: 'other' })).toThrow('still initializing');
      else {
        const call = kind === 'splice' ? session.spliceNotice('unaccepted report') : kind === 'send' ? session.send('unsent draft')
          : kind === 'compact' ? session.compactNow() : session.runSkill({ skillId: 'test', displayName: 'Test', body: 'unsent skill' });
        await expect(call).rejects.toThrow('still initializing');
      }
      expect(JSON.stringify((session as any).history), kind).toBe(before);
      expect((session as any).servedSkills.has('test')).toBe(false);
      expect(events).toEqual([]);
      expect(model).not.toHaveBeenCalled();
    }
    // The tool inventory may be attached while startup is blocked (saved text untouched), but not under an active model turn.
    const blocked = new HarnessSession(makeOpts({ assertReady: () => { throw new Error('still initializing'); } }), async () => scriptedModel([TEXT]) as any);
    blocked.seedHistory([{ role: 'user', content: 'saved text' }]);
    const digest = blocked.assemblyDigest();
    const wanted = [{ id: 'connected', label: 'Connected tools', tools: [], call: async () => ({ text: 'ok', isError: false }) }];
    blocked.setMcpServers(wanted);
    expect((blocked as any).opts.mcpServers).toBe(wanted);
    expect(blocked.assemblyDigest()).not.toBe(digest);
    expect((blocked as any).history).toEqual([{ role: 'user', content: 'saved text' }]);
    const live = new HarnessSession(makeOpts({}), async () => scriptedModel([TEXT]) as any);
    (live as any).abort = new AbortController();
    expect(() => live.setMcpServers([])).toThrow('reply is being written');
    expect((live as any).opts.mcpServers).toBeUndefined();
  });

  it('a model swap records one model-switch line, re-applying the same model records none, and the live profile follows the swap', () => {
    const s = new HarnessSession(makeOpts({}), async () => ({} as any));
    const events = collect(s);
    s.setBinding({ ...s.binding }, 8_192);   // a pricing or window refresh
    expect(events.filter((e) => e.type === 'model-switch')).toEqual([]);
    s.setBinding({ providerId: 'openrouter', modelId: 'deepseek/deepseek-v4-flash' });
    expect(events.filter((e) => e.type === 'model-switch').map((e) => e.data)).toEqual([{ model: 'deepseek/deepseek-v4-flash', providerId: 'openrouter' }]);

    const session = makeSession({});
    expect((session as any).profile.maxToolPresentation).toBe('full');
    session.setBinding({ providerId: 'local', modelId: 'small' }, 8192,
      { ...(session as any).profile, maxToolPresentation: 'simplified', promptVariant: 'local-small', doomLoopThreshold: 2, supportsParallelToolCalls: false, constrainToolArgs: true });
    expect((session as any).profile).toMatchObject({ doomLoopThreshold: 2, maxToolPresentation: 'simplified', supportsParallelToolCalls: false });
    expect(session.binding.modelId).toBe('small');
    expect((session as any).opts.contextLength).toBe(8192);
  });
});

describe('replies and failures that arrive in unusual shapes', () => {
  it('keeps the thinking in a reply it remembers, and starts the retained message at it', async () => {
    const { session, events } = await runTurn(scriptedModel([stream(...reasoningChunks('r', 'secret reasoning'), ...textChunks('t', 'visible answer'), finishChunk('stop'))]), { tools: [] });
    expect(JSON.stringify(session.acceptedHistory().messages[1].content)).toContain('secret reasoning');
    const thought = events.find((e) => e.type === 'assistant-thinking' && e.data.text === 'secret reasoning')!;
    expect((session as any).modelHistory.firstEventForCut(1)).toBe(thought.uuid);
  });

  it('retries a failure sent partway through as a bare object, and a connection that closes before the finish signal', async () => {
    for (const error of [{ code: 502, message: 'Upstream error' }, { type: 'overloaded_error', message: 'Overloaded' }]) {
      const { events } = await runTurn(scriptedModel([stream(...textChunks('old', 'ABANDONED'), { type: 'error', error }), stream(...textChunks('a', 'Hello!'), finishChunk('stop'))]), { retryDelays: [1], tools: [] });
      expect(events.some((e) => e.type === 'session-error')).toBe(false);
      expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
    }
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const replies = [chunk({ role: 'assistant', content: 'Hel' }, null), chunk({ role: 'assistant', content: 'Hello!' }, 'stop') + 'data: [DONE]\n\n'];
    let asked = 0;
    const model = createOpenAICompatible({ name: 'custom', baseURL: 'http://127.0.0.1:9/v1',
      fetch: (async () => new Response(replies[asked++], { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch })('m');
    const { events } = await runTurn(model, { retryDelays: [1, 1, 1], tools: [] });
    expect(events.filter((e) => e.type === 'session-error')).toEqual([]);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
    expect(asked).toBe(2);
  });

  it('treats an odd finish value on a complete answer as a normal end, and keeps an error flag', async () => {
    for (const [finish, expected] of [['other', 'end_turn'], ['unknown', 'end_turn'], ['error', 'error']] as const) {
      const { events } = await runTurn(scriptedModel([stream(...textChunks('a', 'All done.'), finishChunk(finish as any))]), { tools: [], contextLength: 128_000 });
      expect(stopReasonOf(events), finish).toBe(expected);
    }
  });

  it.each(['openai', 'anthropic'] as const)('reads a %s stream that closes before the provider says it finished as stopped partway', async (kind) => {
    const sse = kind === 'openai'
      ? [{ type: 'response.created', response: { id: 'r', created_at: 0, model: 'gpt-5' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm' } },
        { type: 'response.output_text.delta', item_id: 'm', delta: 'Half an ans' }]
      : [{ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], model: 'claude', usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half an ans' } }];
    const fetch = (async () => new Response(sse.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof globalThis.fetch;
    const model = kind === 'openai' ? createOpenAI({ apiKey: 'x', fetch }).responses('gpt-5') : createAnthropic({ apiKey: 'x', fetch })('claude-sonnet-4-5');
    const { events } = await runTurn(model, { tools: [], contextLength: 128_000 });
    expect(stopReasonOf(events)).toBe('error');
  });

  it('names a closed service as the person added it, and reports a connection lost during the retries as no internet', async () => {
    const refused = Object.assign(new Error('fetch failed'), { url: 'http://192.168.1.5:1234/v1', cause: { code: 'ECONNREFUSED' } });
    const closed = scriptedModel([stream({ type: 'error', error: refused })]);
    Object.defineProperty(closed, 'provider', { value: 'Test Cloud.chat' });
    const a = await runTurn(closed, { retryDelays: [], checkInternet: async () => true, profile: resolveProfile({ providerType: 'openai-compatible', modelId: 'm', contextLength: null }) });
    expect(ofType(a.events, 'session-error')[0].data.text).toContain('Test Cloud');
    expect(ofType(a.events, 'session-error')[0].data.text).not.toContain('192.168');

    let online = true; let asked = 0;
    const down = new MockLanguageModelV4({ doStream: async () => { asked++; return { stream: simulateReadableStream({ chunks: stream({ type: 'error',
      error: Object.assign(new Error('Cannot connect to API: getaddrinfo ENOTFOUND api.example.com'), { code: 'ENOTFOUND' }) }) }) }; } });
    const b = await runTurn(down, { tools: [], retryDelays: [1, 1], checkInternet: async () => { const was = online; online = false; return was; } });
    expect(asked).toBe(3);
    expect(ofType(b.events, 'session-error')[0].data).toMatchObject({ errorCode: 'no-internet' });
  });
});
