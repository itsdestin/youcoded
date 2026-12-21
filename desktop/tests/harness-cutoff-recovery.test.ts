// Cut-off recovery, empty-reply reminder, quiet endings and repeat steering (recovery piece, 2026-12-18).
// Pins every rule of plan §3 (docs/active/specs/2026-12-18-native-reasoning-harness-plan.md).
import { describe, it, expect } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { HarnessSession } from '../src/main/harness/harness-session';
import { truncationRecovery, newRecoveryState, helperCutOffNote, reasoningMetadataIsSigned, retryWithoutThinkingOptions } from '../src/main/harness/truncation-recovery';
import { judgeToolCall } from '../src/main/harness/tool-loop-guard';
import { boostedOutputCap } from '../src/main/providers/output-cap';
import { canKeepGoing } from '../src/renderer/state/chat-types';
import { textChunks, finishChunk, stream, reasoningChunks } from './helpers/scripted-model';
import { makeOpts } from './helpers/harness-fakes';
import { resolveProfile } from '../src/main/harness/capability-profile';
import type { TranscriptEvent } from '../src/shared/types';

const collect = (s: HarnessSession) => { const e: TranscriptEvent[] = []; s.on('transcript-event', (x: TranscriptEvent) => e.push(x)); return e; };
const playing = (prompts: any[], ...scripts: any[][]) => {
  let i = 0;
  return new MockLanguageModelV4({ doStream: async (o: any) => { prompts.push(o); return { stream: simulateReadableStream({ chunks: scripts[i++] ?? stream(...textChunks('z', 'done'), finishChunk('stop')) }) }; } });
};
const lastStop = (events: TranscriptEvent[]) => (events.filter(e => e.type === 'turn-complete').at(-1) as any).data.stopReason;
const lastUser = (p: any) => JSON.stringify(p.prompt.filter((m: any) => m.role === 'user').at(-1));
const step = (over: Partial<Parameters<typeof truncationRecovery>[0]> = {}) => ({ maxTokens: 32000, wroteText: false, cutOffToolNames: [], reasoningText: '', reasoningSigned: false, ...over });

