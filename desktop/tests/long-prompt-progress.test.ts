// While a local model reads a long prompt, llama.cpp streams progress readings and, at the end, reply speed. Everything here goes through
// the same door the app uses: the wrapped fetch (withPrefillProgress) and a real HarnessSession.
// The payloads are REAL captures (b9992 progress, b10665 timings): a contract with an outside server, so not invented to suit our parser.
import { describe, it, expect, vi } from 'vitest';
import { MockLanguageModelV4 } from 'ai/test';
import {
  parseProgressChunk, parseTimingsChunk, scanPrefillProgress, withPrefillProgress, toReport,
} from '../src/main/providers/prefill-progress';
import { HarnessSession } from '../src/main/harness/harness-session';
import { ASSISTANT_PRESET } from '../src/shared/harness-manifest';
import { resolveProfile } from '../src/main/harness/capability-profile';
import { prefillLabel } from '../src/renderer/components/ThinkingIndicator';
import type { TranscriptEvent } from '../src/shared/types';
import { EMPTY_SKILL_CATALOG } from './helpers/harness-fakes';

const REAL_SEQUENCE = [
  { total: 5519, cache: 0, processed: 0, time_ms: 0 },
  { total: 5519, cache: 0, processed: 2048, time_ms: 5838 },
  { total: 5519, cache: 0, processed: 4096, time_ms: 11373 },
  { total: 5519, cache: 0, processed: 5003, time_ms: 14691 },
  { total: 5519, cache: 0, processed: 5515, time_ms: 16270 },
  { total: 5519, cache: 0, processed: 5519, time_ms: 16440 },
];
const PROGRESS_FRAMES = REAL_SEQUENCE.map((p) => ({
  choices: [{ finish_reason: null, index: 0, delta: { role: 'assistant', content: null } }], object: 'chat.completion.chunk', prompt_progress: p,
}));
const WITH_USAGE = {
  choices: [], object: 'chat.completion.chunk', usage: { completion_tokens: 24, prompt_tokens: 15, total_tokens: 39 },
  timings: { cache_n: 0, prompt_n: 15, prompt_ms: 178.45, prompt_per_second: 84.05715886803026, predicted_n: 24, predicted_ms: 608.126, predicted_per_second: 37.821109441135555 },
};
const NO_USAGE = {
  choices: [{ finish_reason: 'length', index: 0, delta: {} }], object: 'chat.completion.chunk',
  timings: { cache_n: 11, prompt_n: 4, prompt_ms: 81.064, prompt_per_second: 49.34372841211882, predicted_n: 24, predicted_ms: 623.098, predicted_per_second: 36.91233160754809 },
};
const CONTENT = { choices: [{ finish_reason: null, index: 0, delta: { content: 'pong' } }], object: 'chat.completion.chunk' };
const SPEED = { promptPerSecond: 84.05715886803026, generatePerSecond: 37.821109441135555 };

const enc = new TextEncoder();
const sse = (chunks: object[], trailing = true) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + (trailing ? 'data: [DONE]\n\n' : '');
const streamOf = (...parts: string[]) => new ReadableStream<Uint8Array>({ start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); } });
/** Run a body through scanPrefillProgress and return both kinds of reading. */
async function scan(body: ReadableStream<Uint8Array>) {
  const progress: number[] = []; const replies: unknown[] = [];
  await scanPrefillProgress(body, (p) => progress.push(p.processed), (t) => replies.push(t));
  return { progress, replies };
}

