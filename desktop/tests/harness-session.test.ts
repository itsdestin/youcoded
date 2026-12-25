// The turn loop with no tools. Pins the transcript-event protocol the chat
// reducer consumes.
import { describe, it, expect, vi } from 'vitest';
import { HarnessSession, describeProviderError } from '../src/main/harness/harness-session';
import { ASSISTANT_PRESET } from '../src/shared/harness-manifest';
import type { TranscriptEvent } from '../src/shared/types';
// MockLanguageModelV4 + simulateReadableStream confirmed present in ai@7.0.22
// (node_modules/ai/dist/test/index.d.ts).
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { EMPTY_SKILL_CATALOG } from './helpers/harness-fakes';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { looseData } from '../src/shared/transcript-event-types';
// Fixtures are minimal raw provider stream parts, cast once here because the
// strict type demands every usage field.
const asParts = (chunks: unknown[]): LanguageModelV4StreamPart[] => chunks as unknown as LanguageModelV4StreamPart[];

function mockModel(parts: any[]) {
  return new MockLanguageModelV4({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: asParts(parts) }) }),
  });
}

// Raw provider chunk shape (LanguageModelV4StreamPart): deltas use `delta`, not
// the transformed fullStream's `text`, and usage is nested.
const TEXT_FINISH = [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 'p1' },
  { type: 'text-delta', id: 'p1', delta: 'Hel' },
  { type: 'text-delta', id: 'p1', delta: 'lo!' },
  { type: 'text-end', id: 'p1' },
  // V4 finish reason is an object ({ unified, raw }); a plain 'stop' string
  // normalizes to 'other'. streamText re-flattens .finishReason back to 'stop'.
  { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 12 }, outputTokens: { total: 4 } } },
];

function collect(session: HarnessSession): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
  return events;
}