describe('truncationRecovery decisions', () => {
  it('plain-text thinking only: continue WITH the thinking carried, once', () => {
    const state = newRecoveryState();
    const a = truncationRecovery(step({ reasoningText: 'first I will plan the scraper' }), state);
    expect(a.kind).toBe('continue-thinking');
    expect((a as any).message).toContain('first I will plan the scraper');
    expect((a as any).message).toContain('Stop deliberating');
    expect(truncationRecovery(step({ reasoningText: 'again' }), state)).toEqual({ kind: 'stop', reason: 'thinking_exhausted' });
  });
  it('signed or hidden thinking: retry without thinking, then stop', () => {
    const state = newRecoveryState();
    expect(truncationRecovery(step({ reasoningText: 'x', reasoningSigned: true }), state).kind).toBe('retry-without-thinking');
    expect(truncationRecovery(step(), state)).toEqual({ kind: 'stop', reason: 'thinking_exhausted' });
    expect(truncationRecovery(step(), newRecoveryState()).kind).toBe('retry-without-thinking');
  });
  it('text cut-off: at most two nudges; tool cut-off boosts the cap once', () => {
    const state = newRecoveryState();
    expect(truncationRecovery(step({ wroteText: true }), state).kind).toBe('continue-text');
    const t = truncationRecovery(step({ cutOffToolNames: ['Write'] }), state) as any;
    expect(t.kind).toBe('split-tool-call'); expect(t.boostCap).toBe(true);
    expect(truncationRecovery(step({ wroteText: true }), state)).toEqual({ kind: 'stop', reason: 'max_tokens' });
    const s2 = newRecoveryState();
    truncationRecovery(step({ cutOffToolNames: ['Write'] }), s2);
    expect((truncationRecovery(step({ cutOffToolNames: ['Write'] }), s2) as any).boostCap).toBe(false);
  });
  it('carries only the tail of a huge thinking block', () => {
    const a = truncationRecovery(step({ reasoningText: 'A'.repeat(100_000) + 'END' }), newRecoveryState()) as any;
    expect(a.message.length).toBeLessThan(26_000);
    expect(a.message).toContain('END');
  });
  it('retry options: thinking off plus the boosted cap, none when no cap is sent', () => {
    expect(retryWithoutThinkingOptions(16000)).toEqual({ stepEffortOverride: 'off', maxTokensOverride: 32000 });
    expect(retryWithoutThinkingOptions(undefined)).toEqual({ stepEffortOverride: 'off' });
  });
  it('boostedOutputCap: min(max(base*2^n, base), max(32768, 2*base)), never above the model maximum', () => {
    expect(boostedOutputCap(16000, 1)).toBe(32000);
    expect(boostedOutputCap(16000, 3)).toBe(32768);
    expect(boostedOutputCap(40000, 3)).toBe(80000);
    expect(boostedOutputCap(16000, 1, 20000)).toBe(20000);
    expect(boostedOutputCap(128000, 1, 128000)).toBe(128000);
  });
  it('signed-thinking detection and the helper note', () => {
    expect(reasoningMetadataIsSigned({ anthropic: { signature: 'abc' } })).toBe(true);
    expect(reasoningMetadataIsSigned({ openai: { itemId: 'rs_1', reasoningEncryptedContent: 'x' } })).toBe(true);
    expect(reasoningMetadataIsSigned({ anthropic: { signature: '' } })).toBe(false);
    expect(reasoningMetadataIsSigned(undefined)).toBe(false);
    // review F12: OpenRouter's signatures live inside reasoning_details entries
    expect(reasoningMetadataIsSigned({ openrouter: { reasoning_details: [{ type: 'reasoning.text', text: 'x', signature: 'S' }] } })).toBe(true);
    expect(reasoningMetadataIsSigned({ openrouter: { reasoning_details: [{ type: 'reasoning.encrypted', data: 'abc' }] } })).toBe(true);
    expect(reasoningMetadataIsSigned({ openrouter: { reasoning_details: [{ type: 'reasoning.text', text: 'plain' }] } })).toBe(false);
    expect(helperCutOffNote('max_tokens')).toContain('cut off');
    expect(helperCutOffNote('end_turn')).toBeNull();
  });
});

describe('tool-loop-guard', () => {
  it('steers at the threshold, asks at twice it', () => {
    const w: string[] = [];
    const v = [1, 2, 3, 4, 5, 6].map(() => judgeToolCall(w, 'Read:{"f":1}', 3).kind);
    expect(v).toEqual(['ok', 'ok', 'steer', 'steer', 'steer', 'ask']);
  });
  it('catches 2-, 3- and 4-cycles after three rounds', () => {
    for (const len of [2, 3, 4]) {
      const w: string[] = []; const kinds: string[] = [];
      for (let i = 0; i < len * 3; i++) kinds.push(judgeToolCall(w, `T${i % len}:{}`, 3).kind);
      expect(kinds.slice(0, -1).every(k => k === 'ok')).toBe(true);
      expect(kinds.at(-1)).toBe('steer');
    }
  });
  it('a varied sequence is never flagged', () => {
    const w: string[] = [];
    expect(Array.from({ length: 40 }, (_, i) => judgeToolCall(w, `Read:{"f":${i}}`, 3).kind).every(k => k === 'ok')).toBe(true);
  });
});

