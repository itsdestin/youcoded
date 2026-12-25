// A provider that goes quiet: the streaming watchdog (warn, auto-retry once, or park the turn for the person), the
// separate and much longer wait for a first token while a prompt is read, and the rule that only one layer retries a
// failed local load. Everything runs through the real HarnessSession over scripted streams on FAKE timers, so the
// minutes the watchdogs wait cost nothing and the order of events is exact.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { APICallError } from '@ai-sdk/provider';
import { HarnessSession } from '../src/main/harness/harness-session';
import { StreamStallError, prefillBudgetMs } from '../src/main/harness/step-stream';
import { resolveProfile } from '../src/main/harness/capability-profile';
import { looseData, type TranscriptEvent, type EventOf } from '../src/shared/types';
import { textChunks, finishChunk, stream } from './helpers/scripted-model';
import { makeOpts } from './helpers/harness-fakes';
import { collect, typesOf, hangingStream, completingStream, modelFromStreams, wakeableStream } from './helpers/harness-turn';

const WARN_MS = 1_000;
const COUNTDOWN_MS = 1_000;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const stallWarnings = (events: TranscriptEvent[]) => events.filter((e): e is EventOf<'assistant-thinking'> => e.type === 'assistant-thinking' && !!e.data.stallWarning);
const stalledCards = (events: TranscriptEvent[]) => events.filter((e): e is EventOf<'assistant-thinking'> => e.type === 'assistant-thinking' && e.data.stalled === true);
const isStalled = (e: TranscriptEvent) => e.type === 'assistant-thinking' && e.data.stalled === true;

function newSession(makers: Array<() => ReadableStream>, over: Parameters<typeof makeOpts>[0] = {}) {
  const session = new HarnessSession(makeOpts({ stallWarningMs: WARN_MS, stallCountdownMs: COUNTDOWN_MS, ...over }), async () => modelFromStreams(makers) as any);
  return { session, events: collect(session) };
}
/** Moves the fake clock forward until `done()` holds; fails (rather than hanging) if it never does. */
async function advanceUntil(done: () => boolean, stepMs = 250, maxSteps = 2_000) {
  for (let i = 0; i < maxSteps && !done(); i++) await vi.advanceTimersByTimeAsync(stepMs);
  expect(done(), 'the clock ran out before the expected thing happened').toBe(true);
}
/** Runs a turn that is expected to END on its own (a parked turn never settles). */
async function drive(turn: Promise<unknown>, stepMs = 250) {
  let settled = false;
  void turn.then(() => { settled = true; }, () => { settled = true; });
  await advanceUntil(() => settled, stepMs);
}
const endedOrParked = async (events: TranscriptEvent[]) => {
  await advanceUntil(() => events.some((e) => e.type === 'session-error') || events.some(isStalled));
  return events.some(isStalled) ? 'parked' : 'session-error';
};

