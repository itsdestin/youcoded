// The built-in read-aloud voice's own process (src/main/voice/tts-worker.ts), driven with a fake engine.
// Contract: sentences are spoken one at a time as chunks; at most a few are ahead of what the page has played (a bounded queue);
// one reading at a time; Stop is silent; a failing sentence is one error, never a crash.
import { describe, it, expect } from 'vitest';
import { TtsWorkerCore, TTS_AHEAD, createTtsEngine, type TtsWorkerOut } from '../src/main/voice/tts-worker';

function setup(opts: { fail?: (text: string) => boolean } = {}) {
  const sent: TtsWorkerOut[] = [];
  const made: string[] = [];
  const sids: Array<number | undefined> = [];
  const speeds: Array<number | undefined> = [];
  const core = new TtsWorkerCore({
    create: async () => ({ sampleRate: 22050, generate: (t: string, sid?: number, speed?: number) => { if (opts.fail?.(t)) throw new Error('engine said no'); made.push(t); sids.push(sid); speeds.push(speed); return new Float32Array([0.1, 0.2]); } }),
    send: (m) => sent.push(m),
    yieldTurn: () => Promise.resolve(),
  });
  return { core, sent, made, sids, speeds };
}
const chunks = (s: TtsWorkerOut[]) => s.filter((m): m is Extract<TtsWorkerOut, { type: 'chunk' }> => m.type === 'chunk');

describe('TtsWorkerCore: long text and bookkeeping', () => {
  // Owner report 2026-12-19: one very long "sentence" (a list line, a table row) went to the engine whole and held the voice for minutes under load.
  it('never hands the engine more than 250 characters at once, and every part keeps its sentence number', async () => {
    const { core, sent, made } = setup();
    const long = Array.from({ length: 80 }, (_, i) => `word${i},`).join(' '); // ~ 700 characters, no sentence end
    core.handle({ type: 'speak', readId: 'r1', sentences: ['Short one.', long, 'Last one.'], from: 0 });
    for (let n = 0, acked = -1; n < 500 && !sent.some((m) => m.type === 'done'); n++) { // the page acks each sound it has played
      const got = chunks(sent).length - 1; if (got > acked) { acked = got; core.handle({ type: 'ack', readId: 'r1', seq: got }); }
      await new Promise<void>((r) => setTimeout(r, 0));
    }
    await core.settled();
    expect(Math.max(...made.map((t) => t.length))).toBeLessThanOrEqual(250);
    expect(made.join(' ').replace(/\s+/g, ' ')).toContain('word79,');
    const cs = chunks(sent);
    expect(cs.map((c) => c.sentence)).toEqual([0, ...cs.filter((c) => c.sentence === 1).map(() => 1), 2]);
    expect(cs.filter((c) => c.sentence === 1).length).toBeGreaterThan(2);
    expect(cs.map((c) => c.seq)).toEqual(cs.map((_, i) => i));
    expect(sent.filter((m) => m.type === 'done')).toHaveLength(1);
  });
  // Real-engine check 2026-12-19 under load: a 220-character part took ~30 s to make, so the first sound must come from a short part.
  it('starts a reading with a short part (80 characters at most, cut at commas first) and keeps later parts to 150', async () => {
    const { core, sent, made } = setup();
    const clause = 'and then the next thing happens here'; // 36 chars
    const line = Array.from({ length: 12 }, (_, i) => `${clause} ${i}`).join(', ') + '.';
    core.handle({ type: 'speak', readId: 'r1', sentences: [line, line], from: 0 });
    for (let n = 0, acked = -1; n < 800 && !sent.some((m) => m.type === 'done'); n++) {
      const got = chunks(sent).length - 1; if (got > acked) { acked = got; core.handle({ type: 'ack', readId: 'r1', seq: got }); }
      await new Promise<void>((r) => setTimeout(r, 0));
    }
    await core.settled();
    expect(made[0].length).toBeLessThanOrEqual(80);
    expect(made[0]).toMatch(/[,;]$|\d$/); // ends at a clause, not mid-word
    for (const t of made.slice(1)) expect(t.length).toBeLessThanOrEqual(150);
    expect(made.slice(1).some((t) => t.length > 80)).toBe(true); // later parts are the bigger size
    expect(made.join(' ').split('happens').length - 1).toBe(24); // nothing lost
  });
  it('says "settled" exactly once for every speak, however it ended (done, stopped before it began, replaced)', async () => {
    const { core, sent } = setup();
    core.handle({ type: 'speak', readId: 'r1', sentences: ['A.'], from: 0 });
    core.handle({ type: 'stop', readId: 'r1' });
    core.handle({ type: 'speak', readId: 'r2', sentences: ['B.'], from: 0 });
    await core.settled();
    expect(sent.filter((m) => m.type === 'settled').map((m) => m.readId)).toEqual(['r1', 'r2']);
  });
});

