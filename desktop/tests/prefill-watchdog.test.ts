// A local model still reading a long prompt is not stalled: time-to-first-token scales with prompt
// size and runs to minutes, while a long gap AFTER tokens start is a real stall.
import { describe, it, expect } from 'vitest';
import { prefillBudgetMs, StreamStallError } from '../src/main/harness/step-stream';

describe('prefillBudgetMs — time-to-first-token scales with the prompt', () => {
  it('gives a ROADMAP-sized prompt far more than the 75s that killed the turn', () => {
    // ~25k tokens is what a 100 KB tool result plus system prompt comes to.
    const budget = prefillBudgetMs(25_000);
    expect(budget).toBeGreaterThan(75_000);          // the failure being fixed
    expect(budget).toBeGreaterThan(10 * 60_000);     // minutes, not seconds
  });

  it('the floor covers a large MODEL LOAD, which is silent and precedes prefill', () => {
    // The floor is generous because llama-server loads the model (tens of GB) on the first request, which
    // counts against this budget; any prefill progress re-arms the clock.
    expect(prefillBudgetMs(0)).toBe(240_000);
    expect(prefillBudgetMs(500)).toBeLessThan(5 * 60_000);
  });

  it('is bounded, so a genuinely hung server still surfaces', () => {
    // Without a cap, a huge prompt would mean an effectively infinite hang.
    expect(prefillBudgetMs(10_000_000)).toBe(15 * 60_000);
  });

  it('grows monotonically with prompt size', () => {
    const sizes = [0, 1_000, 10_000, 50_000];
    const budgets = sizes.map(prefillBudgetMs);
    for (let i = 1; i < budgets.length; i++) {
      expect(budgets[i]).toBeGreaterThanOrEqual(budgets[i - 1]);
    }
  });

  it('treats a negative/garbage token count as zero rather than shrinking the budget', () => {
    expect(prefillBudgetMs(-5_000)).toBe(240_000);
  });
});

// ── The two silences get DIFFERENT budgets, and the error names which happened ──
import { HarnessSession } from '../src/main/harness/harness-session';
import { ASSISTANT_PRESET } from '../src/shared/harness-manifest';
import { MockLanguageModelV4 } from 'ai/test';
import type { TranscriptEvent } from '../src/shared/types';
import { EMPTY_SKILL_CATALOG } from './helpers/harness-fakes';
import { resolveProfile } from '../src/main/harness/capability-profile';

// The prompt-processing notice is gated on the resolved profile, so these two are
// what separates "a model running on this machine" from "a hosted API".
const LOCAL_PROFILE = resolveProfile({ providerType: 'local-engine', modelId: 'Qwen3.6-35B-A3B', contextLength: 131_072 });
const CLOUD_PROFILE = resolveProfile({ providerType: 'openrouter', modelId: 'anthropic/claude-sonnet-5', contextLength: null });

const OPTS ={ skillCatalog: EMPTY_SKILL_CATALOG, sessionId: 's-1', cwd: '/tmp/x', harness: ASSISTANT_PRESET, binding: { providerId: 'local', modelId: 'Qwen3.6-35B-A3B' } };

/** A stream that waits `delayMs` before its first part, then optionally emits text. */
function slowFirstChunk(delayMs: number, thenEmit: boolean) {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        async start(c) {
          // thenEmit=false models a REAL stall: the provider holds the socket
          // open and never sends anything. Closing instead would be a clean
          // end-of-stream, which is a different code path entirely.
          if (!thenEmit) return;
          await new Promise((r) => setTimeout(r, delayMs));
          if (thenEmit) {
            c.enqueue({ type: 'stream-start', warnings: [] });
            c.enqueue({ type: 'text-start', id: 'p1' });
            c.enqueue({ type: 'text-delta', id: 'p1', delta: 'hi' });
            c.enqueue({ type: 'text-end', id: 'p1' });
            c.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } });
          }
          c.close();
        },
      }) as any,
    }),
  });
}