describe('the streaming watchdog', () => {
  it('warns on a silent stream, retries once on its own, and ends in an error only when the retry stalls too', async () => {
    const { session, events } = newSession([() => hangingStream(), () => completingStream(...textChunks('a', 'recovered'), finishChunk('stop'))]);
    await drive(session.send('go'));
    expect(stallWarnings(events)).toHaveLength(1);
    expect(stallWarnings(events)[0].data.stallWarning).toEqual({ retryInMs: COUNTDOWN_MS, willRetry: true });
    expect(looseData(events.find((e) => e.type === 'assistant-text')!).text).toBe('recovered');
    expect(typesOf(events)).toContain('turn-complete');
    expect(typesOf(events)).not.toContain('session-error');

    // Both attempts stall with nothing ever streamed: a second warning promising nothing, one error, no parking, no completion.
    const both = newSession([() => hangingStream(), () => hangingStream(), () => hangingStream()]);
    void both.session.send('go');
    expect(await endedOrParked(both.events)).toBe('session-error');
    expect(stallWarnings(both.events).map((e) => e.data.stallWarning!.willRetry)).toEqual([true, false]);
    expect(both.events.filter((e) => e.type === 'session-error')).toHaveLength(1);
    expect(both.events.find((e) => e.type === 'session-error')!.data).toMatchObject({ errorKind: 'unknown', errorCode: 'no-answer' });
    expect(stalledCards(both.events)).toHaveLength(0);
    expect(typesOf(both.events)).not.toContain('turn-complete');
    // WHY: nothing streamed means the model never began; the "stopped responding" wording would send people hunting a provider fault when it is usually a long prompt.
    expect(both.events.find((e) => e.type === 'session-error')!.data.text).not.toBe(new StreamStallError(75_000, 'streaming').message);
    expect(new StreamStallError(75_000, 'streaming').message).not.toBe(new StreamStallError(600_000, 'prefill', 25_000).message);
    expect(new StreamStallError(600_000, 'prefill', 25_000).message).toMatch(/25,000/);
    // WHY: a long first wait is not the local engine's fault alone, so the advice names a shorter message, never a tool.
    expect(new StreamStallError(600_000, 'prefill', 25_000).message).toMatch(/shorter one/);
    expect(new StreamStallError(600_000, 'prefill', 25_000).message).not.toMatch(/Grep|Local models/);
    expect(new StreamStallError(75_000, 'streaming').message).toMatch(/\b75\b/);
  });

  it('parks a turn that stalls after output began, never parks a helper session, and never trips on a stream that keeps emitting', async () => {
    const stalling = () => hangingStream(...textChunks('a', 'partial answer'));
    const root = newSession([stalling]);
    const sent = root.session.send('go');
    await advanceUntil(() => root.events.some(isStalled));
    expect(root.events.find((e): e is EventOf<'assistant-text'> => e.type === 'assistant-text')?.data.text).toBe('partial answer');
    expect(stallWarnings(root.events)).toHaveLength(1);
    expect(stallWarnings(root.events)[0].data.stallWarning!.willRetry).toBe(false);
    expect(stalledCards(root.events)).toHaveLength(1);
    // The card counts from the last words, so it is told how long that has been.
    expect(stalledCards(root.events)[0].data.silentMs).toBeGreaterThanOrEqual(WARN_MS);
    expect(typesOf(root.events)).not.toContain('session-error');
    expect(typesOf(root.events)).not.toContain('turn-complete');
    root.session.interrupt();   // only the person ends it
    await sent;
    expect(typesOf(root.events)).toContain('user-interrupt');

    // WHY: a parked helper shows the user nothing while the parent's Task call waits forever, so the same stall must END its turn.
    const child = newSession([stalling], { isSpecialistChild: true });
    void child.session.send('go');
    expect(await endedOrParked(child.events)).toBe('session-error');
    expect(stalledCards(child.events)).toHaveLength(0);
    expect(child.events.filter((e) => e.type === 'session-error')).toHaveLength(1);

    // Chunks arriving slowly but steadily re-arm the watchdog every time.
    const slow = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunkDelayInMs: 400,
      chunks: stream(...textChunks('a', 'one'), ...textChunks('b', 'two'), finishChunk('stop')) }) }) });
    const steady = new HarnessSession(makeOpts({ stallWarningMs: WARN_MS, stallCountdownMs: COUNTDOWN_MS }), async () => slow as any);
    const events = collect(steady);
    await drive(steady.send('go'), 100);
    expect(stallWarnings(events)).toHaveLength(0);
    expect(typesOf(events)).toContain('turn-complete');
    expect(typesOf(events)).not.toContain('session-error');
  });

  it('lets a late chunk un-park the turn, and then ignores a stale Retry', async () => {
    const w = wakeableStream(...textChunks('a', 'half '));
    const { session, events } = newSession([w.make]);
    const sent = session.send('go');
    await advanceUntil(() => events.some(isStalled));
    for (const c of stream(...textChunks('b', 'a sentence'))) w.controller().enqueue(c);
    await advanceUntil(() => events.some((e) => e.type === 'assistant-text' && e.data.text === 'a sentence'));
    // WHY: a stale Retry click would otherwise tear down a stream that is producing good text.
    expect(session.retryStalledStep()).toBe(false);
    expect(events.find((e) => e.type === 'assistant-thinking' && e.data.dropPart)).toBeUndefined();
    w.controller().enqueue(finishChunk('stop'));
    w.controller().close();
    await sent;
    expect(typesOf(events)).toContain('turn-complete');
    expect(typesOf(events)).not.toContain('session-error');
    // The clearing heartbeat followed the card.
    const cardIdx = events.findIndex(isStalled);
    expect(events.slice(cardIdx + 1).some((e) => e.type === 'assistant-thinking' && !e.data.stalled && !e.data.stallWarning && !e.data.text)).toBe(true);
  });

  it('Retry replaces the abandoned text only once the re-run writes; until then it stays on screen and in the model\'s memory', async () => {
    const ok = newSession([() => hangingStream(...textChunks('a', 'Now I will dispatch')), () => completingStream(...textChunks('a', 'recovered'), finishChunk('stop'))]);
    const sent = ok.session.send('go');
    await advanceUntil(() => ok.events.some(isStalled));
    expect(ok.session.retryStalledStep()).toBe(true);
    await drive(sent);
    const drop = ok.events.find((e): e is EventOf<'assistant-thinking'> => e.type === 'assistant-thinking' && !!e.data.dropPart)!;
    expect(drop.data.dropPart!.partIds).toContain('a');
    // The drop must precede the retry's first text, or the renderer would erase the new answer.
    expect(ok.events.indexOf(drop)).toBeLessThan(ok.events.findIndex((e) => e.type === 'assistant-text' && e.data.text === 'recovered'));
    expect(typesOf(ok.events)).toContain('turn-complete');
    expect(typesOf(ok.events)).not.toContain('session-error');

    // A re-run that fails before writing anything keeps the old sentence.
    const err = newSession([() => hangingStream(...textChunks('a', 'Now I will dispatch')), () => completingStream({ type: 'error', error: new Error('upstream 502 from the provider') })]);
    const sent2 = err.session.send('go');
    await advanceUntil(() => err.events.some(isStalled));
    expect(err.session.retryStalledStep()).toBe(true);
    await drive(sent2);
    expect(typesOf(err.events)).toContain('session-error');
    const remembered = ((err.session as any).history as any[]).filter((m) => m.role === 'assistant').map((m) => JSON.stringify(m.content)).join('\n');
    expect(remembered).toContain('Now I will dispatch');
    expect(err.events.find((e) => e.type === 'assistant-thinking' && e.data.dropPart)).toBeUndefined();

    // Nothing parked: a no-op.
    const fine = newSession([() => completingStream(...textChunks('a', 'fine'), finishChunk('stop'))]);
    await drive(fine.session.send('go'));
    expect(fine.session.retryStalledStep()).toBe(false);

    // Once the person has seen the card, a retried step can no longer end the turn by itself.
    const again = newSession([() => hangingStream(...textChunks('a', 'first try')), () => hangingStream()], { prefillWarningMs: WARN_MS });
    const sent3 = again.session.send('go');
    await advanceUntil(() => again.events.some(isStalled));
    again.session.retryStalledStep();
    await advanceUntil(() => stalledCards(again.events).length >= 2);
    expect(typesOf(again.events)).not.toContain('session-error');
    again.session.interrupt();
    await sent3;
    expect(again.events.find((e) => e.type === 'assistant-thinking' && e.data.dropPart)).toBeUndefined();

    // Stop before the re-run writes anything: the old text stays.
    const stopped = newSession([() => hangingStream(...textChunks('a', 'Six sections so far')), () => hangingStream()]);
    const sent4 = stopped.session.send('go');
    await advanceUntil(() => stopped.events.some(isStalled));
    expect(stopped.session.retryStalledStep()).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    stopped.session.interrupt();
    await sent4;
    expect(typesOf(stopped.events)).toContain('user-interrupt');
    expect(stopped.events.find((e) => e.type === 'assistant-thinking' && e.data.dropPart)).toBeUndefined();
    expect(JSON.stringify((stopped.session as any).history)).toContain('Six sections so far');
    expect(JSON.stringify(stopped.session.acceptedHistory())).toContain('Six sections so far');
  });
});