describe('TtsWorkerCore', () => {
  it('speaks every sentence in order as chunks carrying the sample rate, then says done once', async () => {
    const { core, sent } = setup();
    core.handle({ type: 'speak', readId: 'r1', sentences: ['One.', 'Two.'], from: 0 });
    await core.settled();
    expect(chunks(sent).map((c) => [c.seq, c.sentence, c.sampleRate])).toEqual([[0, 0, 22050], [1, 1, 22050]]);
    expect(sent.filter((m) => m.type === 'done')).toEqual([{ type: 'done', readId: 'r1' }]);
  });

  it('speaks with the speaker the reading asked for, and the default speaker (Sarah, 3) when none was named', async () => {
    const { core, sids } = setup();
    core.handle({ type: 'speak', readId: 'r1', sentences: ['A.'], from: 0, sid: 9 });
    await core.settled();
    core.handle({ type: 'speak', readId: 'r2', sentences: ['B.'], from: 0 });
    await core.settled();
    expect(sids).toEqual([9, 3]);
  });

  it('starts at the sentence it is told to (resuming after Pause)', async () => {
    const { core, made } = setup();
    core.handle({ type: 'speak', readId: 'r1', sentences: ['A.', 'B.', 'C.'], from: 2 });
    await core.settled();
    expect(made).toEqual(['C.']);
  });

  it('never runs more than a few sentences ahead of what the page has played', async () => {
    const { core, sent, made } = setup();
    const sentences = Array.from({ length: 10 }, (_, i) => `S${i}.`);
    core.handle({ type: 'speak', readId: 'r1', sentences, from: 0 });
    await vi_waitFor(() => chunks(sent).length >= TTS_AHEAD);
    await settleTurns();
    expect(made.length).toBe(TTS_AHEAD);          // blocked, waiting for the page
    core.handle({ type: 'ack', readId: 'r1', seq: 0 });
    await vi_waitFor(() => made.length === TTS_AHEAD + 1);
    await settleTurns();
    expect(made.length).toBe(TTS_AHEAD + 1);      // exactly one more per acknowledgement
  });

  it('Stop ends the reading without a done or an error, and a new reading replaces an old one', async () => {
    const { core, sent } = setup();
    core.handle({ type: 'speak', readId: 'r1', sentences: Array.from({ length: 8 }, (_, i) => `S${i}.`), from: 0 });
    await vi_waitFor(() => chunks(sent).length >= TTS_AHEAD);
    core.handle({ type: 'stop', readId: 'r1' });
    await core.settled();
    expect(sent.some((m) => m.type === 'done' || m.type === 'error')).toBe(false);
    core.handle({ type: 'speak', readId: 'r2', sentences: ['New.'], from: 0 });
    await core.settled();
    expect(chunks(sent).filter((c) => c.readId === 'r2').length).toBe(1);
    expect(sent.filter((m) => m.type === 'done')).toEqual([{ type: 'done', readId: 'r2' }]);
  });

  it('a stop for some other reading changes nothing', async () => {
    const { core, sent } = setup();
    core.handle({ type: 'speak', readId: 'r1', sentences: ['One.'], from: 0 });
    core.handle({ type: 'stop', readId: 'other' });
    await core.settled();
    expect(sent.some((m) => m.type === 'done')).toBe(true);
  });

  it('a sentence the engine cannot make is one error for that reading, with the engine\'s own words', async () => {
    const { core, sent } = setup({ fail: (t) => t === 'Bad.' });
    core.handle({ type: 'speak', readId: 'r1', sentences: ['Fine.', 'Bad.', 'After.'], from: 0 });
    await core.settled();
    expect(sent.filter((m) => m.type === 'error')).toEqual([{ type: 'error', readId: 'r1', message: 'engine said no' }]);
    expect(sent.some((m) => m.type === 'done')).toBe(false);
  });

  it('a voice that will not load is one error, not a hang', async () => {
    const sent: TtsWorkerOut[] = [];
    const core = new TtsWorkerCore({ create: async () => { throw new Error('model missing'); }, send: (m) => sent.push(m), yieldTurn: () => Promise.resolve() });
    core.handle({ type: 'speak', readId: 'r1', sentences: ['x'], from: 0 });
    await core.settled();
    expect(sent.filter((m) => m.type !== 'settled')).toEqual([{ type: 'error', readId: 'r1', message: 'model missing' }]);
  });
});