describe('HarnessSession', () => {
  // skillCatalog: without it buildAiTools scans the real ~/.claude and the tool set depends on the machine.
  const opts = { sessionId: 's-1', cwd: 'C:/x', harness: ASSISTANT_PRESET, binding: { providerId: 'openrouter', modelId: 'm' }, skillCatalog: EMPTY_SKILL_CATALOG };

  it.each(['send', 'skill', 'compact', 'clear', 'binding', 'splice'] as const)('refuses %s before startup can mutate model history', async (kind) => {
    const model = vi.fn(async () => mockModel(TEXT_FINISH) as any);
    const session = new HarnessSession({ ...opts, assertReady: () => { throw new Error('still initializing'); } }, model);
    session.seedHistory([{ role: 'user', content: 'saved history' }]);
    const before = JSON.stringify((session as any).history);
    const events = collect(session);
    if (kind === 'clear') expect(() => session.clearHistory()).toThrow('still initializing');
    else if (kind === 'binding') expect(() => session.setBinding({ providerId: 'other', modelId: 'other' })).toThrow('still initializing');
    else {
      const call = kind === 'splice' ? session.spliceNotice('unaccepted report')
        : kind === 'send' ? session.send('unsent draft') : kind === 'compact' ? session.compactNow()
        : session.runSkill({ skillId: 'test', displayName: 'Test', body: 'unsent skill' });
      await expect(call).rejects.toThrow('still initializing');
    }
    expect(JSON.stringify((session as any).history)).toBe(before);
    expect((session as any).servedSkills.has('test')).toBe(false);
    expect(events).toEqual([]);
    expect(model).not.toHaveBeenCalled();
  });

  it('attaches finalized MCP inventory while startup is blocked without changing saved text', () => {
    const session = new HarnessSession({ ...opts, assertReady: () => { throw new Error('still initializing'); } }, async () => mockModel(TEXT_FINISH) as any);
    session.seedHistory([{ role: 'user', content: 'saved text' }]);
    const before = session.assemblyDigest();
    const wanted = [{ id: 'connected', label: 'Connected tools', tools: [], call: async () => ({ text: 'ok', isError: false }) }];
    session.setMcpServers(wanted);
    expect((session as any).opts.mcpServers).toBe(wanted);
    expect(session.assemblyDigest()).not.toBe(before);
    expect((session as any).history).toEqual([{ role: 'user', content: 'saved text' }]);
  });

  it('does not replace tool inventory under an active model turn', () => {
    const session = new HarnessSession(opts, async () => mockModel(TEXT_FINISH) as any);
    (session as any).abort = new AbortController();
    expect(() => session.setMcpServers([])).toThrow('reply is being written');
    expect((session as any).opts.mcpServers).toBeUndefined();
  });

  it('send() emits user-message, merged-partId assistant-text deltas, and turn-complete with usage', async () => {
    const session = new HarnessSession(opts, async () => mockModel(TEXT_FINISH) as any);
    const events = collect(session);
    await session.send('hi');
    const types = events.map((e) => e.type);
    expect(types[0]).toBe('user-message');
    expect(looseData(events[0]).text).toBe('hi');
    const textEvents = events.filter((e) => e.type === 'assistant-text');
    expect(textEvents.length).toBeGreaterThanOrEqual(2);            // streamed as deltas, not one block
    expect(textEvents.every((e) => e.data.partId)).toBe(true);      // every delta carries the partId
    expect(textEvents.map((e) => e.data.text).join('')).toBe('Hello!');
    const done = events.find((e) => e.type === 'turn-complete')!;
    expect(done.data.usage).toMatchObject({ inputTokens: 12, outputTokens: 4 });
    expect(done.data.model).toBe('m');
    expect(typeof done.data.usage!.tokensPerSecond).toBe('number');
    expect(done.data.stopReason).toBe('end_turn');                  // 'stop' maps to CC's normal-completion name
  });

  it('a factory/stream failure emits session-error (never a hang) and ends the turn', async () => {
    const session = new HarnessSession(opts, async () => { throw new Error('OpenRouter needs an API key — add one in Settings → Providers.'); });
    const events = collect(session);
    await session.send('hi');
    const err = events.find((e) => e.type === 'session-error')!;
    expect(err.data.text).toMatch(/API key/);
    expect(events.find((e) => e.type === 'turn-complete')).toBeUndefined();
  });

  it('interrupt() aborts and emits user-interrupt instead of session-error', async () => {
    const never = new ReadableStream({ start() { /* never enqueues, never closes */ } });
    // WHY a started flag instead of a 30 ms pause: the pause only guessed that the turn had reached the
    // model; on a busy machine interrupt() could land before the stream existed, which is a different path.
    let streamOpened = false;
    const model = new MockLanguageModelV4({ doStream: async () => { streamOpened = true; return { stream: never as any }; } });
    const session = new HarnessSession(opts, async () => model as any);
    const events = collect(session);
    const sendP = session.send('hi');
    // WHY 5 s: vi.waitFor defaults to 1 s, which a loaded CI machine can overrun.
    await vi.waitFor(() => expect(streamOpened).toBe(true), { timeout: 5000 });
    session.interrupt();
    await sendP;
    expect(events.some((e) => e.type === 'user-interrupt')).toBe(true);
    expect(events.some((e) => e.type === 'session-error')).toBe(false);
  });

  it('conversation history accumulates across turns (second call sees first exchange)', async () => {
    const seen: any[] = [];
    const factory = async () => new MockLanguageModelV4({
      doStream: async (req: any) => { seen.push(req.prompt); return { stream: simulateReadableStream({ chunks: asParts(TEXT_FINISH) }) }; },
    }) as any;
    const session = new HarnessSession(opts, factory);
    collect(session);
    await session.send('first');
    await session.send('second');
    const secondPrompt = JSON.stringify(seen[1]);
    expect(secondPrompt).toContain('first');
    expect(secondPrompt).toContain('Hello!');
    expect(secondPrompt).toContain('second');
  });

  it('reasoning-delta emits assistant-thinking WITH text (the reducer reasoning path)', async () => {
    const REASON_THEN_TEXT = [
      { type: 'stream-start', warnings: [] },
      { type: 'reasoning-start', id: 'r1' },
      { type: 'reasoning-delta', id: 'r1', delta: 'thinking...' },
      { type: 'reasoning-end', id: 'r1' },
      { type: 'text-start', id: 'p1' },
      { type: 'text-delta', id: 'p1', delta: 'Answer' },
      { type: 'text-end', id: 'p1' },
      { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
    ];
    const session = new HarnessSession(opts, async () => mockModel(REASON_THEN_TEXT) as any);
    const events = collect(session);
    await session.send('hi');
    const think = events.find((e) => e.type === 'assistant-thinking')!;
    expect(think.data.text).toBe('thinking...');
    expect(think.data.partId).toBeTruthy();
  });

  it('an error PART mid-stream emits session-error and ends the turn (distinct from a factory throw)', async () => {
    const ERROR_MIDSTREAM = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'p1' },
      { type: 'text-delta', id: 'p1', delta: 'partial ' },
      { type: 'error', error: new Error('upstream 502 from the provider') },
    ];
    const session = new HarnessSession(opts, async () => mockModel(ERROR_MIDSTREAM) as any);
    const events = collect(session);
    await session.send('hi');
    const err = events.find((e) => e.type === 'session-error')!;
    expect(err.data.text).toMatch(/502/);
    expect(events.some((e) => e.type === 'user-interrupt')).toBe(false);   // an error is not an interrupt
    expect(events.find((e) => e.type === 'turn-complete')).toBeUndefined();
  });

  // The catch's own push uses the same emptiness rule as every other assistant
  // push (trim()): a whitespace-only partial before an error must not become a
  // blank assistant message live, which a resume would then not reproduce.
  it('a whitespace-only partial before a mid-stream error adds no assistant message', async () => {
    const ERROR_AFTER_WHITESPACE = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'p1' },
      { type: 'text-delta', id: 'p1', delta: '\n  \n' },
      { type: 'error', error: new Error('upstream 502 from the provider') },
    ];
    const session = new HarnessSession(opts, async () => mockModel(ERROR_AFTER_WHITESPACE) as any);
    const events = collect(session);
    await session.send('hi');
    expect(events.some((e) => e.type === 'session-error')).toBe(true);
    expect(((session as any).history as any[]).some((m) => m.role === 'assistant')).toBe(false);
  });

  // A fullStream 'error' part can carry a plain object; String() on it gives
  // '[object Object]' and discards the real detail.
  it('an error PART carrying a plain (non-Error) object surfaces its real detail, not [object Object]', async () => {
    const ERROR_MIDSTREAM_PLAIN_OBJECT = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'p1' },
      { type: 'text-delta', id: 'p1', delta: 'partial ' },
      {
        type: 'error',
        // A plain object, NOT `new Error(...)` — this is the shape that broke.
        error: {
          name: 'AI_APICallError',
          statusCode: 402,
          message: 'This request requires more credits, or fewer max_tokens. '
            + 'You requested up to 65536 tokens, but can only afford 29029.',
          data: {
            error: {
              message: 'This request requires more credits, or fewer max_tokens. '
                + 'You requested up to 65536 tokens, but can only afford 29029.',
              code: 402,
            },
          },
        },
      },
    ];
    const session = new HarnessSession(opts, async () => mockModel(ERROR_MIDSTREAM_PLAIN_OBJECT) as any);
    const events = collect(session);
    await session.send('hi');
    const err = events.find((e) => e.type === 'session-error')!;
    expect(err.data.text).not.toBe('[object Object]');
    expect(err.data.text).toMatch(/more credits/);
    expect(err.data.text).toMatch(/402/);
  });

  // streamText's default onError console.errors the raw object (headers can
  // include a cookie), so the harness must pass its own.
  it('a stream error never lets the SDK dump the raw object to console — logging stays bounded and string-only', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ERROR_MIDSTREAM = [
        { type: 'stream-start', warnings: [] },
        {
          type: 'error',
          error: {
            statusCode: 402,
            message: 'This request requires more credits, or fewer max_tokens.',
            responseHeaders: { 'set-cookie': 'sess=abc123; Path=/; HttpOnly; Secure' },
          },
        },
      ];
      const session = new HarnessSession(opts, async () => mockModel(ERROR_MIDSTREAM) as any);
      await session.send('hi');
      expect(spy).toHaveBeenCalled();   // still visible — never silenced entirely
      for (const call of spy.mock.calls) {
        expect(call.length).toBe(1);
        expect(typeof call[0]).toBe('string');       // never the raw object
        expect(call[0]).not.toContain('set-cookie');  // never a response header
        expect(call[0].length).toBeLessThan(500);     // bounded, not a multi-line dump
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('a wrapped provider error surfaces the ACTIONABLE detail, not the generic wrapper', async () => {
    // OpenRouter's shape: an AI_RetryError wrapping an AI_APICallError whose real
    // reason is at responseBody error.metadata.raw.
    const apiErr: any = new Error('Provider returned error');
    apiErr.name = 'AI_APICallError';
    apiErr.statusCode = 429;
    apiErr.responseBody = JSON.stringify({
      error: {
        message: 'Provider returned error', code: 429,
        metadata: { raw: 'moonshotai/kimi-k3 is temporarily rate-limited upstream. Please retry shortly, or add your own key.' },
      },
    });
    const retryErr: any = new Error('Failed after 3 attempts. Last error: Provider returned error');
    retryErr.name = 'AI_RetryError';
    retryErr.lastError = apiErr;

    const session = new HarnessSession(opts, async () => { throw retryErr; });
    const events = collect(session);
    await session.send('hi');
    const err = events.find((e) => e.type === 'session-error')!;
    expect(err.data.text).toMatch(/rate-limited upstream/);
    expect(err.data.text).toMatch(/add your own key/);
    expect(err.data.text).toMatch(/429/);
    expect(err.data.text).not.toMatch(/Failed after 3 attempts/); // the useless wrapper is gone
  });

  describe('describeProviderError', () => {
    it('unwraps AI_RetryError → responseBody error.metadata.raw (OpenRouter)', () => {
      const api: any = new Error('Provider returned error');
      api.statusCode = 402;
      api.responseBody = JSON.stringify({ error: { metadata: { raw: 'Insufficient credits.' } } });
      const retry: any = new Error('Failed after 3 attempts.'); retry.lastError = api;
      expect(describeProviderError(retry)).toBe('Insufficient credits. (provider error 402)');
    });
    it('falls back to error.message when there is no metadata.raw', () => {
      const api: any = new Error('x'); api.statusCode = 400;
      api.responseBody = JSON.stringify({ error: { message: 'model not found' } });
      expect(describeProviderError(api)).toBe('model not found (provider error 400)');
    });
    it('reads a pre-parsed .data body', () => {
      const api: any = new Error('x'); api.statusCode = 401;
      api.data = { error: { message: 'invalid api key' } };
      expect(describeProviderError(api)).toBe('invalid api key (provider error 401)');
    });
    it('falls back to the raw message for a non-HTTP error (network, etc.)', () => {
      expect(describeProviderError(new Error('fetch failed'))).toBe('fetch failed');
      expect(describeProviderError(undefined)).toBe('The model request failed.');
    });
  });

  it('distinct text partIds are preserved per delta (deltas are not all merged under one id)', async () => {
    const TWO_PARTS = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'p1' },
      { type: 'text-delta', id: 'p1', delta: 'one' },
      { type: 'text-end', id: 'p1' },
      { type: 'text-start', id: 'p2' },
      { type: 'text-delta', id: 'p2', delta: 'two' },
      { type: 'text-end', id: 'p2' },
      { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
    ];
    const session = new HarnessSession(opts, async () => mockModel(TWO_PARTS) as any);
    const events = collect(session);
    await session.send('hi');
    const textEvents = events.filter((e) => e.type === 'assistant-text');
    expect(textEvents.map((e) => ({ id: e.data.partId, t: e.data.text }))).toEqual([
      { id: 'p1', t: 'one' },
      { id: 'p2', t: 'two' },
    ]);
  });

  it('send() while a turn is in flight rejects (callers must serialize)', async () => {
    const never = new ReadableStream({ start() { /* never closes — first turn stays in flight */ } });
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: never as any }) });
    const session = new HarnessSession(opts, async () => model as any);
    collect(session);
    const first = session.send('first');   // deliberately NOT awaited — stays in flight
    await expect(session.send('second')).rejects.toThrow(/serialize/i);
    // Clean up the dangling first turn so it doesn't leak into other tests.
    session.interrupt();
    await first;
  });
});