describe('waiting for the first token while a prompt is read', () => {
  it('budgets minutes for a big prompt, with a floor for a model load, a cap, and no shrinking on garbage', () => {
    expect(prefillBudgetMs(25_000)).toBeGreaterThan(10 * 60_000);   // the ROADMAP-sized prompt that once died at 75 seconds
    expect(prefillBudgetMs(0)).toBe(240_000);                       // a large model load is silent and precedes the prefill
    expect(prefillBudgetMs(500)).toBeLessThan(5 * 60_000);
    expect(prefillBudgetMs(10_000_000)).toBe(15 * 60_000);          // a genuinely hung server still surfaces
    const budgets = [0, 1_000, 10_000, 50_000].map(prefillBudgetMs);
    for (let i = 1; i < budgets.length; i++) expect(budgets[i]).toBeGreaterThanOrEqual(budgets[i - 1]);
    expect(prefillBudgetMs(-5_000)).toBe(240_000);
  });

  it('lets a slow first token finish, announcing prompt processing only for a big prompt on a local model', async () => {
    const LOCAL = resolveProfile({ providerType: 'local-engine', modelId: 'Qwen3.6-35B-A3B', contextLength: 131_072 });
    const CLOUD = resolveProfile({ providerType: 'openrouter', modelId: 'anthropic/claude-sonnet-5', contextLength: null });
    // The provider sends nothing at all for longer than the prefill warning, then answers.
    const late = () => { let c!: ReadableStreamDefaultController<any>; return { make: () => new ReadableStream({ start(x) { c = x; } }), answer: () => {
      for (const part of [{ type: 'stream-start', warnings: [] }, ...stream(...textChunks('p1', 'hi'), finishChunk('stop', 1, 1))]) c.enqueue(part); c.close(); } }; };
    const run = async (over: Parameters<typeof makeOpts>[0]) => {
      const s = late();
      const session = new HarnessSession(makeOpts({ prefillWarningMs: 2_000, stallWarningMs: 5_000, stallCountdownMs: 5_000, retryDelays: [], ...over }), async () => modelFromStreams([s.make]) as any);
      const events = collect(session);
      const sent = session.send('summarize roadmap');
      await vi.advanceTimersByTimeAsync(2_500);
      const announced = events.find((e) => (e.data as any)?.promptProcessing);
      s.answer();
      await sent;
      expect(events.some((e) => e.type === 'session-error')).toBe(false);
      expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
      return announced;
    };
    const local = await run({ profile: LOCAL, systemPrompt: 'S'.repeat(20_000) });
    expect(local).toBeTruthy();
    expect((local!.data as any).promptProcessing.promptTokens).toBeGreaterThan(0);
    // WHY: a hosted model's first token takes seconds, so announcing it there was noise and a half-truth.
    expect(await run({ profile: CLOUD, systemPrompt: 'S'.repeat(20_000) })).toBeUndefined();
    expect(await run({ profile: LOCAL })).toBeUndefined();   // a small prompt keeps the frozen event sequence
  });
});