// WHY these two helpers and not setTimeout: wait on the thing itself (test-suite hygiene); "settle" below only lets already-queued microtasks run.
import { vi } from 'vitest';
const vi_waitFor = (fn: () => boolean) => vi.waitFor(() => { if (!fn()) throw new Error('not yet'); });
const settleTurns = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe('the built-in voice engine loader', () => {
  // WHY: Electron's V8 memory cage refuses sherpa-onnx's default "external" sample buffers, so every reading
  // in the real app failed with "External buffers are not allowed" while plain-Node checks passed.
  it('asks sherpa-onnx for ordinary (non-external) sample buffers, which Electron accepts, and the speaker it was given', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const configs: any[] = [];
    class FakeOfflineTts {
      sampleRate = 24000;
      constructor(c: unknown) { configs.push(c); }
      generate(r: Record<string, unknown>) { requests.push(r); return { samples: new Float32Array([0.5]) }; }
    }
    const engine = await createTtsEngine('/nowhere', 'kokoro', (p: string) => (p.endsWith('.node') ? {} : { OfflineTts: FakeOfflineTts }));
    expect(Array.from(engine.generate('Hello.', 7, 1.5))).toEqual([0.5]);
    expect(requests[0]).toMatchObject({ text: 'Hello.', sid: 7, speed: 1.5, enableExternalBuffer: false });
    expect(engine.sampleRate).toBe(24000);
  });
  it('loads Kokoro: its model, voices, tokens and speech data, on two threads', async () => {
    const configs: any[] = [];
    class FakeOfflineTts { sampleRate = 24000; constructor(c: unknown) { configs.push(c); } generate() { return { samples: new Float32Array(0) }; } }
    await createTtsEngine('/u', 'kokoro', (p: string) => (p.endsWith('.node') ? {} : { OfflineTts: FakeOfflineTts }));
    const k = configs[0].model.kokoro;
    expect(k.model).toMatch(/kokoro-int8-en-v0_19[\\/]model\.int8\.onnx$/);
    expect(k.voices).toMatch(/voices\.bin$/); expect(k.tokens).toMatch(/tokens\.txt$/); expect(k.dataDir).toMatch(/espeak-ng-data$/);
    expect(configs[0].model.numThreads).toBe(2);
    expect(configs[0].model.vits).toBeUndefined();
  });
  it('loads the YouCoded basic voice (Kitten): its own model file, the same voices/tokens/speech-data names, no Kokoro config, two threads', async () => {
    const configs: any[] = [];
    class FakeOfflineTts { sampleRate = 24000; constructor(c: unknown) { configs.push(c); } generate() { return { samples: new Float32Array(0) }; } }
    await createTtsEngine('/u', 'basic', (p: string) => (p.endsWith('.node') ? {} : { OfflineTts: FakeOfflineTts }));
    const k = configs[0].model.kitten;
    expect(k.model).toMatch(/basic-voice[\\/]kitten-nano-en-v0_8-fp32[\\/]model\.fp32\.onnx$/);
    expect(k.voices).toMatch(/voices\.bin$/); expect(k.tokens).toMatch(/tokens\.txt$/); expect(k.dataDir).toMatch(/espeak-ng-data$/);
    expect(configs[0].model.kokoro).toBeUndefined();
    expect(configs[0].model.numThreads).toBe(2);
  });
  it('says so in plain words when the model cannot be opened (no silent fallback)', async () => {
    class Broken { constructor() { throw new Error('bad model file'); } }
    await expect(createTtsEngine('/u', 'basic', (p: string) => (p.endsWith('.node') ? {} : { OfflineTts: Broken }))).rejects.toThrow(/basic voice could not be loaded: bad model file/);
  });
});

describe('TtsWorkerCore: talking speed', () => {
  it('hands the engine the reading\'s speed on every part, 1.75 (the default) when none was sent, and holds a wild value inside 0.5-3', async () => {
    const { core, speeds } = setup();
    core.handle({ type: 'speak', readId: 'r1', sentences: ['One.', 'Two.'], from: 0, speed: 1.5 });
    await core.settled();
    core.handle({ type: 'speak', readId: 'r2', sentences: ['Three.'], from: 0 });
    await core.settled();
    core.handle({ type: 'speak', readId: 'r3', sentences: ['Four.'], from: 0, speed: 99 });
    await core.settled();
    core.handle({ type: 'speak', readId: 'r4', sentences: ['Five.'], from: 0, speed: Number.NaN });
    await core.settled();
    expect(speeds).toEqual([1.5, 1.5, 1.75, 3, 1.75]);
  });
});
