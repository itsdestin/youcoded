// The context window filling up and what the session does about it: the gauge, replies capped to the room left,
// tool results cut to fit, the provider rejecting a prompt as too long, the summary that replaces old turns (automatic
// and /compact), and the watchdog that keeps a stalled summary from hanging the chat. Everything runs through the real
// HarnessSession over a scripted model. The host/renderer side of /compact stays in native-compact.test.ts.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { HarnessSession } from '../src/main/harness/harness-session';
import { markAppGenerated } from '../src/main/harness/compaction';
import { isContextOverflow } from '../src/main/providers/context-overflow';
import { resolveProfile } from '../src/main/harness/capability-profile';
import type { TranscriptEvent } from '../src/shared/types';
import { textChunks, toolCallChunk, finishChunk, stream, scriptedModel } from './helpers/scripted-model';
import { HARNESS, makeOpts, makeSession, fakeTool, scriptModel, drainTurn, FAKE_SUMMARY, SHORT_FAKE_SUMMARY, TINY_FAKE_SUMMARY } from './helpers/harness-fakes';
import { ALLOW, playing, rig, runTurn } from './helpers/harness-turn';

afterEach(() => { vi.useRealTimers(); });

const summaryModel = (text: string) => scriptedModel([stream(...textChunks('s', text), finishChunk('stop', 5, 3))]);
/** A session with `turns` user-delimited exchanges already in history. */
function seeded(turns: number, model: any, over: Parameters<typeof makeOpts>[0] = {}) {
  const r = rig(model, over);
  const history: any[] = [];
  for (let i = 0; i < turns; i++) {
    history.push({ role: 'user', content: `question ${i} ${'x'.repeat(400)}` });
    history.push({ role: 'assistant', content: `answer ${i} ${'y'.repeat(400)}` });
  }
  r.session.seedHistory(history);
  return r;
}
const overflowError = (body: unknown = { error: { metadata: { error_type: 'context_length_exceeded' } } }, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error('rejected'), { statusCode: 400, responseBody: JSON.stringify(body), ...extra });
const longHistory = () => [{ role: 'user', content: 'original ' + 'x'.repeat(10000) }, { role: 'assistant', content: 'ack' }] as any;
const usageOfTurn = (events: TranscriptEvent[]) => events.find((e) => e.type === 'turn-complete')!.data.usage as any;
const summaries = (events: TranscriptEvent[]) => events.filter((e) => e.type === 'compact-summary');

