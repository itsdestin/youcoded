// Streaming inactivity watchdog: a provider can hold the socket open and send
// nothing (keep-alive pings, a half-open connection), with no error. It warns,
// then retries once if nothing had streamed, else parks or errors. Shortened
// timings with REAL timers, so no fake-timer juggling against live stream reads.
import { describe, it, expect, vi } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { HarnessSession, type HarnessSessionOpts } from '../src/main/harness/harness-session';
import { StreamStallError } from '../src/main/harness/step-stream';
import type { HarnessManifest } from '../src/shared/harness-manifest';
import { looseData, type TranscriptEvent, type EventOf } from '../src/shared/types';
import { textChunks, finishChunk, stream } from './helpers/scripted-model';

// A raw V4 stream that emits the given chunks then DELIBERATELY never closes —
// the provider-went-silent case the watchdog exists for.
function hangingStream(...chunks: any[]) {
  return new ReadableStream({
    start(controller) {
      for (const c of [{ type: 'stream-start', warnings: [] }, ...chunks]) controller.enqueue(c);
      // no controller.close() — hang until the reader is cancelled.
    },
  });
}
// A normal completing stream from raw chunks.
function completingStream(...chunks: any[]) {
  return simulateReadableStream({ chunks: stream(...chunks) });
}
// A model that returns a DIFFERENT stream per doStream call (one per attempt).
function modelFromStreams(makers: Array<() => ReadableStream>) {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const mk = makers[Math.min(call, makers.length - 1)];
      call++;
      return { stream: mk() };
    },
  });
}

// Deliberately generous: nothing asserts wall-clock, only event order and count.
// Tight budgets flake (Windows timer ticks are ~15ms; a loaded machine can delay
// the retry's first chunk by hundreds of ms). Do NOT tighten.
const STALL_MS = 750;
// For "keeps emitting": the 4ms chunk spacing must stay far below this window even
// when a loaded machine pauses. It only costs time on failure.
const STREAMING_WINDOW_MS = 2000;

// The both-attempts-stall case spends seconds of real time, too close to vitest's
// default timeout; only the watchdog constants should govern outcomes.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const HARNESS: HarnessManifest = {
  schema: 1, id: 'agent', name: 'Agent', systemPrompt: 'sys', tools: [],
  permissionPolicy: 'ask', limits: { maxTokens: 256 },
};
function makeOpts(over: Partial<HarnessSessionOpts>): HarnessSessionOpts {
  return {
    sessionId: 's-1', cwd: 'C:/x', harness: HARNESS,
    binding: { providerId: 'openrouter', modelId: 'm' },
    retryDelays: [1, 1, 1],
    // Real timers (see the file header) with a budget that machine load cannot
    // close — see STALL_MS.
    stallWarningMs: STALL_MS, stallCountdownMs: STALL_MS,
    ...over,
  } as HarnessSessionOpts;
}
function collect(session: HarnessSession): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
  return events;
}
const types = (events: TranscriptEvent[]) => events.map((e) => e.type);
const stallWarnings = (events: TranscriptEvent[]) =>
  events.filter((e): e is EventOf<'assistant-thinking'> => e.type === 'assistant-thinking' && !!e.data.stallWarning);
const stalledCards = (events: TranscriptEvent[]) =>
  events.filter((e): e is EventOf<'assistant-thinking'> => e.type === 'assistant-thinking' && e.data.stalled === true);