describe('HarnessSession cut-off recovery', () => {
  it('South Park shape: reasoning fills the cap, the model continues with its thinking and then answers', async () => {
    const prompts: any[] = [];
    const model = playing(prompts,
      stream(...reasoningChunks('r', 'Plan: scrape the episode list, then parse titles.'), finishChunk('length')),
      stream(...textChunks('a', 'Here is the script.'), finishChunk('stop')));
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('write a south park scraper');
    expect(prompts).toHaveLength(2);
    expect(lastUser(prompts[1])).toContain('Plan: scrape the episode list');
    expect(lastUser(prompts[1])).toContain('Stop deliberating');
    expect(prompts[1].reasoning).toBeUndefined();   // plain thinking continues WITH thinking on
    expect(lastStop(events)).toBe('end_turn');
  });

  it('Claude-shaped signed thinking: one retry with a boosted cap, no note, and no "off" form when nothing is known about the model (review F5)', async () => {
    const prompts: any[] = [];
    const signed = [{ type: 'reasoning-start', id: 'r' }, { type: 'reasoning-delta', id: 'r', delta: 'hmm', providerMetadata: { anthropic: { signature: 'sig' } } }, { type: 'reasoning-end', id: 'r' }];
    const model = playing(prompts, stream(...signed, finishChunk('length')), stream(...textChunks('a', 'answer'), finishChunk('stop')));
    // No published maximum: the cap is a 32k guess, so the retry may be raised.
    const profile = resolveProfile({ providerType: 'openrouter', modelId: 'm', contextLength: 1_000_000 });
    const session = new HarnessSession(makeOpts({ profile, contextLength: 1_000_000 }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(prompts).toHaveLength(2);
    expect(prompts[1].reasoning).toBeUndefined();   // WHY: nothing says this model can turn thinking off; Opus 5.5 / Fable answer 400 to it
    expect(prompts[1].providerOptions).toBeUndefined();
    expect(prompts[0].maxOutputTokens).toBe(32_000);
    expect(prompts[1].maxOutputTokens).toBe(64_000);
    expect(JSON.stringify(prompts[1].prompt)).not.toContain('Stop deliberating');
    expect(lastStop(events)).toBe('end_turn');
  });

  it('double failure ends with thinking_exhausted (Keep going), and Keep going starts with thinking off', async () => {
    const prompts: any[] = [];
    const cut = () => stream(...reasoningChunks('r', 'still thinking'), finishChunk('length'));
    const model = playing(prompts, cut(), cut(), stream(...textChunks('a', 'finally'), finishChunk('stop')));
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(prompts).toHaveLength(2);
    expect(lastStop(events)).toBe('thinking_exhausted');
    expect(canKeepGoing('thinking_exhausted')).toBe(true);
    await session.continueTurn();
    expect(prompts).toHaveLength(3);
    expect(prompts[2].reasoning).toBeUndefined();   // unknown model: no "off" form is sent (review F5); only the cap can rise
    expect(prompts[2].maxOutputTokens).toBeGreaterThan(prompts[0].maxOutputTokens);
    expect(lastStop(events)).toBe('end_turn');
  });

  it('a cut-off tool call raises the cap once for the retry', async () => {
    const prompts: any[] = [];
    const cutCall = stream(...[{ type: 'tool-input-start', id: 'w', toolName: 'Write' }, { type: 'tool-input-delta', id: 'w', delta: '{"file_path":"/a' }], finishChunk('length'));
    const model = playing(prompts, cutCall, stream(...textChunks('a', 'ok'), finishChunk('stop')));
    const profile = resolveProfile({ providerType: 'openrouter', modelId: 'm', contextLength: 1_000_000 });   // no published maximum: 32k guess
    const session = new HarnessSession(makeOpts({ profile, contextLength: 1_000_000 }), async () => model as any);
    await session.send('go');
    expect(prompts).toHaveLength(2);
    expect(prompts[1].maxOutputTokens).toBe(64_000);
  });

  it('review F3: a cap already at the model maximum is never boosted past it (tool cut-off, and thinking cut-off)', async () => {
    const prompts: any[] = [];
    const cutCall = stream(...[{ type: 'tool-input-start', id: 'w', toolName: 'Write' }, { type: 'tool-input-delta', id: 'w', delta: '{"file_path":"/a' }], finishChunk('length'));
    const model = playing(prompts, cutCall, stream(...textChunks('a', 'ok'), finishChunk('stop')));
    const profile = resolveProfile({ providerType: 'openrouter', modelId: 'm', contextLength: 1_000_000, maxOutputTokens: 8_000 });   // OpenRouter's cap IS the model max
    const session = new HarnessSession(makeOpts({ profile, contextLength: 1_000_000 }), async () => model as any);
    await session.send('go');
    expect(prompts).toHaveLength(2);
    expect(prompts[1].maxOutputTokens).toBe(8_000);
    // Thinking cut-off at the maximum, nothing known about turning thinking off: the retry would be identical, so the turn ends honestly.
    const prompts2: any[] = [];
    const signed = [{ type: 'reasoning-start', id: 'r' }, { type: 'reasoning-delta', id: 'r', delta: 'hmm', providerMetadata: { anthropic: { signature: 'sig' } } }, { type: 'reasoning-end', id: 'r' }];
    const model2 = playing(prompts2, stream(...signed, finishChunk('length')));
    const s2 = new HarnessSession(makeOpts({ profile, contextLength: 1_000_000 }), async () => model2 as any);
    const events = collect(s2);
    await s2.send('go');
    expect(prompts2).toHaveLength(1);   // review F6: no identical full-allowance retry
    expect(lastStop(events)).toBe('thinking_exhausted');
  });

  // ---- review fixes (F2, F5, F6, F11, F12) -------------------------------------------------------------------
  const signedCut = () => stream(...[{ type: 'reasoning-start', id: 'r' }, { type: 'reasoning-delta', id: 'r', delta: 'hmm', providerMetadata: { anthropic: { signature: 'sig' } } }, { type: 'reasoning-end', id: 'r' }], finishChunk('length'));
  const claudeSession = (model: any, levels: string[], canTurnOff: boolean) => new HarnessSession(makeOpts({
    binding: { providerId: 'anthropic', modelId: 'claude-opus-4-8' },
    profile: resolveProfile({ providerType: 'anthropic', modelId: 'claude-opus-4-8', contextLength: 1_000_000, maxOutputTokens: 8_000 }),
    contextLength: 1_000_000,
    reasoning: { factsFor: async () => ({ levels, canTurnOff, control: 'effort' }) as any, chatEffort: () => 'auto' },
  }), async () => model as any);

  it('review F11/F5: on Anthropic the thinking-retry keeps thinking ON at the lowest level, never the disabled form', async () => {
    const prompts: any[] = [];
    const model = playing(prompts, signedCut(), stream(...textChunks('a', 'answer'), finishChunk('stop')));
    // A model that COULD be switched off still gets no mid-turn off/on switch.
    const session = claudeSession(model, ['low', 'medium', 'high'], true);
    await session.send('go');
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1].providerOptions)).not.toContain('disabled');
    expect(prompts[1].providerOptions.anthropic.effort).toBe('low');
  });

  it('review F6: when less thinking would send the identical request and the cap cannot rise, no identical retry is made', async () => {
    const prompts: any[] = [];
    const model = playing(prompts, signedCut());
    const session = claudeSession(model, [], false);   // no levels, cannot turn off: "off" resolves to the same request
    const events = collect(session);
    await session.send('go');
    expect(prompts).toHaveLength(1);
    expect(lastStop(events)).toBe('thinking_exhausted');
  });

  it('review F2: a boosted cap the provider refuses ("can only afford N") is not resent', async () => {
    const prompts: any[] = [];
    const cutCall = stream(...[{ type: 'tool-input-start', id: 'w', toolName: 'Write' }, { type: 'tool-input-delta', id: 'w', delta: '{"file_path":"/a' }], finishChunk('length'));
    let i = 0;
    const model = new MockLanguageModelV4({ doStream: async (o: any) => {
      prompts.push(o);
      if (i++ === 0) return { stream: simulateReadableStream({ chunks: cutCall }) };
      if (i === 2) throw Object.assign(new Error('This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford 20000.'), { statusCode: 402 });
      return { stream: simulateReadableStream({ chunks: stream(...textChunks('a', 'ok'), finishChunk('stop')) }) };
    } });
    const profile = resolveProfile({ providerType: 'openrouter', modelId: 'm', contextLength: 1_000_000 });   // 32k guess -> boosted to 64k
    const session = new HarnessSession(makeOpts({ profile, contextLength: 1_000_000 }), async () => model as any);
    await session.send('go');
    expect(prompts.map(p => p.maxOutputTokens)).toEqual([32_000, 64_000, 19_936]);
  });

  // ---- Destin: "a costly attempt gets one retry at most" (retry-cost.ts, used by withRetry) --------------------
  const failing503 = () => stream(...textChunks('t', 'partial words'), { type: 'error', error: Object.assign(new Error('temporary'), { statusCode: 503 }) });
  const runFailing = async (pricing: any, free = false) => {
    const prompts: any[] = [];
    const model = playing(prompts, failing503(), failing503(), failing503(), stream(...textChunks('a', 'finally'), finishChunk('stop')));
    const session = new HarnessSession(makeOpts({ pricing, free, retryDelays: [1, 1, 1] }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    return { prompts, events };
  };
  it('an attempt that streamed and cost $0.25 or more gets exactly ONE more attempt, then the error shows', async () => {
    const { prompts, events } = await runFailing({ in: 1_000_000, out: 1_000_000 });   // any streamed attempt is far above $0.25
    expect(prompts).toHaveLength(2);
    expect(events.some(e => e.type === 'session-error')).toBe(true);
  });
  it('a cheap streamed failure, and a free or unpriced model, keep the normal retry ladder', async () => {
    const cheap = await runFailing({ in: 0.0001, out: 0.0001 });
    expect(cheap.prompts).toHaveLength(4);   // three failures, then the answer
    expect(cheap.events.some(e => e.type === 'session-error')).toBe(false);
    expect((await runFailing({ in: 1_000_000, out: 1_000_000 }, true)).prompts).toHaveLength(4);
    expect((await runFailing(null)).prompts).toHaveLength(4);
  });

  it('Stop during the no-thinking retry ends the turn cleanly (user-interrupt, no turn-complete)', async () => {
    let session!: HarnessSession; let call = 0;
    const model = new MockLanguageModelV4({ doStream: async () => {
      call++;
      if (call === 2) session.interrupt();
      return { stream: simulateReadableStream({ chunks: stream(finishChunk('length')) }) };
    } });
    session = new HarnessSession(makeOpts({}), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(call).toBe(2);
    expect(events.map(e => e.type)).toContain('user-interrupt');
    expect(events.map(e => e.type)).not.toContain('turn-complete');
  });

  it('empty reply after thinking: a reminder goes out before the retry; a plain empty gets no reminder', async () => {
    const prompts: any[] = [];
    const m1 = playing(prompts, stream(...reasoningChunks('r', 'thought'), finishChunk('stop')), stream(...textChunks('a', 'ok'), finishChunk('stop')));
    await new HarnessSession(makeOpts({}), async () => m1 as any).send('go');
    expect(lastUser(prompts[1])).toContain('You thought about this but did not write a reply');
    const p2: any[] = [];
    const m2 = playing(p2, stream(finishChunk('stop')), stream(...textChunks('a', 'ok'), finishChunk('stop')));
    await new HarnessSession(makeOpts({}), async () => m2 as any).send('go');
    expect(lastUser(p2[1])).not.toContain('You thought about this');
  });

  it('silence while a background job is running is a quiet end_turn, not empty_response, and is not retried', async () => {
    const prompts: any[] = [];
    const model = playing(prompts, stream(finishChunk('stop')));
    const toolServices: any = { specialists: { listStatus: () => 'Background commands:\nsh-1 · running · 4s' } };
    const session = new HarnessSession(makeOpts({ toolServices }), async () => model as any);
    const events = collect(session);
    await session.send('go');
    expect(prompts).toHaveLength(1);
    expect(lastStop(events)).toBe('end_turn');
  });

  it('empty twice still ends empty_response, which offers Keep going', async () => {
    const prompts: any[] = [];
    const session = new HarnessSession(makeOpts({}), async () => playing(prompts, stream(finishChunk('stop')), stream(finishChunk('stop'))) as any);
    const events = collect(session);
    await session.send('go');
    expect(lastStop(events)).toBe('empty_response');
    expect(canKeepGoing('empty_response') && canKeepGoing('max_tokens') && canKeepGoing('max_steps')).toBe(true);
    expect(canKeepGoing('end_turn')).toBe(false);
  });
});