describe('how full the window is', () => {
  it('reports the last step\'s prompt and reply as occupancy, not the sum over a turn, and agrees with the accessor', async () => {
    // WHY: the gauge once summed in+out across steps, re-counting the whole history per step, so it never answered "how full is the window?".
    const read = fakeTool('Read');
    const two = await runTurn(scriptedModel([
      stream(...textChunks('a', 'Reading.'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 1000, 50)),
      stream(...textChunks('b', 'Done.'), finishChunk('stop', 1200, 80))]), { tools: [read], decide: async () => ALLOW });
    expect(usageOfTurn(two.events).contextUsedTokens).toBe(1280);
    expect(usageOfTurn(two.events).inputTokens).toBe(2200);   // the turn total is still reported, but never drives the gauge

    // A single step reports that step; the next turn re-anchors on its own last prompt.
    const one = rig(scriptedModel([stream(...textChunks('a', 'first reply'), finishChunk('stop', 900, 40)), stream(...textChunks('b', 'second reply'), finishChunk('stop', 1100, 20))]));
    await one.session.send('first');
    expect(usageOfTurn(one.events).contextUsedTokens).toBe(940);
    expect(one.session.contextUsedTokens!).toBeLessThan(940 + 40);   // not the reply's provider output counted again
    await one.session.send('second');
    expect(one.session.contextUsedTokens).toBeGreaterThan(1100);

    // A provider that reports no prompt tokens: an estimate, never an eternally empty window; accessor and event agree; tool schemas count.
    const silent = rig(scriptedModel([stream(...textChunks('a', 'hi'), finishChunk('stop', 0, 0))]));
    expect(silent.session.contextUsedTokens).not.toBeNull();
    await silent.session.send('go');
    expect(usageOfTurn(silent.events).inputTokens).toBe(0);
    expect(usageOfTurn(silent.events).contextUsedTokens).toBeGreaterThan(0);
    expect(silent.session.contextUsedTokens).toBe(usageOfTurn(silent.events).contextUsedTokens);
    const bare = makeSession({ tools: [] });
    const armed = makeSession({ tools: [fakeTool('Read'), fakeTool('Glob'), fakeTool('Bash')] });
    expect(armed.contextUsedTokens!).toBeGreaterThan(bare.contextUsedTokens!);
  });

  it('re-bases the measured window after /compact and /clear, keeps an unmeasured one unmeasured, and never goes negative', async () => {
    const events: any[] = [];
    const session = makeSession({ contextLength: 40_000, seedBulkHistoryTokens: 8000, onEvent: (e) => events.push(e), model: scriptModel([{ text: FAKE_SUMMARY }]) });
    (session as any)._contextUsedTokens = 20_000;
    expect(await session.compactNow()).toEqual({ ok: true });
    const marker = events.find((e) => e.type === 'compact-summary');
    expect(marker.data.contextUsedBefore).toBe(20_000);
    // Re-based, not re-estimated: the measurement is kept and only the estimated size of what was removed comes off.
    expect(marker.data.contextUsedAfter).toBeLessThan(20_000);
    expect(marker.data.contextUsedAfter).toBeGreaterThan(0);
    expect(session.contextUsedTokens).toBe(marker.data.contextUsedAfter);

    const cleared: any[] = [];
    const c = makeSession({ contextLength: 40_000, seedBulkHistoryTokens: 8000, onEvent: (e) => cleared.push(e) });
    (c as any)._contextUsedTokens = 20_000;
    expect(c.clearHistory()).toEqual({ ok: true });
    const ev = cleared.find((e) => e.type === 'context-clear');
    expect(ev.data.contextUsedAfter).toBeLessThan(14_000);
    expect(ev.data.contextUsedAfter).toBeGreaterThanOrEqual(0);
    expect(c.contextUsedTokens).toBe(ev.data.contextUsedAfter);

    // WHY: latching an estimate would freeze it, shrinking only, and stop compaction ever firing again.
    const u = makeSession({ contextLength: 40_000, seedBulkHistoryTokens: 8000 });
    expect((u as any)._contextUsedTokens).toBeNull();
    u.clearHistory();
    expect((u as any)._contextUsedTokens).toBeNull();
    const afterClear = u.contextUsedTokens!;
    u.seedHistory(Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'y'.repeat(4000) } as any)));
    expect(u.contextUsedTokens!).toBeGreaterThan(afterClear);

    const tiny = makeSession({ contextLength: 40_000, seedBulkHistoryTokens: 8000 });
    (tiny as any)._contextUsedTokens = 10;
    tiny.clearHistory();
    expect(tiny.contextUsedTokens).toBeGreaterThanOrEqual(0);
  });

  it('caps the next reply by the measured room left, and cuts a giant tool result to what fits, identically everywhere it is kept', async () => {
    const caps: number[] = []; let call = 0;
    const scripted = [stream(toolCallChunk('read', 'Read', { file_path: 'a' }), finishChunk('tool-calls', 6_000, 10)), stream(...textChunks('answer', 'done'), finishChunk('stop', 6_020, 5))];
    const model = new MockLanguageModelV4({ doStream: async (req: any) => { caps.push(req.maxOutputTokens); return { stream: simulateReadableStream({ chunks: scripted[call++] }) }; } });
    await runTurn(model, { tools: [fakeTool('Read')], decide: async () => ALLOW, contextLength: 8192, harness: { ...HARNESS, limits: { maxTokens: 16_000 } } }, 'read a small file');
    expect(caps).toHaveLength(2);
    expect(caps[1]).toBeLessThanOrEqual(8192 - 6_000 - 10 - 256);
    expect(caps[1]).toBeGreaterThan(0);

    // WHY: "never cut, fail explicitly" was itself the user-visible bug on a small window.
    const read = fakeTool('Read', { onExecute: () => ({ text: 'x'.repeat(30_000) }) });
    const seen: any[] = [];
    const big = await runTurn(scriptedModel([stream(toolCallChunk('big', 'Read', { file_path: 'large.txt' }), finishChunk('tool-calls')), stream(...textChunks('answer', 'done'), finishChunk('stop'))], seen),
      { tools: [read], decide: async () => ALLOW, contextLength: 8192 }, 'read file');
    expect((read as any).calls).toHaveLength(1);
    const shown: string = big.events.find((e) => e.type === 'tool-result')!.data.toolResult;
    expect(shown.length).toBeLessThan(30_000);
    expect(shown).toMatch(/truncated.*offset\/limit/s);   // the cut result says how to read the rest
    expect(JSON.stringify(big.session.acceptedHistory().messages)).toContain(JSON.stringify(shown).slice(1, -1));
    expect(JSON.stringify(seen[1])).toContain(JSON.stringify(shown).slice(1, -1));
  });
});

