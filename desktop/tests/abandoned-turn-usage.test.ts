// Usage for a turn that never reaches turn-complete (interrupt, cancelled ask, provider error): the provider
// already billed it, so abandoned exits carry the completed steps' spend, exactly once, never a made-up zero.
import { describe, it, expect } from 'vitest';
import { HarnessSession } from '../src/main/harness/harness-session';
import { looseData, type TranscriptEvent } from '../src/shared/types';
import type { PermissionDecision } from '../src/shared/permission-types';
import type { AskDecision } from '../src/main/harness/permission-broker';
import { textChunks, toolCallChunk, finishChunk, stream, scriptedModel } from './helpers/scripted-model';
import { makeOpts, fakeTool } from './helpers/harness-fakes';

const ALLOW: PermissionDecision = { action: 'allow', denyListed: false };

function collect(session: HarnessSession) {
  const events: TranscriptEvent[] = [];
  session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
  return events;
}

describe('an abandoned turn reports what it already spent', () => {
  it('a canceled permission ask carries the completed steps’ usage on user-interrupt', async () => {
    // Step 1 completes and is billed (5 in / 3 out) before the ask that ends the
    // turn. Those tokens are the whole point: they were spent, and no
    // turn-complete will ever mention them.
    const read = fakeTool('Read');
    const write = fakeTool('Write');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 5, 3)),
      stream(toolCallChunk('c2', 'Write', { file_path: 'y.ts' }), finishChunk('tool-calls', 9, 2)),
    ]);
    const askUser = async (): Promise<AskDecision> => ({ behavior: 'canceled' });
    const session = new HarnessSession(
      makeOpts({
        tools: [read, write],
        decide: async (t: any) => (t === 'Write' ? { action: 'ask', denyListed: false } : ALLOW) as PermissionDecision,
        askUser,
      }),
      async () => model as any,
    );
    const events = collect(session);
    await session.send('go');

    expect(events.some((e) => e.type === 'turn-complete')).toBe(false);
    const stopped = events.find((e) => e.type === 'user-interrupt')!;
    // Both completed steps, summed — the turn total, which is the right quantity
    // for TOTALS (unlike the context gauge, which needs occupancy).
    expect(stopped.data.usage).toMatchObject({ inputTokens: 14, outputTokens: 5 });
  });

  it('a provider error carries it too — a failed turn is billed like an interrupted one', async () => {
    const read = fakeTool('Read');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Read', { file_path: 'x.ts' }), finishChunk('tool-calls', 11, 4)),
      stream({ type: 'error', error: new Error('provider exploded') } as any),
    ]);
    const session = new HarnessSession(
      makeOpts({ tools: [read], decide: async () => ALLOW, retryDelays: [] }),
      async () => model as any,
    );
    const events = collect(session);
    await session.send('go');

    const failed = events.find((e) => e.type === 'session-error')!;
    expect(failed).toBeDefined();
    expect(failed.data.usage).toMatchObject({ inputTokens: 11, outputTokens: 4 });
  });

  it('reports NO usage key at all when nothing was measured', async () => {
    // Abandoned before any step reported tokens: no zero, which would read as "this turn was free".
    const write = fakeTool('Write');
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Write', { file_path: 'y.ts' }), finishChunk('tool-calls', 0, 0)),
    ]);
    const askUser = async (): Promise<AskDecision> => ({ behavior: 'canceled' });
    const session = new HarnessSession(
      makeOpts({ tools: [write], decide: async () => ({ action: 'ask', denyListed: false }), askUser }),
      async () => model as any,
    );
    const events = collect(session);
    await session.send('go');

    const stopped = events.find((e) => e.type === 'user-interrupt')!;
    expect(stopped.data.usage).toBeUndefined();
  });

  it('a turn that COMPLETES reports its usage exactly once, on turn-complete', async () => {
    // If a turn-complete listener (the persistence wire) throws, send()'s catch must not bill the same tokens
    // again.
    const model = scriptedModel([stream(...textChunks('a', 'hi'), finishChunk('stop', 100, 20))]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events: TranscriptEvent[] = [];
    let thrown = false;
    session.on('transcript-event', (e: TranscriptEvent) => {
      events.push(e);
      if (e.type === 'turn-complete' && !thrown) { thrown = true; throw new Error('persistence wire exploded'); }
    });
    await session.send('go');

    const billed = events.filter((e) => looseData(e).usage && (e.type === 'turn-complete' || e.type === 'session-error' || e.type === 'user-interrupt'));
    expect(billed).toHaveLength(1);
    expect(billed[0].type).toBe('turn-complete');
  });
});
