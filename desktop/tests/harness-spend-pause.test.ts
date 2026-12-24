// The optional spending pause: a reply stops before its next request once its estimated cost passes the amount.
import { describe, it, expect, vi } from 'vitest';
import { HarnessSession, type HarnessSessionOpts } from '../src/main/harness/harness-session';
import type { TranscriptEvent } from '../src/shared/types';
import { parseSpendPause, normalizeSpendPause } from '../src/shared/spend-pause';
import { textChunks, toolCallChunk, finishChunk, stream, scriptedModel } from './helpers/scripted-model';
import { makeOpts, fakeTool } from './helpers/harness-fakes';

// $1 per million either way, so each step below (100k in, 100k out) costs $0.20.
const PRICE = { in: 1, out: 1 };
const step = (i: number) => stream(toolCallChunk(`c${i}`, 'Read', { file_path: `f${i}` }), finishChunk('tool-calls', 100_000, 100_000));
const last = () => stream(...textChunks('z', 'done'), finishChunk('stop', 100_000, 100_000));

function session(over: Partial<HarnessSessionOpts>, scripts = [step(1), step(2), step(3), step(4), last()]) {
  const seen: unknown[] = [];
  const read = fakeTool('Read');
  const model = scriptedModel(scripts, seen);
  const s = new HarnessSession(makeOpts({ tools: [read], decide: async () => ({ action: 'allow', denyListed: false }),
    pricing: PRICE, free: false, ...over }), async () => model as any);
  const events: TranscriptEvent[] = [];
  s.on('transcript-event', (e: TranscriptEvent) => events.push(e));
  return { s, events, seen, read };
}
const endings = (events: TranscriptEvent[]) => events.filter((e) => e.type === 'turn-complete').map((e) => e.data as any);

describe('spending pause', () => {
  it('stops before the next request once the estimate passes the amount, and says how much', async () => {
    const { s, events, seen, read } = session({ spendPause: () => 0.3 });
    await s.send('go');
    // Two steps ($0.40) passed $0.30: no third request, and the second step's tool still ran.
    expect(seen).toHaveLength(2);
    expect((read as any).calls).toHaveLength(2);
    const [done] = endings(events);
    expect(done.stopReason).toBe('spend_limit');
    expect(done.usage.spendPausedUsd).toBeCloseTo(0.4, 6);
    expect(done.usage.costUsd).toBeCloseTo(0.4, 6);
  });

  it('Keep going carries on where it stopped, and counts afresh', async () => {
    const { s, events, seen, read } = session({ spendPause: () => 0.3 });
    await s.send('go');
    await s.continueTurn();
    expect(seen).toHaveLength(4);
    expect((read as any).calls).toHaveLength(4);
    expect(endings(events).map((d) => d.stopReason)).toEqual(['spend_limit', 'spend_limit']);
    expect(endings(events)[1].usage.spendPausedUsd).toBeCloseTo(0.4, 6);
    await s.continueTurn();
    expect(endings(events)[2].stopReason).toBe('end_turn');
  });

  it('never marks a reply that finished anyway', async () => {
    const { s, events } = session({ spendPause: () => 0.1 }, [last()]);
    await s.send('go');
    expect(endings(events)[0].stopReason).toBe('end_turn');
    expect(endings(events)[0].usage.spendPausedUsd).toBeUndefined();
  });

  it.each([
    ['off', { spendPause: () => null }],
    ['a model with no published price', { spendPause: () => 0.01, pricing: null }],
    ['a free or local model', { spendPause: () => 0.01, pricing: null, free: true }],
    ['a helper', { spendPause: () => 0.01, isSpecialistChild: true }],
  ] as [string, Partial<HarnessSessionOpts>][])('does not pause: %s', async (_name, over) => {
    const { s, events, seen } = session(over);
    await s.send('go');
    expect(seen).toHaveLength(5);
    expect(endings(events)[0].stopReason).toBe('end_turn');
  });

  it('a change applies to an already open chat on its next reply', async () => {
    let amount: number | null = null;
    const { s, events } = session({ spendPause: () => amount }, [step(1), last(), step(2), step(3), last()]);
    await s.send('go');
    amount = 0.1;
    await s.send('more');
    expect(endings(events).map((d) => d.stopReason)).toEqual(['end_turn', 'spend_limit']);
  });

  it('counts a helper’s spend toward the reply that hired it', async () => {
    let s!: HarnessSession;
    const task = fakeTool('Read', { onExecute: () => {
      s.emitSubagentUsage({ model: 'helper', parentAgentToolUseId: 'c1', agentId: 'h1',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 2, free: false } });
      return { text: 'helper done' };
    } });
    const made = session({ spendPause: () => 1, tools: [task] });
    s = made.s;
    await s.send('go');
    expect(made.seen).toHaveLength(1);
    const [done] = endings(made.events);
    expect(done.stopReason).toBe('spend_limit');
    expect(done.usage.spendPausedUsd).toBeCloseTo(2.2, 6);
  });

  it('a free or local chat still pauses on a paid helper: that money is real', async () => {
    let s!: HarnessSession;
    const task = fakeTool('Read', { onExecute: () => {
      s.emitSubagentUsage({ model: 'helper', parentAgentToolUseId: 'c1', agentId: 'h1',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 2, free: false } });
      return { text: 'helper done' };
    } });
    const made = session({ spendPause: () => 1, tools: [task], pricing: null, free: true });
    s = made.s;
    await s.send('go');
    expect(endings(made.events)[0].usage.spendPausedUsd).toBeCloseTo(2, 6);
  });

  it('a helper that finishes between replies is not charged to the next one', async () => {
    const { s, events } = session({ spendPause: () => 1 });
    s.emitSubagentUsage({ model: 'helper', parentAgentToolUseId: 'c0', agentId: 'h0',
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 5, free: false } });
    await s.send('go');
    expect(endings(events)[0].stopReason).toBe('end_turn');
  });

  it('a message sent mid-reply restarts the count, as it does the step count', async () => {
    const queue = [{ id: 'q', text: 'also this', attachments: [] as string[] }];
    let reads = 0;
    const takeReadyBusyMessage = vi.fn(() => (reads === 2 ? queue.shift() : undefined));
    const counting = fakeTool('Read', { onExecute: () => { reads++; return { text: 'ok' }; } });
    const { s, seen } = session({ spendPause: () => 0.5, tools: [counting], takeReadyBusyMessage });
    await s.send('go');
    // Without the message the third step ($0.60) pauses; with it at $0.40 the count starts again.
    expect(seen).toHaveLength(5);
  });

  it('accepts only whole-cent amounts from 0.01 to 10,000', () => {
    expect([parseSpendPause('2'), parseSpendPause('$0.50'), parseSpendPause(' $ .5 ')]).toEqual([2, 0.5, 0.5]);
    expect([parseSpendPause('10,000'), parseSpendPause('$1,000.50')]).toEqual([10000, 1000.5]);
    for (const bad of ['1,00', ',5', '10,001', '0', '-1', '1.005', 'two', '', '$', '10000.01', '1e3']) expect(parseSpendPause(bad)).toBeNull();
    for (const bad of [null, '2', 0, NaN, Infinity, 0.001]) expect(normalizeSpendPause(bad)).toBeNull();
  });
});
