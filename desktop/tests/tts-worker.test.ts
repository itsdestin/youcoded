// The built-in read-aloud voice's own process (src/main/voice/tts-worker.ts), driven with a fake engine.
// Contract: sentences are spoken one at a time as chunks; at most a few are ahead of what the page has played (a bounded queue);
// one reading at a time; Stop is silent; a failing sentence is one error, never a crash.
import { describe, it, expect } from 'vitest';
import { TtsWorkerCore, TTS_AHEAD, createTtsEngine, type TtsWorkerOut } from '../src/main/voice/tts-worker';

function setup(opts: { fail?: (text: string) => boolean } = {}) {
  const sent: TtsWorkerOut[] = [];
  const made: string[] = [];
  const core = new TtsWorkerCore({
    create: async () => ({ sampleRate: 22050, generate: (t: string) => { if (opts.fail?.(t)) throw new Error('engine said no'); made.push(t); return new Float32Array([0.1, 0.2]); } }),
    send: (m) => sent.push(m),
    yieldTurn: () => Promise.resolve(),
  });
  return { core, sent, made };
}
const chunks = (s: TtsWorkerOut[]) => s.filter((m): m is Extract<TtsWorkerOut, { type: 'chunk' }> => m.type === 'chunk');

describe('TtsWorkerCore', () => {
  it('speaks every sentence in order as chunks carrying the sample rate, then says done once', async () => {
    const { core, sent } = setup();
    core.handle({ type: 'speak', readId: 'r1', sentences: ['One.', 'Two.'], from: 0 });
    await core.settled();
    expect(chunks(sent).map((c) => [c.seq, c.sentence, c.sampleRate])).toEqual([[0, 0, 22050], [1, 1, 22050]]);
    expect(sent.filter((m) => m.type === 'done')).toEqual([{ type: 'done', readId: 'r1' }]);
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
    expect(sent).toEqual([{ type: 'error', readId: 'r1', message: 'model missing' }]);
  });
});

// WHY these two helpers and not setTimeout: wait on the thing itself (test-suite hygiene); "settle" below only lets already-queued microtasks run.
import { vi } from 'vitest';
const vi_waitFor = (fn: () => boolean) => vi.waitFor(() => { if (!fn()) throw new Error('not yet'); });
const settleTurns = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe('the built-in voice engine loader', () => {
  // WHY: Electron's V8 memory cage refuses sherpa-onnx's default "external" sample buffers, so every reading
  // in the real app failed with "External buffers are not allowed" while plain-Node checks passed.
  it('asks sherpa-onnx for ordinary (non-external) sample buffers, which Electron accepts', async () => {
    const requests: Array<Record<string, unknown>> = [];
    class FakeOfflineTts {
      sampleRate = 22050;
      generate(r: Record<string, unknown>) { requests.push(r); return { samples: new Float32Array([0.5]) }; }
    }
    const engine = await createTtsEngine('/nowhere', (p: string) => (p.endsWith('.node') ? {} : { OfflineTts: FakeOfflineTts }));
    expect(Array.from(engine.generate('Hello.'))).toEqual([0.5]);
    expect(requests[0]).toMatchObject({ text: 'Hello.', enableExternalBuffer: false });
  });
});