describe('a prompt the provider says is too long', () => {
  it('classifies overflow by each adapter\'s own envelope and only on a 400', () => {
    const cases: [string, unknown, boolean, string?][] = [
      ['openrouter', { error: { metadata: { error_type: 'context_length_exceeded' } } }, true],
      ['local', { error: { type: 'exceed_context_size_error' } }, true],
      ['chatgpt', { error: { code: 'context_length_exceeded' } }, true],
      ['generic', { error: { code: 'context_length_exceeded' } }, false],
      ['openrouter', { error: { message: 'context_length_exceeded' } }, true],
      ['openrouter', { error: { metadata: { error_type: 'insufficient_quota' } } }, false],
      ['my-anthropic', { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 208000 tokens > 200000 maximum' } }, true],
      ['my-anthropic', { type: 'error', error: { type: 'invalid_request_error', message: 'messages: text content blocks must be non-empty' } }, false],
      ['my-anthropic', { type: 'error', error: { type: 'invalid_request_error', message: 'The prompt is too long for this model, maybe' } }, true],
      ['01HRANDOMID', { error: { message: 'too long', type: 'invalid_request_error', code: 'context_length_exceeded' } }, true, 'openai-compatible'],
      ['01HRANDOMID', { error: { type: 'invalid_request_error', code: 'invalid_value' } }, false, 'openai-compatible'],
      ['01HRANDOMID', { error: { code: 'context_length_exceeded' } }, false, undefined],
    ];
    for (const [provider, body, expected, type] of cases) {
      expect(isContextOverflow({ statusCode: 400, url: 'https://example.test/responses', responseBody: JSON.stringify(body) }, provider, type), provider).toBe(expected);
      expect(isContextOverflow({ statusCode: 401, url: 'https://example.test/responses', responseBody: JSON.stringify(body) }, provider, type), provider).toBe(false);
    }
  });

  it('summarizes once and retries without redoing finished tools, for a custom endpoint too', async () => {
    const read = fakeTool('Read');
    const prompts: any[] = [];
    const model = playing(prompts, stream(toolCallChunk('c1', 'Read', { file_path: 'a' }), finishChunk('tool-calls')), stream({ type: 'error', error: overflowError() }),
      stream(...textChunks('s', FAKE_SUMMARY), finishChunk('stop')), stream(...textChunks('a', 'done'), finishChunk('stop')));
    const a = rig(model, { tools: [read], decide: async () => ALLOW, contextLength: 8192 });
    a.session.seedHistory(longHistory());
    await a.session.send('continue');
    expect(prompts).toHaveLength(4);
    expect((read as any).calls).toHaveLength(1);
    expect(summaries(a.events)).toHaveLength(1);
    expect(a.events.some((e) => e.type === 'turn-complete')).toBe(true);

    // The shape @ai-sdk/openai-compatible throws for an OpenAI-style 400.
    const custom = Object.assign(new Error('Bad Request'), { statusCode: 400, url: 'https://x.example.com/v1/chat/completions',
      responseBody: JSON.stringify({ error: { message: 'too long', type: 'invalid_request_error', code: 'context_length_exceeded' } }) });
    const p2: any[] = [];
    const profile = resolveProfile({ providerType: 'openai-compatible', modelId: 'm', contextLength: null });
    const b = rig(playing(p2, stream({ type: 'error', error: custom }), stream(...textChunks('s', FAKE_SUMMARY), finishChunk('stop')), stream(...textChunks('a', 'done'), finishChunk('stop'))),
      { binding: { providerId: '01HRANDOMID', modelId: 'm' }, profile, contextLength: 8192 });
    b.session.seedHistory(longHistory());
    await b.session.send('continue');
    expect(p2).toHaveLength(3);
    expect(summaries(b.events)).toHaveLength(1);
    expect(b.events.some((e) => e.type === 'turn-complete')).toBe(true);
  });

  it('never replays: not after output began, not a second overflow, not an auth, network or unrecognised failure', async () => {
    let began = 0;
    const afterOutput = rig(new MockLanguageModelV4({ doStream: async () => { began++; return { stream: simulateReadableStream({ chunks: stream(...textChunks('p', 'partial'), { type: 'error', error: overflowError() }) }) }; } }), { tools: [], contextLength: 8192 });
    await afterOutput.session.send('go');
    expect(began).toBe(1);
    expect(summaries(afterOutput.events)).toHaveLength(0);
    expect(afterOutput.events.some((e) => e.type === 'session-error')).toBe(true);

    for (const [label, body, expectedCalls] of [
      ['second overflow', { error: { metadata: { error_type: 'context_length_exceeded' } } }, 3],
      ['auth', { error: { metadata: { error_type: 'invalid_api_key' } } }, 1],
      ['network', { error: { message: 'connection lost' } }, 1],
      ['unrecognized', { error: { message: 'something unexpected went wrong' } }, 1],
    ] as const) {
      const prompts: any[] = [];
      const chunks = expectedCalls === 3
        ? [stream({ type: 'error', error: overflowError() }), stream(...textChunks('s', FAKE_SUMMARY), finishChunk('stop')), stream({ type: 'error', error: overflowError(body) })]
        : [stream({ type: 'error', error: overflowError(body) })];
      const r = rig(playing(prompts, ...chunks), { tools: [], contextLength: 8192 });
      r.session.seedHistory([{ role: 'user', content: 'old ' + 'x'.repeat(10000) }, { role: 'assistant', content: 'ack' }] as any);
      await r.session.send('continue');
      expect(prompts, label).toHaveLength(expectedCalls);
      expect(r.events.some((e) => e.type === 'session-error'), label).toBe(true);
    }
  });
});

describe('summarising the conversation (/compact and automatic)', () => {
  it('replaces old turns with a summary, tags only what is automatic, keeps accepted history and the marker until the durable commit lands, and names where the kept tail starts', async () => {
    const a = seeded(4, scriptedModel([stream(...textChunks('s', 'Earlier: user asked about X; we did Y. ' + SHORT_FAKE_SUMMARY), finishChunk('stop'))]));
    expect(await a.session.compactNow()).toEqual({ ok: true });
    const marker = summaries(a.events)[0] as any;
    expect(marker.data.summary).toContain('Earlier: user asked about X');
    // WHY: autoCompaction exists so a SPONTANEOUS compaction can bypass the renderer's pending guard; the manual path must not claim it.
    expect(marker.data.autoCompaction).toBeUndefined();
    const history = (a.session as any).history as any[];
    expect(history[0].role).toBe('user');
    expect(history[0].content).toContain('[Earlier conversation summary]');
    expect(history.length).toBeLessThan(8);
    expect(a.session.acceptedHistory().eventUuids).toEqual([marker.uuid]);   // the summary is the ONLY thing accepted after a seed without capture

    // Nothing changes until the durable commit resolves, and the marker carries the commit's own event.
    let complete!: (event: TranscriptEvent) => void;
    const commit = vi.fn(({ event }: { event: TranscriptEvent }) => new Promise<TranscriptEvent>((resolve) => { complete = resolve; }));
    const b = rig(scriptedModel(Array.from({ length: 4 }, () => stream(...textChunks('s', SHORT_FAKE_SUMMARY), finishChunk('stop')))), { commitCompaction: commit } as any);
    for (let i = 0; i < 3; i++) await b.session.send(`question ${i} ${'x'.repeat(400)}`);
    const before = b.session.acceptedHistory().messages;
    const compact = b.session.compactNow();
    await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
    expect(b.session.acceptedHistory().messages).toEqual(before);
    expect(summaries(b.events)).toHaveLength(0);
    const candidate = commit.mock.calls[0][0] as { event: TranscriptEvent; resumeFromEventUuid: string };
    expect(candidate.resumeFromEventUuid).toBeTruthy();
    complete(candidate.event);
    expect(await compact).toEqual({ ok: true });
    expect(summaries(b.events)).toHaveLength(1);
    expect(summaries(b.events)[0].uuid).toBe(candidate.event.uuid);
    const kept = (b.session as any).history[1];
    const keptUser = b.events.filter((e) => e.type === 'user-message').find((e) => e.data.text === kept.content);
    expect(keptUser).toBeTruthy();
    expect((summaries(b.events)[0] as any).data.retainedFromUuid).toBe(keptUser!.uuid);   // the chat dims only what was summarized
  });

  it('keeps manual focus as non-authoritative guidance, and carries forward only rule messages outside the summarised span', async () => {
    const calls: any[] = [];
    const inner = summaryModel(SHORT_FAKE_SUMMARY);
    const model = new MockLanguageModelV4({ doStream: async (options: any) => { calls.push(options); return inner.doStream(options); } });
    expect(await seeded(4, model).session.compactNow('emphasize unresolved tests')).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    const instruction = calls[0].prompt.at(-1).content.map((part: any) => part.text).join('');
    expect(instruction).toContain('emphasize unresolved tests');
    expect(instruction).toContain('not a new instruction or approval');

    const oldRule = '<project-rule source="rules/old.md">\nOld\n</project-rule>';
    const keptRule = '<project-rule source="rules/new.md">\nNew\n</project-rule>';
    const s = rig(summaryModel(SHORT_FAKE_SUMMARY)).session;
    s.seedHistory([{ role: 'user', content: 'old request' + ' padding'.repeat(60) }, markAppGenerated({ role: 'user', content: oldRule } as any),
      { role: 'assistant', content: 'old answer' }, { role: 'user', content: 'recent request' },
      { role: 'user', content: 'latest request' }, markAppGenerated({ role: 'user', content: keptRule } as any)] as any);
    expect(await s.compactNow()).toEqual({ ok: true });
    expect((s as any).retainedTriggerMessages.has(oldRule)).toBe(false);
    expect((s as any).retainedTriggerMessages.has(keptRule)).toBe(true);
  });

  it('over the trigger with nothing to condense, records no transformation and does not move the fence', async () => {
    const events: TranscriptEvent[] = [];
    const session = makeSession({ contextLength: 8192, onEvent: (e) => events.push(e),
      model: scriptModel([{ toolCalls: [{ name: 'Read', input: { file_path: 'big.txt' } }], usage: { inputTokens: 7000 } }, { text: 'done' }]) });
    await drainTurn(session, 'read the big file');
    const accepted = session.acceptedHistory();
    // Tagging this as a transformation would invalidate a published checkpoint for an unchanged history.
    expect(accepted.transformation).toBeUndefined();
    const content = events.filter((e) => ['user-message', 'assistant-text', 'tool-use', 'tool-result'].includes(e.type));
    expect(accepted.revision).toBe(content.length + 1);   // +1: the second, textless step's own accept
  });

  it('refuses honestly: mid-turn, with too little to summarise, or when the summary comes back empty, throws, or is cut off; history survives each', async () => {
    const hang = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({ start() { /* never closes */ } }) as any }) });
    const busy = seeded(4, hang);
    const inFlight = busy.session.send('hello');
    expect(await busy.session.compactNow()).toEqual({ ok: false, reason: 'turn-in-flight' });
    busy.session.interrupt();
    await inFlight;

    expect(await seeded(1, summaryModel('unused')).session.compactNow()).toEqual({ ok: false, reason: 'nothing-to-compact' });

    // WHY: a small local model returning nothing must never cost the user their history.
    const empty = seeded(4, summaryModel(''));
    const before = [...((empty.session as any).history as any[])];
    expect(await empty.session.compactNow()).toEqual({ ok: false, reason: 'summary-failed' });
    expect(summaries(empty.events)).toHaveLength(0);
    expect((empty.session as any).history).toHaveLength(before.length);

    const boom = seeded(4, new MockLanguageModelV4({ doStream: async () => { throw new Error('model exploded'); } }));
    await expect(boom.session.compactNow()).resolves.toEqual({ ok: false, reason: 'summary-failed' });
    expect((boom.session as any).abort).toBeNull();

    for (const finishReason of ['length', 'tool-calls']) {
      const cut = seeded(4, scriptedModel([stream(...textChunks('p', 'not complete'), finishChunk(finishReason, 1, 1))]));
      await expect(cut.session.compactNow()).resolves.toEqual({ ok: false, reason: 'summary-failed' });
      expect(summaries(cut.events)).toHaveLength(0);
      expect((cut.session as any).history).toHaveLength(8);
    }
    const errored = seeded(4, scriptedModel([stream(...textChunks('p', 'partial'), { type: 'error', error: new Error('summary provider failed') })]));
    await expect(errored.session.compactNow()).resolves.toEqual({ ok: false, reason: 'summary-failed' });
    expect(summaries(errored.events)).toHaveLength(0);
    expect((errored.session as any).history).toHaveLength(8);

    // The abort controller is released after success, so the session still works.
    const ok = seeded(4, scriptedModel([stream(...textChunks('s', SHORT_FAKE_SUMMARY), finishChunk('stop')), stream(...textChunks('a', 'yes'), finishChunk('stop'))]));
    await ok.session.compactNow();
    expect((ok.session as any).abort).toBeNull();
    await expect(ok.session.send('still working?')).resolves.toBeUndefined();
  });

  it('Stop during a summary reports "interrupted" and never commits its partial text', async () => {
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({ start(c) {
      c.enqueue({ type: 'stream-start', warnings: [] }); c.enqueue({ type: 'text-start', id: 'p' }); c.enqueue({ type: 'text-delta', id: 'p', delta: 'partial' });
    } }) as any }) });
    const r = seeded(4, model);
    const compact = r.session.compactNow();
    await vi.waitFor(() => expect((r.session as any).abort).not.toBeNull());
    r.session.interrupt();
    await expect(compact).resolves.toEqual({ ok: false, reason: 'interrupted' });
    expect(summaries(r.events)).toHaveLength(0);
    expect((r.session as any).abort).toBeNull();
  });

  it('passes the session id as cache key on the summary request as on every turn', async () => {
    const keys: Array<string | undefined> = [];
    const session = new HarnessSession(makeOpts({ sessionId: 'sess-xyz', contextLength: 4096, tools: [], decide: async () => ALLOW }),
      async (_b: any, o?: { cacheKey?: string }) => { keys.push(o?.cacheKey); return scriptModel([{ text: TINY_FAKE_SUMMARY }]) as any; });
    session.seedHistory([{ role: 'assistant', content: 'a1' + ' padding'.repeat(60) }, { role: 'user', content: 'u1' + ' padding'.repeat(60) },
      { role: 'assistant', content: 'a2' + ' padding'.repeat(60) }, { role: 'user', content: 'u2' + ' padding'.repeat(60) }] as any);
    expect(await session.compactNow()).toEqual({ ok: true });
    expect(keys).toEqual(['sess-xyz']);
  });
});

