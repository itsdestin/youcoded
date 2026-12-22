// The context gauge measures the window's OCCUPANCY, which turn-complete must carry: never in+out summed across a
// turn's steps, which re-counts history and resets each turn.
import { describe, it, expect } from 'vitest';
import { HarnessSession } from '../src/main/harness/harness-session';
import type { TranscriptEvent } from '../src/shared/types';
import type { PermissionDecision } from '../src/shared/permission-types';
import { textChunks, toolCallChunk, finishChunk, stream, scriptedModel } from './helpers/scripted-model';
import { makeOpts, fakeTool, makeSession, scriptModel, FAKE_SUMMARY } from './helpers/harness-fakes';

const ALLOW: PermissionDecision = { action: 'allow', denyListed: false };

function usageOf(events: TranscriptEvent[]) {
  return events.find((e) => e.type === 'turn-complete')!.data.usage as any;
}

describe('turn-complete usage — occupancy vs turn total', () => {
  it('reports the LAST step\'s prompt + reply, not the sum across steps', async () => {
    // Two steps. Each step re-sends the whole conversation, so the second step's
    // prompt (1,200) already CONTAINS the first step's — summing them to 2,200
    // would claim the model holds nearly twice what it does.
    const read = fakeTool('Read');
    const model = scriptedModel([
      stream(...textChunks('a', 'Reading.'), toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 1000, 50)),
      stream(...textChunks('b', 'Done.'), finishChunk('stop', 1200, 80)),
    ]);
    const session = new HarnessSession(makeOpts({ tools: [read], decide: async () => ALLOW }), async () => model as any);
    const events: TranscriptEvent[] = [];
    session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
    await session.send('go');

    const usage = usageOf(events);
    expect(usage.contextUsedTokens).toBe(1280);       // 1200 prompt + 80 reply
    expect(usage.inputTokens).toBe(2200);             // the turn total is still reported…
    expect(usage.contextUsedTokens).not.toBe(usage.inputTokens + usage.outputTokens);  // …but never drives the gauge
  });

  it('uses the last request input anchor with one appended assistant and a new user input', async () => {
    const model = scriptedModel([
      stream(...textChunks('a', 'first reply'), finishChunk('stop', 900, 40)),
      stream(...textChunks('b', 'second reply'), finishChunk('stop', 1100, 20)),
    ]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    await session.send('first');
    const measured = session.contextUsedTokens!;
    expect(measured).toBeGreaterThan(900);
    expect(measured).toBeLessThan(940); // not the whole reply's provider output again
    await session.send('second');
    expect(session.contextUsedTokens).toBeGreaterThan(1100);
  });

  it('a single-step turn reports that step, so the two agree', async () => {
    const model = scriptedModel([stream(...textChunks('a', 'hi'), finishChunk('stop', 900, 40))]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events: TranscriptEvent[] = [];
    session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
    await session.send('go');

    expect(usageOf(events).contextUsedTokens).toBe(940);
  });

  it('falls back to an estimate when the provider reports no prompt tokens', async () => {
    // A server that ignores stream_options reports nothing. Showing an eternally
    // empty window would be worse than a rough number, so we estimate from what
    // we know we sent rather than claiming 0.
    const model = scriptedModel([stream(...textChunks('a', 'hi'), finishChunk('stop', 0, 0))]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events: TranscriptEvent[] = [];
    session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
    await session.send('go');

    const usage = usageOf(events);
    expect(usage.inputTokens).toBe(0);
    expect(usage.contextUsedTokens).toBeGreaterThan(0);   // the system prompt alone is not free
  });

    // The contextUsedTokens accessor must fall back to the estimate like the emitted payload, or a usage-silent provider
    // leaves headroom-cap consumers disabled.
  it('the contextUsedTokens accessor falls back like the emit site, and the two agree', async () => {
    const model = scriptedModel([stream(...textChunks('a', 'hi'), finishChunk('stop', 0, 0))]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events: TranscriptEvent[] = [];
    session.on('transcript-event', (e: TranscriptEvent) => events.push(e));

    // Before any turn: still not null — the accessor estimates from the
    // (empty-history) system prompt alone, same fallback as mid-session.
    expect(session.contextUsedTokens).not.toBeNull();

    await session.send('go');

    const usage = usageOf(events);
    expect(session.contextUsedTokens).not.toBeNull();
    expect(session.contextUsedTokens).toBe(usage.contextUsedTokens);
  });

    // Tool schemas ride every request, so the estimate counts them.
  it('the estimate counts the tool schemas, not just the system prompt and history', async () => {
    const model = scriptedModel([stream(...textChunks('a', 'hi'), finishChunk('stop', 0, 0))]);
    const bare = new HarnessSession(makeOpts({ tools: [] }), async () => model as any);
    const armed = new HarnessSession(
      makeOpts({ tools: [fakeTool('Read'), fakeTool('Glob'), fakeTool('Bash')] }),
      async () => model as any,
    );
    // Same empty history and the same system prompt — the ONLY difference is the
    // attached tool set, so any gap is the schemas being counted.
    expect(armed.contextUsedTokens!).toBeGreaterThan(bare.contextUsedTokens!);
  });
});

// A rewrite outside a turn (/compact, /clear) gets no new provider reading, so occupancy must be re-based or the old
// figure stands.
describe('occupancy after a history rewrite outside a turn', () => {
    /** Each test plants a MEASURED reading directly: what is under test is how a rewrite re-bases it. */
  function seeded(over: Parameters<typeof makeSession>[0] = {}) {
    const events: any[] = [];
    const session = makeSession({ ...over, onEvent: (e) => events.push(e) });
    return { session, events };
  }

  it('compactNow ships the window it left behind, and a before to measure it against', async () => {
    const { session, events } = seeded({
      contextLength: 40_000,
      seedBulkHistoryTokens: 8000,
      model: scriptModel([{ text: FAKE_SUMMARY }]),
    });
    // A real measured reading first — 20,000 prompt tokens is the thing the
    // re-based figure must be anchored to, rather than thrown away.
    (session as any)._contextUsedTokens = 20_000;

    expect(await session.compactNow()).toEqual({ ok: true });

    const ev = events.find((e) => e.type === 'compact-summary');
    expect(ev).toBeDefined();
    expect(ev.data.contextUsedBefore).toBe(20_000);
        // Re-based, not re-estimated: only the estimate of what was removed is subtracted from the measurement.
    expect(ev.data.contextUsedAfter).toBeLessThan(20_000);
    expect(ev.data.contextUsedAfter).toBeGreaterThan(0);
    // And the session's own accessor agrees with what it told the UI.
    expect(session.contextUsedTokens).toBe(ev.data.contextUsedAfter);
  });

  it('clearHistory ships an occupancy that reflects an empty conversation', async () => {
    const { session, events } = seeded({ contextLength: 40_000, seedBulkHistoryTokens: 8000 });
    (session as any)._contextUsedTokens = 20_000;

    expect(session.clearHistory()).toEqual({ ok: true });

    const ev = events.find((e) => e.type === 'context-clear');
    expect(ev).toBeDefined();
    // The barrier drops the whole conversation, so nearly all of the ~8,000
    // estimated tokens of history come off the measured 20,000.
    expect(ev.data.contextUsedAfter).toBeLessThan(14_000);
    expect(ev.data.contextUsedAfter).toBeGreaterThanOrEqual(0);
    expect(session.contextUsedTokens).toBe(ev.data.contextUsedAfter);
  });

    // `_contextUsedTokens` means MEASURED. Latching an estimate would only shrink from there and stop compaction firing.
  it('leaves an UNMEASURED session unmeasured — a rewrite must not latch an estimate', () => {
    const { session } = seeded({ contextLength: 40_000, seedBulkHistoryTokens: 8000 });
    expect((session as any)._contextUsedTokens).toBeNull();      // nothing measured yet

    expect(session.clearHistory()).toEqual({ ok: true });

    // The field is still null, so the accessor keeps ESTIMATING from live
    // history rather than serving a frozen figure…
    expect((session as any)._contextUsedTokens).toBeNull();
    const afterClear = session.contextUsedTokens!;

    // …which is what lets it track history GROWING again. A latched estimate
    // could only ever shrink from here.
    session.seedHistory(Array.from({ length: 12 }, (_, i) => (
      { role: i % 2 === 0 ? 'user' : 'assistant', content: 'y'.repeat(4000) } as any
    )));
    expect(session.contextUsedTokens!).toBeGreaterThan(afterClear);
  });

  it('never reports a negative window, however badly the estimator overshoots', async () => {
        // Measured far smaller than estimated (cached prompt): clamp, never negative.
    const { session } = seeded({ contextLength: 40_000, seedBulkHistoryTokens: 8000 });
    (session as any)._contextUsedTokens = 10;
    expect(session.clearHistory()).toEqual({ ok: true });
    expect(session.contextUsedTokens).toBeGreaterThanOrEqual(0);
  });
});