describe('prefill vs mid-stream silence', () => {
  // These check the wiring but cannot tell which budget applied (that would be flaky); sizing is pinned
  // by the prefillBudgetMs tests above.
  it('a slow first token inside the prefill budget completes normally', async () => {
    // A slow first token inside the prefill budget.
    const s = new HarnessSession(
      { ...OPTS, prefillWarningMs: 2_000, stallWarningMs: 5_000, stallCountdownMs: 5_000, retryDelays: [] } as any,
      async () => slowFirstChunk(700, true) as any,
    );
    const events: TranscriptEvent[] = [];
    s.on('transcript-event', (e: TranscriptEvent) => events.push(e));

    await s.send('summarize roadmap');

    expect(events.some((e) => e.type === 'session-error')).toBe(false);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
  });

  it('announces prompt processing BEFORE the first token, so the UI can say so', async () => {
    // The notice needs a prompt over the threshold and a LOCAL profile.
    const s = new HarnessSession(
      { ...OPTS, profile: LOCAL_PROFILE, systemPrompt: 'S'.repeat(20_000), prefillWarningMs: 2_000, stallWarningMs: 5_000, stallCountdownMs: 5_000, retryDelays: [] } as any,
      async () => slowFirstChunk(700, true) as any,
    );
    const events: TranscriptEvent[] = [];
    s.on('transcript-event', (e: TranscriptEvent) => events.push(e));

    await s.send('summarize roadmap');

    const prefill = events.find((e) => (e.data as any)?.promptProcessing);
    expect(prefill).toBeTruthy();
    expect((prefill!.data as any).promptProcessing.promptTokens).toBeGreaterThan(0);
  });

  // The notice is local-only: only llama.cpp has a minutes-long silent prefill; a hosted model's first
  // token takes seconds.
  it('stays silent on a CLOUD profile however large the prompt', async () => {
    const s = new HarnessSession(
      { ...OPTS, profile: CLOUD_PROFILE, systemPrompt: 'S'.repeat(20_000), prefillWarningMs: 2_000, stallWarningMs: 5_000, stallCountdownMs: 5_000, retryDelays: [] } as any,
      async () => slowFirstChunk(700, true) as any,
    );
    const events: TranscriptEvent[] = [];
    s.on('transcript-event', (e: TranscriptEvent) => events.push(e));

    await s.send('summarize roadmap');

    expect(events.find((e) => (e.data as any)?.promptProcessing)).toBeUndefined();
    // …and the turn is otherwise completely normal — silence, not suppression.
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
  });

  it('a SMALL prompt stays silent — the frozen emit sequence is unchanged', async () => {
    // harness-session-loop.test.ts pins the exact event order for ordinary turns;
    // announcing prefill on every step would break that contract for no benefit.
    const s = new HarnessSession(
      { ...OPTS, prefillWarningMs: 2_000, stallWarningMs: 5_000, stallCountdownMs: 5_000, retryDelays: [] } as any,
      async () => slowFirstChunk(50, true) as any,
    );
    const events: TranscriptEvent[] = [];
    s.on('transcript-event', (e: TranscriptEvent) => events.push(e));

    await s.send('hi');

    expect(events.find((e) => (e.data as any)?.promptProcessing)).toBeUndefined();
  });

  it('names the PREFILL phase honestly — a model that never started has not "stopped"', () => {
    // Pins the wording the user reads (an end-to-end version would need a provider that hangs forever).
    const prefill = new StreamStallError(600_000, 'prefill', 25_000);
    expect(prefill.message).not.toContain('stopped responding');
    expect(prefill.message).toContain("didn't begin responding");
    expect(prefill.message).toContain('25,000-token');
    // Actionable, and no tool names: a person reads this under Details.
    expect(prefill.message).toMatch(/shorter one/);
    expect(prefill.message).not.toMatch(/Grep|Local models/);
  });

  it('still says "stopped responding" for a genuine MID-STREAM stall', () => {
    const streaming = new StreamStallError(75_000, 'streaming');
    expect(streaming.message).toContain('stopped responding');
    expect(streaming.message).toContain('75 seconds');
  });
});