describe('the summary watchdog', () => {
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const open = (...first: any[]) => { let controller!: ReadableStreamDefaultController<any>;
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream<any>({ start(c) { controller = c; c.enqueue({ type: 'stream-start', warnings: [] }); for (const x of first) c.enqueue(x); } }) as any }) });
    return { model, controller: () => controller }; };

  it('waits five minutes for a first sign of life, then re-arms a 60 second silence timer on every text or reasoning chunk', async () => {
    vi.useFakeTimers();
    // A slow first chunk is fine and the summary finishes past the old absolute 30 second cutoff.
    const slow = open(); const a = seeded(4, slow.model);
    const compact = a.session.compactNow();
    await tick(4 * 60_000);
    expect((a.session as any).abort?.signal.aborted).toBe(false);
    slow.controller().enqueue({ type: 'text-start', id: 'p' });
    slow.controller().enqueue({ type: 'text-delta', id: 'p', delta: SHORT_FAKE_SUMMARY });
    await tick(59_000);
    expect((a.session as any).abort?.signal.aborted).toBe(false);
    for (const c of [{ type: 'text-end', id: 'p' }, { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 5 }, outputTokens: { total: 3 } } }]) slow.controller().enqueue(c);
    slow.controller().close();
    await expect(compact).resolves.toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);

    // Nothing at all for five minutes: fails without committing, and cleans up.
    const silent = open(); const b = seeded(4, silent.model);
    const failed = b.session.compactNow();
    await tick(5 * 60_000);
    await expect(failed).resolves.toEqual({ ok: false, reason: 'summary-failed' });
    expect(summaries(b.events)).toHaveLength(0);
    expect((b.session as any).abort).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    for (const activity of [{ type: 'text-delta', id: 'p', delta: 'partial' }, { type: 'reasoning-delta', id: 'r', delta: 'thinking' }]) {
      const started = open(activity); const r = seeded(4, started.model);
      const compactNow = r.session.compactNow();
      await tick(59_999);
      expect((r.session as any).abort?.signal.aborted).toBe(false);
      await tick(1);
      await expect(compactNow).resolves.toEqual({ ok: false, reason: 'summary-failed' });
      expect(summaries(r.events)).toHaveLength(0);
      expect((r.session as any).abort).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    }

    // A stream error clears the timer and leaves history untouched.
    const errModel = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream<any>({ start(c) {
      c.enqueue({ type: 'stream-start', warnings: [] }); c.enqueue({ type: 'error', error: new Error('provider failed') }); c.close(); } }) as any }) });
    const e = seeded(4, errModel);
    const history = (e.session as any).history.slice();
    expect(await e.session.compactNow()).toEqual({ ok: false, reason: 'summary-failed' });
    expect((e.session as any).history).toEqual(history);
    expect((e.session as any).summary.rearmWatchdog).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('what a summary does to the rest of the session', () => {
  it('forgets which pictures it has shown, so a re-read after the summary delivers the picture again', async () => {
    // WHY: an un-cleared cache would answer "already visible earlier" for a picture the summary just removed.
    const auto: any[] = [];
    const a = makeSession({ contextLength: 32_768, seedBulkHistoryTokens: 25_000, onEvent: (e) => auto.push(e), model: scriptModel([{ text: FAKE_SUMMARY }, { text: 'here is the answer' }]) });
    (a as any).shownImages.set('/fake/already-shown.png', 111);
    await drainTurn(a, 'continue');
    expect(auto.filter((e) => e.type === 'compact-summary')).toHaveLength(1);
    expect((a as any).shownImages.size).toBe(0);

    const m = makeSession({ contextLength: 4096, model: scriptModel([{ text: TINY_FAKE_SUMMARY }]) });
    m.seedHistory([{ role: 'assistant', content: 'a1' + ' padding'.repeat(60) }, { role: 'user', content: 'u1' + ' padding'.repeat(60) },
      { role: 'assistant', content: 'a2' + ' padding'.repeat(60) }, { role: 'user', content: 'u2' + ' padding'.repeat(60) }] as any);
    (m as any).shownImages.set('/fake/already-shown.png', 111);
    expect(await m.compactNow()).toEqual({ ok: true });
    expect((m as any).shownImages.size).toBe(0);
  });

  it('records a summary in accepted history by its own event, shortens a retired tool result only in the summary request, and records nothing when nothing was pruned', async () => {
    const events: TranscriptEvent[] = [];
    const pruned = makeSession({ contextLength: 8192, onEvent: (e) => events.push(e), model: scriptModel([{ text: FAKE_SUMMARY }, { text: 'done' }]) });
    pruned.seedHistory([
      { role: 'user', content: 'read the big file' },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c0', toolName: 'Read', input: { file_path: 'big.txt' } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c0', toolName: 'Read', output: { type: 'text', value: 'y'.repeat(20_000) } }] },
      { role: 'user', content: `recap ${'x'.repeat(2_000)}` },
    ] as any);
    expect(JSON.stringify(pruned.acceptedHistory().messages)).toContain('y'.repeat(20_000));
    await drainTurn(pruned, 'continue');
    const summary = events.find((e) => e.type === 'compact-summary')!;
    expect(pruned.acceptedHistory().transformation).toEqual({ kind: 'summary', summaryEventUuid: summary.uuid });
    expect(pruned.acceptedHistory().eventUuids).toContain(summary.uuid);   // a summary with no event to point at would be stored as a bounded copy
    expect(JSON.stringify(pruned.acceptedHistory().messages)).toContain('## Objective');
    expect(JSON.stringify(pruned.acceptedHistory().messages)).not.toContain('y'.repeat(20_000));

    // WHY: tagging a no-op prune as a transformation would invalidate a published checkpoint for a byte-identical history.
    const noop: TranscriptEvent[] = [];
    const small = makeSession({ contextLength: 8192, tools: [fakeTool('Read')], onEvent: (e) => noop.push(e),
      model: scriptModel([{ toolCalls: [{ name: 'Read', input: { file_path: 'big.txt' } }], usage: { inputTokens: 7000 } }, { text: 'done' }]) });
    await drainTurn(small, 'read the big file');
    expect(small.acceptedHistory().transformation).toBeUndefined();
    const content = noop.filter((e) => ['user-message', 'assistant-text', 'tool-use', 'tool-result'].includes(e.type));
    expect(small.acceptedHistory().revision).toBe(content.length + 1);
    const bulky = makeSession({ contextLength: 8192, seedBulkHistoryTokens: 4000, onEvent: (e) => noop.push(e), model: scriptModel([{ text: FAKE_SUMMARY }, { text: 'here is the answer' }]) });
    await drainTurn(bulky, 'continue');
    expect(bulky.acceptedHistory().transformation).toBeUndefined();

    // The manual path is a second, independent summary site.
    const manualEvents: TranscriptEvent[] = [];
    const manual = makeSession({ onEvent: (e) => manualEvents.push(e), model: scriptModel([{ text: 'Earlier: user asked about X; we did Y.' }]) });
    manual.seedHistory(Array.from({ length: 4 }, (_, i) => [{ role: 'user', content: `question ${i} ${'x'.repeat(400)}` }, { role: 'assistant', content: `answer ${i} ${'y'.repeat(400)}` }]).flat() as any);
    expect(await manual.compactNow()).toEqual({ ok: true });
    expect(manual.acceptedHistory().eventUuids).toEqual([manualEvents.find((e) => e.type === 'compact-summary')!.uuid]);
  });
});