// A parked turn's send() promise stays pending BY DESIGN — that is the whole
// feature. Poll the collected events instead of awaiting send(), then end the
// turn explicitly so the promise settles and the test can finish.
async function waitForEvent(
  events: TranscriptEvent[],
  pred: (e: TranscriptEvent) => boolean,
  timeoutMs = 30_000,
): Promise<TranscriptEvent> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = events.find(pred);
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error('timed out waiting for event');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('HarnessSession — streaming inactivity watchdog', () => {
  it('silent stall with nothing streamed: warns (willRetry) then AUTO-RETRIES and completes', async () => {
    const model = modelFromStreams([
      () => hangingStream(),                                           // attempt 0: stalls silently
      () => completingStream(...textChunks('a', 'recovered'), finishChunk('stop')), // retry: succeeds
    ]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');

    // A stall warning was surfaced, promising a retry.
    const warns = stallWarnings(events);
    expect(warns).toHaveLength(1);
    expect(warns[0].data.stallWarning).toEqual({ retryInMs: STALL_MS, willRetry: true });
    // The retry produced the real answer and the turn completed normally.
    const text = events.find((e) => e.type === 'assistant-text');
    expect(text && looseData(text).text).toBe('recovered');
    expect(types(events)).toContain('turn-complete');
    expect(types(events)).not.toContain('session-error');
  });

  it('stall on BOTH the first attempt and the retry: second warning is non-retry, ends in session-error', async () => {
    const model = modelFromStreams([() => hangingStream(), () => hangingStream(), () => hangingStream()]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');

    const warns = stallWarnings(events);
    expect(warns).toHaveLength(2);
    expect(warns[0].data.stallWarning!.willRetry).toBe(true);   // first: retry promised
    expect(warns[1].data.stallWarning!.willRetry).toBe(false);  // retry also stalled: no more retries
    const errs = events.filter((e) => e.type === 'session-error');
    expect(errs).toHaveLength(1);
    // No part ever arrived, so the model never began: it must not be reported as
    // having stopped.
    expect(errs[0].data.text).toMatch(/didn't begin responding/i);
    expect(errs[0].data.text).not.toMatch(/stopped responding/i);
    // Its own card (no Report bug), and never re-run by the retry ladder.
    expect(errs[0].data).toMatchObject({ errorKind: 'unknown', errorCode: 'no-answer' });
    expect(types(events)).not.toContain('turn-complete');
  });

  it('a stall with NOTHING ever streamed still ENDS the turn — Clock 1 is out of scope', async () => {
    // Parking applies only after something arrived. With no byte at all, the turn
    // must still END with the "didn't begin responding" error.
    const model = modelFromStreams([() => hangingStream(), () => hangingStream()]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    // Never await send() bare: a wrongly parked turn stays pending forever. The
    // bounded race fails fast with the real cause; keep it.
    void session.send('go');
    const outcome = await Promise.race([
      waitForEvent(events, (e) => e.type === 'session-error', 5_000).then(() => 'session-error' as const),
      waitForEvent(events, (e) => e.type === 'assistant-thinking' && e.data.stalled === true, 5_000).then(() => 'parked' as const),
    ]);
    expect(outcome, 'expected the turn to end, but it parked').toBe('session-error');

    expect(types(events)).toContain('session-error');
    expect(stalledCards(events)).toHaveLength(0);
  });

  it('a stall AFTER output has started still says the model STOPPED responding', () => {
    // Once parts have flowed, the wording must say it stopped. Asserted on the
    // error class; driving a real mid-stream stall would hang the test.
    const err = new StreamStallError(75_000, 'streaming');
    expect(err.message).toMatch(/stopped responding/i);
    expect(err.message).not.toMatch(/didn't begin responding/i);
  });

  it('stall AFTER content already streamed: PARKS the turn instead of erroring', async () => {
    // Silence after output raises the stalled card; the turn stays alive.
    const model = modelFromStreams([() => hangingStream(...textChunks('a', 'partial answer'))]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    const sent = session.send('go');

    await waitForEvent(events, (e) => e.type === 'assistant-thinking' && e.data.stalled === true);
    // The partial text is still on screen, the warning did NOT promise a retry,
    // and NOTHING has ended the turn.
    expect(events.find((e): e is EventOf<'assistant-text'> => e.type === 'assistant-text')?.data.text).toBe('partial answer');
    expect(stallWarnings(events)).toHaveLength(1);
    expect(stallWarnings(events)[0].data.stallWarning!.willRetry).toBe(false);
    expect(stalledCards(events)).toHaveLength(1);
    // The card counts from the last words, so it is told how long that has been.
    expect(stalledCards(events)[0].data.silentMs).toBeGreaterThanOrEqual(STALL_MS);
    expect(types(events)).not.toContain('session-error');
    expect(types(events)).not.toContain('turn-complete');

    // Only the user ends it.
    session.interrupt();
    await sent;
    expect(types(events)).toContain('user-interrupt');
  });

  it('a SPECIALIST CHILD never parks — the identical stall ends its turn instead', async () => {
    // A specialist child must not park: its heartbeats are hidden from the parent,
    // so there is no Retry or Stop and the parent's Task call would hang.
    const stalling = () => hangingStream(...textChunks('a', 'partial answer'));

    const childModel = modelFromStreams([stalling]);
    const child = new HarnessSession(makeOpts({ isSpecialistChild: true }), async () => childModel as any);
    const childEvents = collect(child);
    // Raced, because a regressed (parked) child never settles.
    void child.send('go');
    const outcome = await Promise.race([
      waitForEvent(childEvents, (e) => e.type === 'session-error', 5_000).then(() => 'session-error' as const),
      waitForEvent(childEvents, (e) => e.type === 'assistant-thinking' && e.data.stalled === true, 5_000)
        .then(() => 'parked' as const),
    ]);
    expect(outcome, 'expected the child to END its turn, but it parked').toBe('session-error');
    expect(stalledCards(childEvents)).toHaveLength(0);
    const errs = childEvents.filter((e) => e.type === 'session-error');
    expect(errs).toHaveLength(1);
    // Content DID stream before the silence, so this is the mid-stream wording.
    expect(errs[0].data.text).toMatch(/stopped responding/i);

    // The SAME stream in a ROOT session parks and stays alive.
    const rootModel = modelFromStreams([stalling]);
    const root = new HarnessSession(makeOpts({}), async () => rootModel as any);
    const rootEvents = collect(root);
    const sent = root.send('go');
    await waitForEvent(rootEvents, (e) => e.type === 'assistant-thinking' && e.data.stalled === true);
    expect(types(rootEvents)).not.toContain('session-error');
    root.interrupt();
    await sent;
  });

  it('a stream that keeps emitting (slower than the warn window) NEVER trips the watchdog', async () => {
    // Chunks spaced 4ms apart, warn window STREAMING_WINDOW_MS → the watchdog is re-armed on
    // every chunk and never fires. No stall warning, clean completion.
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunkDelayInMs: 4,
          chunks: stream(...textChunks('a', 'one'), ...textChunks('b', 'two'), finishChunk('stop')),
        }),
      }),
    });
    const session = new HarnessSession(makeOpts({ stallWarningMs: STREAMING_WINDOW_MS, stallCountdownMs: STREAMING_WINDOW_MS }), async () => model as any);
    const events = collect(session);
    await session.send('go');

    expect(stallWarnings(events)).toHaveLength(0);
    expect(types(events)).toContain('turn-complete');
    expect(types(events)).not.toContain('session-error');
  });

  it('a chunk arriving AFTER the card clears it and the turn completes normally', async () => {
    // A stream that emits, goes quiet past warn+countdown, then wakes up.
    let controller: ReadableStreamDefaultController<any>;
    const wakeable = new ReadableStream({
      start(c) {
        controller = c;
        for (const chunk of [{ type: 'stream-start', warnings: [] }, ...textChunks('a', 'half ')]) c.enqueue(chunk);
      },
    });
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: wakeable }) });
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    const sent = session.send('go');

    await waitForEvent(events, (e) => e.type === 'assistant-thinking' && e.data.stalled === true);
    // The provider wakes up on the SAME connection.
    for (const c of stream(...textChunks('a', 'a sentence'), finishChunk('stop'))) controller!.enqueue(c);
    controller!.close();

    await sent;
    expect(types(events)).toContain('turn-complete');
    expect(types(events)).not.toContain('session-error');
    // The clearing heartbeat (no stalled, no stallWarning) followed the card.
    const cardIdx = events.findIndex((e) => e.type === 'assistant-thinking' && e.data.stalled === true);
    const cleared = events.slice(cardIdx + 1).find(
      (e) => e.type === 'assistant-thinking' && !e.data.stalled && !e.data.stallWarning && !e.data.text,
    );
    expect(cleared).toBeDefined();
  });

  it('Retry replaces the abandoned text once the re-run writes, and completes', async () => {
    const model = modelFromStreams([
      () => hangingStream(...textChunks('a', 'Now I will dispatch')),          // stalls mid-sentence
      () => completingStream(...textChunks('a', 'recovered'), finishChunk('stop')),
    ]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    const sent = session.send('go');

    await waitForEvent(events, (e) => e.type === 'assistant-thinking' && e.data.stalled === true);
    expect(session.retryStalledStep()).toBe(true);
    await sent;

    // The abandoned part was explicitly dropped before the re-run...
    const drop = events.find((e): e is EventOf<'assistant-thinking'> => e.type === 'assistant-thinking' && !!e.data.dropPart);
    expect(drop).toBeDefined();
    expect(drop!.data.dropPart!.partIds).toContain('a');
    // ...and the drop came BEFORE the retry's first text, or the renderer would
    // erase the new answer instead of the old one.
    const dropIdx = events.indexOf(drop!);
    const recoveredIdx = events.findIndex((e) => e.type === 'assistant-text' && e.data.text === 'recovered');
    expect(dropIdx).toBeLessThan(recoveredIdx);
    expect(types(events)).toContain('turn-complete');
    expect(types(events)).not.toContain('session-error');
  });

  it("a Retry that fails before writing keeps the old sentence on screen and in the model's memory", async () => {
    const model = modelFromStreams([
      () => hangingStream(...textChunks('a', 'Now I will dispatch')), // stalls mid-sentence
      () => completingStream({ type: 'error', error: new Error('upstream 502 from the provider') }),
    ]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    const sent = session.send('go');

    await waitForEvent(events, (e) => e.type === 'assistant-thinking' && e.data.stalled === true);
    expect(session.retryStalledStep()).toBe(true);
    await sent;
    // The re-run failed, so the turn ended through send()'s catch — the one
    // place that pushes in-flight partial text into history.
    expect(types(events)).toContain('session-error');

    const history = (session as any).history as any[];
    const assistantText = history
      .filter((m) => m.role === 'assistant')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    expect(assistantText).toContain('Now I will dispatch');
    expect(events.find((e) => e.type === 'assistant-thinking' && e.data.dropPart)).toBeUndefined();
  });

  it('Retry then Stop before anything new is written keeps the old text', async () => {
    const model = modelFromStreams([
      () => hangingStream(...textChunks('a', 'Six sections so far')),
      () => hangingStream(),
    ]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    const sent = session.send('go');
    await waitForEvent(events, (e) => e.type === 'assistant-thinking' && e.data.stalled === true);
    expect(session.retryStalledStep()).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    session.interrupt();
    await sent;
    expect(types(events)).toContain('user-interrupt');
    expect(events.find((e) => e.type === 'assistant-thinking' && e.data.dropPart)).toBeUndefined();
    expect(JSON.stringify((session as any).history)).toContain('Six sections so far');
    expect(JSON.stringify(session.acceptedHistory())).toContain('Six sections so far');
  });

  it('Retry is a no-op when nothing is parked', async () => {
    const model = modelFromStreams([() => completingStream(...textChunks('a', 'fine'), finishChunk('stop'))]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    await session.send('go');
    expect(session.retryStalledStep()).toBe(false);
  });

  it('a retried step that stalls again PARKS again — it never dies on its own', async () => {
    // Once the user has seen the card, the step parks even on a first-byte wait.
    const model = modelFromStreams([
      () => hangingStream(...textChunks('a', 'first try')),
      () => hangingStream(),
    ]);
    const session = new HarnessSession(makeOpts({ prefillWarningMs: STALL_MS }), async () => model as any);
    const events = collect(session);
    const sent = session.send('go');

    await waitForEvent(events, (e) => e.type === 'assistant-thinking' && e.data.stalled === true);
    session.retryStalledStep();
    // Wait on the COUNT, or the first card would satisfy it.
    await waitForEvent(events, () => stalledCards(events).length >= 2);
    expect(stalledCards(events).length).toBeGreaterThanOrEqual(2);
    expect(types(events)).not.toContain('session-error');

    session.interrupt();
    await sent;

    // Neither attempt wrote anything new, so the first answer is never dropped.
    expect(events.find((e) => e.type === 'assistant-thinking' && e.data.dropPart)).toBeUndefined();
  });

  it('Retry is a no-op once a real chunk has un-parked the stream — it must not tear down a live stream', async () => {
    // A real chunk un-parks the turn and must disarm Retry, or a stale click kills
    // a stream that is producing good text.
    let controller: ReadableStreamDefaultController<any>;
    const wakeable = new ReadableStream({
      start(c) {
        controller = c;
        for (const chunk of [{ type: 'stream-start', warnings: [] }, ...textChunks('a', 'half ')]) c.enqueue(chunk);
      },
    });
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: wakeable }) });
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    const sent = session.send('go');

    await waitForEvent(events, (e) => e.type === 'assistant-thinking' && e.data.stalled === true);
    // The provider wakes up on the SAME connection — this un-parks the step and
    // resolveRetry should be cleared as part of that.
    for (const c of stream(...textChunks('a', 'a sentence'))) controller!.enqueue(c);
    await waitForEvent(events, (e) => e.type === 'assistant-text' && e.data.text === 'a sentence');

    // A Retry click landing NOW (after the resume) must be a no-op — the resumed
    // stream must not be torn down and its good text must not be erased.
    expect(session.retryStalledStep()).toBe(false);
    expect(events.find((e) => e.type === 'assistant-thinking' && e.data.dropPart)).toBeUndefined();

    controller!.enqueue(finishChunk('stop'));
    controller!.close();
    await sent;
    expect(types(events)).toContain('turn-complete');
    expect(types(events)).not.toContain('session-error');
  });
});

// A step's abort listener on the turn's shared AbortSignal must be removed when
// the step ends, otherwise a long tool loop piles up listeners (Node warns after 10).
describe('HarnessSession — per-step abort listener cleanup', () => {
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
      const model = modelFromStreams([
        () => hangingStream(),
        () => completingStream(...textChunks('a', 'recovered'), finishChunk('stop')),
      ]);
      const session = new HarnessSession(makeOpts({}), async () => model as any);
      await session.send('go');
      // The AI SDK keeps its own step-timeout listener on a stream it never got to finish;
      // that is not ours, so only count listeners that are not the SDK's.
      const leftover = [...live.values()].flatMap((set) => [...set])
        .filter((l) => !String(l).includes('cleanupStepTimeouts')).length;
      expect(leftover).toBe(0);
    } finally {
      AbortSignal.prototype.addEventListener = add;
      AbortSignal.prototype.removeEventListener = remove;
    }
  });
});