describe('reading the server\'s progress stream', () => {
  it('reports every reading in order, also when one is split across network chunks', async () => {
    expect((await scan(streamOf(sse(PROGRESS_FRAMES)))).progress).toEqual([0, 2048, 4096, 5003, 5515, 5519]);
    const full = sse([PROGRESS_FRAMES[1]], false);
    // WHY: TCP does not respect JSON boundaries; a naive per-read parse loses this reading.
    expect((await scan(streamOf(full.slice(0, 30), full.slice(30)))).progress).toEqual([2048]);
  });

  it('stays silent for servers that send no progress, or no event stream at all', async () => {
    expect(await scan(streamOf(sse([{ choices: [{ delta: { content: 'hello' } }] }])))).toEqual({ progress: [], replies: [] });
    expect(await scan(streamOf('<html>nope</html>'))).toEqual({ progress: [], replies: [] });
  });

  it('parses a real chunk, and shrugs off junk and unusable totals', () => {
    expect(parseProgressChunk(PROGRESS_FRAMES[1])).toEqual({ total: 5519, cache: 0, processed: 2048, timeMs: 5838 });
    // WHY: a reading with no total would divide by zero later; this parser runs on a copy of a live response so it must never throw.
    for (const junk of [null, undefined, 'nope', 42, {}, { prompt_progress: 'no' }, CONTENT,
      { prompt_progress: { total: 0, processed: 0 } }, { prompt_progress: { processed: 5 } }]) expect(parseProgressChunk(junk)).toBeNull();
  });
});

describe('the wrapped fetch must not disturb the SDK', () => {
  const frames = [CONTENT, WITH_USAGE];
  const serve = (body: string, status = 200) => (async () => new Response(body, { status })) as any;

  it('hands the caller the body byte-for-byte while both kinds of reading are delivered', async () => {
    const progress: number[] = []; const replies: unknown[] = [];
    const wrapped = withPrefillProgress(serve(sse([...PROGRESS_FRAMES, ...frames])), (p) => progress.push(p.processed), (t) => replies.push(t));
    const res = await wrapped('http://x/v1/chat/completions' as any);
    expect(await res.text()).toBe(sse([...PROGRESS_FRAMES, ...frames]));
    await vi.waitFor(() => expect(replies).toEqual([SPEED]));
    expect(progress).toEqual([0, 2048, 4096, 5003, 5515, 5519]);
  });

  it('does not wrap errors, and does not tee at all when nobody listens', async () => {
    const wrapped = withPrefillProgress(serve('boom', 500), () => { throw new Error('must not run'); });
    const res = await wrapped('http://x' as any);
    expect([res.status, await res.text()]).toEqual([500, 'boom']);
    const base = serve('x');
    expect(withPrefillProgress(base)).toBe(base);
    // Either listener alone must still get its readings (a tee is needed when ANY listener exists).
    const progress: number[] = []; const replies: unknown[] = [];
    await (await withPrefillProgress(serve(sse(PROGRESS_FRAMES)), (p) => progress.push(p.processed))('http://x' as any)).text();
    await (await withPrefillProgress(serve(sse(frames)), undefined, (t) => replies.push(t))('http://x' as any)).text();
    await vi.waitFor(() => { expect(progress).toHaveLength(6); expect(replies).toEqual([SPEED]); });
  });
});