describe('who retries a failed request', () => {
  it('leaves every provider\'s failure to the harness\'s own ladder: the SDK retries none of them', async () => {
    // WHY: SDK retries ignore Retry-After and multiply requests; on this computer they also reload the model.
    const failing = () => { const calls = { n: 0 };
      const model = new MockLanguageModelV4({ doStream: async () => { calls.n++; throw new APICallError({ message: 'load failed', url: 'http://127.0.0.1:1/v1/chat/completions', requestBodyValues: {}, statusCode: 500, isRetryable: true }); } });
      return { model, calls }; };
    const attempt = async (providerType: Parameters<typeof resolveProfile>[0]['providerType']) => {
      const f = failing();
      const profile = resolveProfile({ providerType, modelId: 'm', contextLength: null });
      const session = new HarnessSession(makeOpts({ profile, retryDelays: [] }), async () => f.model as any);
      const events = collect(session);
      await drive(session.send('go'), 500);
      expect(events.some((e) => e.type === 'session-error')).toBe(true);
      return f.calls.n;
    };
    expect(await attempt('local-engine')).toBe(1);
    expect(await attempt('openrouter')).toBe(1);
  });
});

// A step's abort listener on the turn's shared AbortSignal must be removed when the step ends, otherwise a long tool
// loop piles up listeners (Node warns after 10).
describe('per-step abort listener cleanup', () => {
  it('leaves no abort listeners behind on the turn signal after stall-retry steps', async () => {
    const live = new Map<AbortSignal, Set<unknown>>();
    const add = AbortSignal.prototype.addEventListener;
    const remove = AbortSignal.prototype.removeEventListener;
    AbortSignal.prototype.addEventListener = function (this: AbortSignal, type: string, l: any, o?: any) {
      if (type === 'abort') (live.get(this) ?? live.set(this, new Set()).get(this)!).add(l);
      return (add as any).call(this, type, l, o);
    } as any;
    AbortSignal.prototype.removeEventListener = function (this: AbortSignal, type: string, l: any, o?: any) {
      if (type === 'abort') live.get(this)?.delete(l);
      return (remove as any).call(this, type, l, o);
    } as any;
    try {
      const { session } = newSession([() => hangingStream(), () => completingStream(...textChunks('a', 'recovered'), finishChunk('stop'))]);
      await drive(session.send('go'));
      // The AI SDK keeps its own step-timeout listener on a stream it never got to finish; that is not ours, so only
      // count listeners that are not the SDK's.
      const leftover = [...live.values()].flatMap((set) => [...set]).filter((l) => !String(l).includes('cleanupStepTimeouts')).length;
      expect(leftover).toBe(0);
    } finally {
      AbortSignal.prototype.addEventListener = add;
      AbortSignal.prototype.removeEventListener = remove;
    }
  });
});