describe('how much of the work is done, and how long is left', () => {
  const r = (total: number, cache: number, processed: number, timeMs: number, prev?: Parameters<typeof toReport>[1]) =>
    toReport({ total, cache, processed, timeMs }, prev);

  it('measures only the new work, never the cached start of the prompt', () => {
    // [total, cache, processed, expected newTotal, expected newProcessed]
    const cases: Array<[number, number, number, number, number]> = [
      [5519, 0, 2048, 5519, 2048],           // cold prompt: new work IS the whole prompt
      [10_000, 9_000, 9_500, 1_000, 500],    // warm: against the uncached remainder
      [13_470, 13_466, 13_466, 4, 0],        // real warm first reading: cached tokens count as processed
      [10_000, 9_000, 500, 1_000, 500],      // a build that counts from the cache instead
      [10_000, 9_000, 10_000, 1_000, 1_000], // never past 100% of the new work
    ];
    for (const [t, c, p, nt, np] of cases) {
      const rep = r(t, c, p, 1_000);
      expect([rep.newTotal, rep.newProcessed]).toEqual([nt, np]);
      expect(rep.fraction).toBeCloseTo(nt ? np / nt : 1, 5);
    }
    expect(r(100, 0, 120, 500)).toMatchObject({ fraction: 1, etaMs: 0 }); // clamps; never negative time
    const full = r(10_000, 10_000, 10_000, 0); // WHY: a fully cached prompt is complete, not 0/0
    expect(full.fraction).toBe(1);
    expect(Number.isFinite(full.newTotal)).toBe(true);
  });

  it('projects the remaining time from the rate of real work, with none before anything is done', () => {
    expect(r(5519, 0, 0, 0).etaMs).toBeNull();
    const cold = r(5519, 0, 2048, 5838).etaMs!;
    expect(cold).toBeGreaterThan(8_000); expect(cold).toBeLessThan(11_000); // real finish left ~10.6s
    // WHY: counting 9,000 free cached tokens as work would promise an impossible finish; 500 new in 1s, 500 left => 1s.
    expect(r(10_000, 9_000, 9_500, 1_000).etaMs).toBe(1_000);
  });

  it('uses the latest batch\'s speed, never more optimistic than the average, and ignores another stream\'s reading', () => {
    // Real readings, 13,470-token prompt on a 27B model; the first token came at 88,142 ms and each batch costs more than the last.
    const [, b1, b2] = [9295, 21_718, 34_537].map((t, i) => ({ total: 13_470, cache: 0, processed: 2048 * (i + 1), timeMs: t }));
    const actualLeft = 88_142 - b2.timeMs;
    const averaged = toReport(b2).etaMs!; const latest = toReport(b2, b1).etaMs!;
    expect(latest).toBeGreaterThan(averaged);
    expect(Math.abs(latest - actualLeft)).toBeLessThan(Math.abs(averaged - actualLeft));
    const fast = { ...b1, processed: 6144, timeMs: 22_000 };
    expect(toReport(fast, b1).etaMs).toBe(toReport(fast).etaMs);
    expect(toReport(b2, { total: 900, cache: 0, processed: 100, timeMs: 50 }).etaMs).toBe(averaged);
  });

  it('only says 100% when finished, rounds down, and clamps over-reporting', () => {
    // Number-only patterns: wording is not the point, the percentage is.
    const pct = (promptTokens: number, processed: number) => prefillLabel({ promptTokens, processed, source: 'prompt' }).match(/(\d+)%/)?.[1];
    expect(pct(5519, 5515)).toBe('99'); // the real captured non-final reading must not look done
    expect(pct(5519, 5519)).toBe('100');
    expect(pct(2000, 1999)).toBe('99');
    expect(pct(2000, 1)).toBe('0');
    expect(pct(100, 130)).toBe('100');
    expect(prefillLabel({ promptTokens: 5519, source: 'prompt' })).not.toMatch(/%/); // no reading yet: the count alone
  });
});

describe('the reply-speed reading', () => {
  it('reads the exact rates from either final frame, and keeps one rate when the other is unusable', () => {
    expect(parseTimingsChunk(WITH_USAGE)).toEqual(SPEED);
    expect(parseTimingsChunk(NO_USAGE)).toEqual({ promptPerSecond: 49.34372841211882, generatePerSecond: 36.91233160754809 });
    expect(parseTimingsChunk(CONTENT)).toBeNull();
    const t = WITH_USAGE.timings;
    // WHY: a fully cached prompt gives a zero prompt rate; dropping the pair would blank the speed line for a reply that really ran.
    for (const bad of [undefined, 0, -1, Infinity, NaN, null, 'fast']) {
      expect(parseTimingsChunk({ timings: { ...t, prompt_per_second: bad } })).toEqual({ generatePerSecond: SPEED.generatePerSecond });
      expect(parseTimingsChunk({ timings: { ...t, predicted_per_second: bad } })).toEqual({ promptPerSecond: SPEED.promptPerSecond });
      expect(parseTimingsChunk({ timings: { prompt_per_second: bad, predicted_per_second: bad } })).toBeNull();
    }
    for (const junk of [null, undefined, 42, 'x', [], { timings: 'soon' }, { timings: null }]) expect(parseTimingsChunk(junk)).toBeNull();
  });

  it('reports once per finished completion, the last reading wins, and a missing block clears the old number', async () => {
    expect((await scan(streamOf(sse([CONTENT, CONTENT, WITH_USAGE])))).replies).toEqual([SPEED]);
    expect((await scan(streamOf(sse([NO_USAGE, WITH_USAGE])))).replies).toEqual([SPEED]);
    expect((await scan(streamOf(sse([CONTENT, CONTENT])))).replies).toEqual([null]);
  });

  it('says nothing about a body that was not a completion, or one that aborted mid-reply', async () => {
    expect((await scan(streamOf(sse([{ data: [{ id: 'a', status: { value: 'loaded' } }] }])))).replies).toEqual([]);
    // WHY: the frame must be consumed BEFORE the error, or error() throws the queue away and the test passes without reaching the abort branch.
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; c.enqueue(enc.encode(sse([CONTENT], false))); } });
    const replies: unknown[] = [];
    const scanning = scanPrefillProgress(body, undefined, (t) => replies.push(t));
    // settle: let the scan consume the queued frame before the stream errors
    await new Promise((r) => setTimeout(r, 5));
    ctrl.error(new Error('aborted'));
    await scanning;
    expect(replies).toEqual([]);
  });
});

describe('a session reading a long prompt', () => {
  const okStream = (delayMs: number) => new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        async start(c) {
          await new Promise((r) => setTimeout(r, delayMs));
          c.enqueue({ type: 'stream-start', warnings: [] });
          c.enqueue({ type: 'text-start', id: 'p1' });
          c.enqueue({ type: 'text-delta', id: 'p1', delta: 'ok' });
          c.enqueue({ type: 'text-end', id: 'p1' });
          c.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } });
          c.close();
        },
      }) as any,
    }),
  });
  const turn = async (extra: object, model: MockLanguageModelV4, onOpts: (opts: any) => void) => {
    const session = new HarnessSession(
      { skillCatalog: EMPTY_SKILL_CATALOG, sessionId: 's-1', cwd: '/tmp/x', harness: ASSISTANT_PRESET,
        binding: { providerId: 'local', modelId: 'Qwen3.5-122B' }, retryDelays: [], ...extra } as any,
      async (_b, opts: any) => { onOpts(opts); return model as any; },
    );
    const events: TranscriptEvent[] = [];
    session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
    await session.send('hi');
    return events;
  };

  it('keeps a slow but healthy read alive: steady progress re-arms the stall watchdog', async () => {
    // The first token comes at 1,800ms, three times the 600ms budget, so only progress every 40ms (15x margin) can save the turn.
    let timer: ReturnType<typeof setInterval> | undefined;
    const events = await turn({ prefillWarningMs: 600, stallCountdownMs: 600 }, okStream(1_800), (opts) => {
      let processed = 0;
      timer = setInterval(() => { processed += 200; opts?.onPrefillProgress?.({ total: 6000, cache: 0, processed, timeMs: processed }); }, 40);
      setTimeout(() => clearInterval(timer), 2_000);
    });
    clearInterval(timer);
    expect(events.some((e) => e.type === 'session-error')).toBe(false);
    expect(events.some((e) => e.type === 'turn-complete')).toBe(true);
  });

  it('puts the live reading on screen for a LOCAL session (the re-arm itself works without a profile)', async () => {
    // One FINAL reading: the UI throttle always lets that through, so the test does not race its window.
    const events = await turn({ prefillWarningMs: 5_000, stallCountdownMs: 5_000,
      profile: resolveProfile({ providerType: 'local-engine', modelId: 'Qwen3.5-122B', contextLength: 131_072 }) }, okStream(300),
      (opts) => opts?.onPrefillProgress?.({ total: 6000, cache: 0, processed: 6000, timeMs: 3000 }));
    const reading = events.find((e) => (e.data as any)?.promptProcessing?.processed != null);
    expect((reading!.data as any).promptProcessing.processed).toBe(6000);
  });
});
