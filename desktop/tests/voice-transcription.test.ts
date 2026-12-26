// Turning speech into words, end to end on the computer's side: the speech worker (the re-hear loop that runs while someone talks)
// and the service that owns it (one ending per mic tap, the deadlines, the one-window rule). The shared grey-text rule is held by
// ast-grep rule voice-worker-uses-shared-sentence-split. The worker's engine and the service's worker are fakes: the only way to
// stage "it wedged", "it rewrote a word it already said" or "the engine is still loading". One test replays REAL recorded engine
// output (tests/fixtures/parakeet-rehear-ladder.json) because a hand-written fake always improves tidily.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as moduleApi from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  return { ...actual, createRequire: vi.fn(actual.createRequire) };
});
const electronHost = vi.hoisted(() => ({
  app: { getAppPath: vi.fn(() => ''), isPackaged: false },
  child: { postMessage: vi.fn(), kill: vi.fn(), on: vi.fn(), stderr: { on: vi.fn() } },
  fork: vi.fn(),
}));
vi.mock('electron', () => ({
  app: electronHost.app,
  utilityProcess: { fork: electronHost.fork },
  webContents: { fromId: () => ({ isDestroyed: () => false, once() {}, removeListener() {}, send() {} }) },
}));
import {
  VoiceWorkerCore, type RecognizerLike, type VoiceWorkerOutbound, type VoiceWorkerInbound, type SherpaModule,
  VOICE_SAMPLE_RATE, SPEECH_RMS_FLOOR as WORKER_FLOOR, PASS_GAP_MS, HARD_CUT_SECONDS,
  expectedPassMs, int16ToFloat32, joinSegments, loadSherpa, createRecognizer, runWorker,
} from '../src/main/voice/voice-worker';
import {
  VoiceService, passDeadlineMs, SPEECH_RMS_FLOOR as MIC_FLOOR, SILENCE_STOP_MS,
  type VoiceServiceToWorker, type VoiceWorkerHandle, type VoiceWorkerToService, type VoiceAssetsApi,
} from '../src/main/voice/voice-service';
import { VoiceAssets } from '../src/main/voice/voice-assets';
import { startVoice, getVoiceService, shutdownVoiceHandlers } from '../src/main/voice/voice-handlers';
import { addonPath, wrapperEntryPath } from '../src/main/voice/voice-pin';
import type { VoiceEvent } from '../src/shared/voice-types';

const LADDER = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'parakeet-rehear-ladder.json'), 'utf8'),
) as { passes: Array<{ seconds: number; text: string }> };

// ═══ the worker: what happens while somebody is talking ═══════════════════════════════════════════════════════════

/** `seconds` of sound at a steady loudness (a constant amplitude IS its own RMS, so loud and quiet are unambiguous). */
function sound(seconds: number, amplitude: number): Float32Array {
  return new Float32Array(Math.round(seconds * VOICE_SAMPLE_RATE)).fill(amplitude);
}
const LOUD = 0.2;
const QUIET = WORKER_FLOOR / 10;
function concat(...parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
/** One 0.1 s frame per amplitude: lets a test place a single quiet moment inside a long stretch of speech. */
const frames = (amps: number[]) => concat(...amps.map((a) => sound(0.1, a)));
const flush = () => new Promise((r) => { setImmediate(r); });

/** A worker whose recogniser answers by how much sound it got, and which fails the test's `overlapped()` if asked two questions at once. */
function makeHarness(answer: (seconds: number, call: number) => string) {
  const sent: VoiceWorkerOutbound[] = [];
  const scheduled: Array<{ fn: () => void; ms: number }> = [];
  const decodeLengths: number[] = [];
  let inFlight = false;
  let overlapped = false;
  let calls = 0;
  const recognizer: RecognizerLike = {
    async decode(samples) {
      if (inFlight) overlapped = true;
      inFlight = true;
      decodeLengths.push(samples.length / VOICE_SAMPLE_RATE);
      const text = answer(samples.length / VOICE_SAMPLE_RATE, calls);
      calls += 1;
      await Promise.resolve();
      inFlight = false;
      return text;
    },
  };
  let clock = 0;
  const core = new VoiceWorkerCore({
    create: async () => recognizer,
    send: (m) => { sent.push(m); },
    schedule: (fn, ms) => { scheduled.push({ fn, ms }); },
    now: () => { clock += 10; return clock; },
  });
  return {
    core, sent, scheduled, decodeLengths,
    overlapped: () => overlapped,
    runScheduled() { scheduled.shift()?.fn(); },
    partials: () => sent.flatMap((m) => (m.type === 'partial' ? [{ committed: m.committed, tail: m.tail }] : [])),
    finals: () => sent.flatMap((m) => (m.type === 'final' ? [{ text: m.text }] : [])),
    errors: () => sent.filter((m) => m.type === 'error'),
    passBegins: () => sent.flatMap((m) => (m.type === 'pass-begin' ? [m.segmentSeconds] : [])),
  };
}
async function ready(h: ReturnType<typeof makeHarness>) { h.core.start(); await flush(); }

/** A worker whose engine is still loading until the test releases (or rejects) it. */
function loadingWorker() {
  const sent: VoiceWorkerOutbound[] = [];
  const decodeLengths: number[] = [];
  let release: (r: RecognizerLike) => void = () => {};
  let reject: (e: Error) => void = () => {};
  let creates = 0;
  const core = new VoiceWorkerCore({
    create: () => { creates += 1; return new Promise<RecognizerLike>((res, rej) => { release = res; reject = rej; }); },
    send: (m) => { sent.push(m); },
    schedule: () => {},
  });
  return {
    core, sent, decodeLengths,
    creates: () => creates,
    finals: () => sent.filter((m) => m.type === 'final'),
    load: (text: string) => release({ async decode(s) { decodeLengths.push(s.length / VOICE_SAMPLE_RATE); return text; } }),
    fail: (message: string) => reject(new Error(message)),
  };
}

describe('the re-hear loop: when a stretch of speech is closed off', () => {
  // WHY the second pass: a closed stretch's sound is dropped, so the NEXT pass hears only the new 2 s; an open one re-hears everything.
  it.each([
    ['five seconds exactly is not "past five", however long the pause', 4, 1, false],
    ['past five seconds and a 0.8 s pause closes the stretch', 5.2, 0.8, true],
    ['a shorter pause is only a gap between words', 5.3, 0.7, false],
    ['a room with nobody speaking is never closed', 0, 9, false],
  ])('%s', async (_name, loud, quiet, closes) => {
    const h = makeHarness(() => 'Said.');
    await ready(h);
    h.core.audio(concat(sound(loud, LOUD), sound(quiet, QUIET)));
    await flush();
    h.runScheduled();
    h.core.audio(sound(2, LOUD));
    await flush();
    expect(h.decodeLengths[1]).toBeCloseTo(closes ? 2 : loud + quiet + 2, 5);
  });

  // WHY: a fifteen-second monologue has no pause, so it breaks at the quietest tenth of a second in the LAST second, never at a stopwatch.
  it.each([
    ['one quiet gap between words', 145, QUIET, 14.6],
    ['a frame below the speech floor beats loud ones', 143, WORKER_FLOOR / 2, 14.4],
    ['a whole loud second still breaks, at its least loud frame', 147, LOUD / 2, 14.8],
  ])('breaks a long monologue at %s', async (_name, at, amp, cutAt) => {
    const h = makeHarness(() => 'a very long sentence');
    await ready(h);
    const amps = new Array(150).fill(LOUD);
    amps[at] = amp;
    h.core.audio(frames(amps));
    const begin = h.passBegins()[0];
    expect(begin).toBeLessThan(HARD_CUT_SECONDS);
    expect(begin).toBeCloseTo(cutAt, 5);
    await flush();
    expect(h.partials()[0].tail).toBe('');
    h.runScheduled();
    await flush();
    expect(h.decodeLengths[1]).toBeCloseTo(15 - cutAt, 5); // what came after the cut starts the next sentence
  });

  it('promises the app a pass cost that matches the measured points and grows with length', () => {
    for (const [seconds, ms] of [[1, 44], [6, 155], [12, 282], [24, 563]]) expect(expectedPassMs(seconds)).toBeCloseTo(ms);
    expect(expectedPassMs(9)).toBeGreaterThan(expectedPassMs(3));
    expect(expectedPassMs(30)).toBeGreaterThan(expectedPassMs(24));
  });
});

describe('the re-hear loop: pacing', () => {
  it('runs one pass at a time, asks for the next only after the last finished, and idles when nothing new arrived', async () => {
    const h = makeHarness(() => 'words');
    await ready(h);
    for (let i = 0; i < 20; i += 1) h.core.audio(sound(0.1, LOUD)); // sound arriving far faster than the engine answers
    await flush();
    expect(h.overlapped()).toBe(false);
    expect(h.decodeLengths).toEqual([0.1]);
    expect(h.passBegins()).toEqual([0.1]);          // the length is announced before the pass starts
    expect(h.sent.some((m) => m.type === 'pass-end' && m.segmentSeconds === 0.1)).toBe(true);
    // One delay per completed pass — never a repeating alarm.
    expect(h.scheduled.map((s) => s.ms)).toEqual([PASS_GAP_MS]);

    h.core.audio(sound(0.1, LOUD)); // more sound arrives during the gap
    expect(h.decodeLengths).toHaveLength(1); // ...and nothing starts until the gap ends
    h.runScheduled();
    await flush();
    expect(h.decodeLengths[1]).toBeCloseTo(2.1, 5);
    expect(h.scheduled.map((s) => s.ms)).toEqual([PASS_GAP_MS]);

    // WHY: re-hearing an unchanged recording burned a core when the microphone died and kept the composer's give-up clock from running.
    h.runScheduled();
    await flush();
    expect(h.decodeLengths).toHaveLength(2);
    expect(h.scheduled).toEqual([]);
    h.core.audio(sound(0.1, LOUD)); // sound again: the loop picks straight back up
    await flush();
    expect(h.decodeLengths).toHaveLength(3);
  });

  it('accepts the microphone\'s raw 16-bit sound', async () => {
    const h = makeHarness(() => 'words');
    await ready(h);
    const ints = new Int16Array(VOICE_SAMPLE_RATE).fill(6553); // about 0.2 once scaled
    expect(int16ToFloat32(ints.buffer)[0]).toBeCloseTo(0.2, 2);
    h.core.handle({ type: 'audio', chunk: ints.buffer });
    await flush();
    expect(h.decodeLengths).toEqual([1]);
  });

  it('keeps every finished sentence, drops its sound, and a stop says the whole utterance exactly once', async () => {
    // Two finished sentences: with one, a worker that threw the old sentence away would look identical. The fourth answer is the
    // post-stop pass, which finishes the open sentence the way the real engine does.
    const said = ['First.', 'Second.', 'third bit', 'third bit, finished.'];
    const h = makeHarness((_s, call) => said[call] ?? '');
    await ready(h);
    h.core.audio(concat(sound(6, LOUD), sound(0.9, QUIET)));
    await flush();
    h.runScheduled();
    h.core.audio(concat(sound(6, LOUD), sound(0.9, QUIET)));
    await flush();
    h.runScheduled();
    h.core.audio(sound(2, LOUD));
    await flush();
    expect(h.partials()).toEqual([
      { committed: 'First.', tail: '' },
      { committed: 'First. Second.', tail: '' },
      { committed: 'First. Second.', tail: 'third bit' },
    ]);
    expect(h.decodeLengths.slice(0, 3)).toEqual([6.9, 6.9, 2]); // a closed sentence is never re-heard

    h.core.stop();
    h.core.stop(); // a second stop is nothing
    await flush();
    expect(h.finals()).toEqual([{ text: 'First. Second. third bit, finished.' }]);
    expect(h.passBegins()).toHaveLength(h.decodeLengths.length); // every pass, the closing one too, is announced

    // The next dictation starts clean: none of the last one's sentences come back.
    h.core.start();
    h.core.audio(sound(1, LOUD));
    h.core.stop();
    await flush();
    expect(h.finals()[1]).toEqual({ text: '' });
  });

  it('joins finished sentences with single spaces, ignoring empty or padded ones', () => {
    expect(joinSegments(['One.', '', '  Two.  ', 'Three.'])).toBe('One. Two. Three.');
  });
});

describe('the engine is still loading', () => {
  // WHY: loading takes about a minute the first time; tapping the mic on then off used to discard that load and leave the NEXT tap
  // waiting on one nothing would finish.
  it('a tap on-then-off keeps the load, and the next tap uses the loaded engine', async () => {
    const w = loadingWorker();
    w.core.start();
    w.core.stop();
    await flush();
    w.load('heard');
    await flush();
    // The host is told the engine is up even with nobody waiting: that message stops its sixty-second load clock.
    expect(w.sent.filter((m) => m.type === 'ready')).toHaveLength(1);
    w.core.start();
    w.core.audio(sound(1, LOUD));
    await flush();
    await flush();
    expect(w.creates()).toBe(1);             // the minute was not spent twice
    expect(w.decodeLengths).toEqual([1]);
  });

  it('sound that arrives during the load joins the very first pass', async () => {
    const w = loadingWorker();
    w.core.start();
    w.core.audio(sound(1, LOUD));
    w.core.audio(sound(1, LOUD));
    await flush();
    expect(w.decodeLengths).toEqual([]);   // nothing heard while loading
    w.load('two seconds');
    await flush();
    await flush();
    expect(w.decodeLengths).toEqual([2]);
  });

  // WHY: a stop during the load used to answer EMPTY at once because there was no engine yet: the first short dictation after launch
  // silently came back empty.
  it.each([
    ['returns what was said', true, 'hello world'],
    ['with nothing said still answers exactly once, empty', false, ''],
  ])('a stop during the load waits for the engine and %s', async (_name, spoke, expected) => {
    const w = loadingWorker();
    w.core.start();
    if (spoke) w.core.audio(sound(1, LOUD));
    w.core.stop();
    await flush();
    expect(w.finals()).toEqual([]);
    w.load('hello world');
    await flush();
    await flush();
    expect(w.finals()).toEqual([{ type: 'final', text: expected }]);
  });

  it('reports a failed load, in the engine\'s own words, as a load failure to whoever is waiting now', async () => {
    const w = loadingWorker();
    w.core.start();
    w.core.stop();
    await flush();
    w.core.start(); // second tap on the same load
    w.fail('sherpa-onnx.node: file too short');
    await flush();
    expect(w.sent.filter((m) => m.type !== 'final')).toEqual([{ type: 'error', stage: 'load', message: 'sherpa-onnx.node: file too short' }]);
  });
});

describe('stopping, cancelling and a failing engine', () => {
  it('stop with nothing heard still answers once, and cancel says nothing at all, even mid-sentence', async () => {
    const quiet = makeHarness(() => '');
    await ready(quiet);
    quiet.core.stop();
    await flush();
    expect(quiet.finals()).toEqual([{ text: '' }]);

    const h = makeHarness(() => 'half a sentence');
    await ready(h);
    h.core.audio(sound(2, LOUD));
    h.core.cancel();
    h.core.audio(sound(1, LOUD)); // the microphone is closed: later sound is ignored
    await flush();
    h.runScheduled();
    await flush();
    expect(h.finals()).toEqual([]);
    expect(h.partials()).toEqual([]);
    expect(h.decodeLengths).toHaveLength(1);
  });

  it('a long recording sent all at once is finished in pieces, never one huge pass', async () => {
    const h = makeHarness((_seconds, call) => `part ${call}.`);
    await ready(h);
    h.core.audio(sound(1, LOUD)); // a small first pass is in flight, as when slices arrive
    h.core.audio(sound(59, LOUD));
    h.core.stop();
    for (let i = 0; i < 30; i++) await flush();
    expect(Math.max(...h.decodeLengths)).toBeLessThanOrEqual(HARD_CUT_SECONDS);
    expect(h.passBegins().length).toBe(h.decodeLengths.length);
    expect(h.finals()).toEqual([{ text: h.decodeLengths.map((_, i) => `part ${i}.`).slice(1).join(' ') }]);
    expect(h.decodeLengths.slice(1).reduce((x, y) => x + y, 0)).toBeCloseTo(60, 5); // every sample heard once
  });

  // WHY: a pass still running from a cancelled session used to wake nobody, so a newer session stopped meanwhile was refused a pass
  // and its stop never got a `final` (20 s of "Finishing…", then the engine was killed as wedged).
  it('a new session stopped while a cancelled pass is still running still answers', async () => {
    const sent: VoiceWorkerOutbound[] = [];
    const pending: Array<(t: string) => void> = [];
    const core = new VoiceWorkerCore({
      create: async () => ({ decode: () => new Promise<string>((r) => { pending.push(r); }) }),
      send: (m) => { sent.push(m); },
      schedule: () => {},
    });
    core.start();
    await flush();
    core.audio(sound(1, LOUD));      // pass A starts
    core.cancel();                   // the user typed a key
    core.start();                    // …then talked again, briefly
    core.audio(sound(0.5, LOUD));
    core.stop();
    pending.shift()!('stale words'); // pass A finally lands
    await flush();
    expect(pending).toHaveLength(1); // the new session's last pass was started
    pending.shift()!('fresh words');
    await flush();
    expect(sent.filter((m) => m.type === 'final')).toEqual([{ type: 'final', text: 'fresh words' }]);
  });

  it('a final pass that throws still answers once with the settled words, and a cancelled final pass never speaks', async () => {
    let failFrom = 1;
    const h = makeHarness((_s, call) => { if (call >= failFrom) throw new Error('engine fell over'); return 'First.'; });
    await ready(h);
    h.core.audio(concat(sound(6, LOUD), sound(0.9, QUIET)));
    await flush();                     // 'First.' is settled
    h.core.audio(sound(1, LOUD));      // new sound waits for the gap
    h.core.stop();                     // no pass in flight: the final pass runs now, and throws
    await flush();
    expect(h.errors()).toHaveLength(1);
    expect(h.finals()).toEqual([{ text: 'First.' }]);

    const pending: Array<(t: string) => void> = [];
    const sent: VoiceWorkerOutbound[] = [];
    const core = new VoiceWorkerCore({
      create: async () => ({ decode: () => new Promise<string>((r) => { pending.push(r); }) }),
      send: (m) => { sent.push(m); },
      schedule: () => {},
    });
    failFrom = 99;
    core.start();
    await flush();
    core.audio(sound(1, LOUD));
    pending.shift()!('a');
    await flush();
    core.stop();                       // the final pass is now in flight
    core.cancel();                     // ...and the person typed instead
    pending.shift()!('late words');
    await flush();
    expect(sent.filter((m) => m.type === 'final')).toEqual([]);
  });

  it('a pass that throws is reported verbatim, once, however much more sound comes', async () => {
    const h = makeHarness(() => { throw new Error('onnxruntime ran out of memory'); });
    await ready(h);
    for (let i = 0; i < 3; i += 1) { h.core.audio(sound(1, LOUD)); await flush(); }
    expect(h.errors()).toEqual([{ type: 'error', stage: 'pass', message: 'onnxruntime ran out of memory' }]);
  });

  // WHY: stop() declines to run the final pass while one is in flight, so a pass that threw at that moment used to park the worker
  // forever and every sentence the user had already watched turn black died with the session.
  it('a stop waiting on a pass that fails still returns the words already settled', async () => {
    let fail = false;
    const said = ['The first sentence.', 'more words'];
    const h = makeHarness((_s, call) => {
      if (fail) throw new Error('engine fell over');
      return said[call] ?? '';
    });
    await ready(h);
    h.core.audio(concat(sound(6, LOUD), sound(0.9, QUIET)));
    await flush();
    h.runScheduled();
    fail = true;
    h.core.audio(sound(2, LOUD));
    const inFlight = flush();
    h.core.stop();
    await inFlight;
    await flush();
    expect(h.finals()).toHaveLength(1);
    expect(h.finals()[0].text).toContain('The first sentence.');
  });

  it('a recorded Parakeet session, including words the engine rewrites and full stops it takes back, ends with the whole utterance', async () => {
    // At seconds 4 and 10 the solid text SHRINKS because the engine retracted a full stop (measured; see voice-types.ts).
    const rows: Array<[string, string]> = [
      ['', 'And so'], ['', 'And so my fellow American'], ['And so, my fellow Americans.', ''],
      ['', 'And so, my fellow Americans ask'], ['', 'And so, my fellow Americans, ask not'],
      ['', 'And so, my fellow Americans, ask not what your'],
      ['And so, my fellow Americans, ask not what your country can do for you.', ''],
      ['And so, my fellow Americans, ask not what your country can do for you.', ''],
      ['And so, my fellow Americans, ask not what your country can do for you. Ask what you can do.', ''],
      ['And so, my fellow Americans, ask not what your country can do for you.', 'Ask what you can do for your'],
      ['And so, my fellow Americans, ask not what your country can do for you. Ask what you can do for your country.', ''],
    ];
    const byLength = new Map(LADDER.passes.map((p) => [p.seconds, p.text]));
    const h = makeHarness((seconds) => byLength.get(Math.round(seconds)) ?? '');
    await ready(h);
    for (let n = 1; n <= LADDER.passes.length; n += 1) {
      h.core.audio(sound(1, LOUD));
      h.runScheduled();
      await flush();
    }
    expect(h.partials()).toEqual(rows.map(([committed, tail]) => ({ committed, tail })));
    h.core.stop();
    await flush();
    expect(h.finals()).toEqual([{ text: LADDER.passes[LADDER.passes.length - 1].text }]);
  });
});

describe('configuring and loading the real engine', () => {
  const vocab = path.resolve(__dirname, '../resources/voice/parakeet-tdt-v3.vocab');
  function fakeSherpa() {
    const configs: unknown[] = [];
    const payloads: unknown[][] = [];
    const sherpa: SherpaModule = { OfflineRecognizer: { createAsync: async (config) => {
      configs.push(config);
      return {
        createStream: (...args: unknown[]) => { payloads.push(args); return { acceptWaveform() {} }; },
        decodeAsync: async () => {},
        getResult: () => ({ text: 'Original words.' }),
      };
    } } };
    return { sherpa, configs, payloads };
  }

  it('keeps an empty vocabulary on the original defaults, and a saved list gets conservative beam search with its own copy', async () => {
    const plain = fakeSherpa();
    await (await createRecognizer('/profile', plain.sherpa)).decode(sound(1, LOUD));
    expect(plain.configs[0]).not.toHaveProperty('decodingMethod');
    expect(plain.configs[0]).not.toHaveProperty('hotwordsScore');
    expect(plain.configs[0]).not.toHaveProperty('modelConfig.bpeVocab');
    expect(plain.payloads).toEqual([[]]);

    const h = fakeSherpa();
    const phrases = ['Destin', 'Zyphora', 'two words', 'Élodie'];
    const rec = await createRecognizer('/profile', h.sherpa, phrases, vocab);
    phrases[0] = 'Changed after start';
    expect(await rec.decode(sound(1, LOUD))).toBe('Original words.');
    await rec.decode(sound(2, LOUD));
    expect(h.configs[0]).toMatchObject({
      decodingMethod: 'modified_beam_search', maxActivePaths: 2, hotwordsScore: 0.5,
      modelConfig: { modelType: 'nemo_transducer', modelingUnit: 'bpe', bpeVocab: vocab },
    });
    expect(h.payloads).toEqual([['Destin/Zyphora/two words/Élodie'], ['Destin/Zyphora/two words/Élodie']]);
  });

  it('freezes the one-time configuration before queued audio and ignores later vocabulary messages', async () => {
    const h = fakeSherpa();
    const requireSpy = vi.mocked(moduleApi.createRequire).mockReturnValueOnce((() => h.sherpa) as unknown as NodeJS.Require);
    const sent: VoiceWorkerOutbound[] = [];
    let receive!: (event: { data: VoiceWorkerInbound }) => void;
    try {
      runWorker(path.resolve('/profile'), { on: (_event, cb) => { receive = cb; }, postMessage: (m) => sent.push(m) }, vocab);
      const phrases = ['Destin', 'two words'];
      receive({ data: { type: 'vocabulary', phrases } });
      receive({ data: { type: 'start' } });
      phrases[0] = 'Mutated';
      receive({ data: { type: 'vocabulary', phrases: ['Later save'] } });
      const pcm = new Int16Array(16000).fill(5000);
      receive({ data: { type: 'audio', chunk: pcm.buffer } });
      receive({ data: { type: 'stop' } });
      await vi.waitFor(() => expect(sent.filter((m) => m.type === 'final')).toHaveLength(1));
      expect(h.payloads).toEqual([['Destin/two words']]);
      receive({ data: { type: 'start' } });
      receive({ data: { type: 'audio', chunk: pcm.buffer } });
      receive({ data: { type: 'stop' } });
      await vi.waitFor(() => expect(sent.filter((m) => m.type === 'final')).toHaveLength(2));
      expect(h.configs).toHaveLength(1);
      expect(h.payloads.every((args) => args[0] === 'Destin/two words')).toBe(true);
    } finally { requireSpy.mockRestore(); }
  });

  it('refuses a missing or altered tokenizer before creating a native recognizer', async () => {
    const h = fakeSherpa();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-tokenizer-'));
    try {
      const asset = path.join(dir, 'bad.vocab');
      await expect(createRecognizer('/profile', h.sherpa, ['Destin'], asset)).rejects.toThrow('ENOENT');
      fs.writeFileSync(asset, 'wrong bytes');
      await expect(createRecognizer('/profile', h.sherpa, ['Destin'], asset)).rejects.toThrow('checksum');
      expect(h.configs).toEqual([]);
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
  });

  describe('loadSherpa: opening the downloaded engine', () => {
    let userData = '';
    beforeEach(() => {
      userData = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-voice-addon-'));
      fs.mkdirSync(path.dirname(addonPath(userData)), { recursive: true });
    });
    afterEach(() => { fs.rmSync(userData, { recursive: true, force: true, maxRetries: 3 }); });
    const messageOf = (fn: () => unknown) => { try { fn(); } catch (err) { return (err as Error).message; } return ''; };
    // The compiled half is stubbed (a genuine 20 MB native library has no business in a test suite); the JS half is real.
    const stubbedAddon = () => {
      const realRequire = createRequire(addonPath(userData));
      return (p: string) => (p.endsWith('.node') ? {} : realRequire(p));
    };

    it('names the exact file and passes the operating system\'s own explanation through, whether it is missing or cut short', () => {
      const missing = messageOf(() => loadSherpa(userData));
      expect(missing).toContain('Cannot find module');
      expect(missing).toContain(addonPath(userData));

      fs.writeFileSync(addonPath(userData), 'this is not a compiled library\n'); // exactly what a download cut short leaves behind
      const realReason = messageOf(() => createRequire(addonPath(userData))(addonPath(userData)));
      expect(realReason).not.toBe('');
      const message = messageOf(() => loadSherpa(userData));
      expect(message).toContain(realReason);
      expect(message).toContain(addonPath(userData));
      expect(message).not.toContain('LD_LIBRARY_PATH'); // that would be sherpa's own loader's misleading advice
    });

    it('reports the missing neighbour the JavaScript half actually failed on, and hands back what it exports when whole', () => {
      fs.writeFileSync(wrapperEntryPath(userData), "module.exports = require('./a-file-that-was-never-unpacked');\n");
      const message = messageOf(() => loadSherpa(userData, stubbedAddon()));
      expect(message).toContain(wrapperEntryPath(userData));
      expect(message).toContain('a-file-that-was-never-unpacked');

      fs.writeFileSync(wrapperEntryPath(userData), 'module.exports = { OfflineRecognizer: { createAsync: async () => ({}) } };\n');
      expect(typeof loadSherpa(userData, stubbedAddon()).OfflineRecognizer.createAsync).toBe('function');
    });
  });
});

// ═══ the service: exactly one ending per start ═══════════════════════════════════════════════════════════════════
// Every mic tap ends as `final` (words arrive) or `error` (what went wrong); zero endings leaves the composer listening forever, two
// paste the sentence twice. Cancel is the deliberate exception: it ends the session and says nothing.

class FakeWorker implements VoiceWorkerHandle {
  sent: VoiceServiceToWorker[] = [];
  killed = 0;
  autoExit = true;
  private msgCb: ((m: VoiceWorkerToService) => void) | null = null;
  private exitCb: ((code: number | null) => void) | null = null;
  private errCb: ((line: string) => void) | null = null;
  send(msg: VoiceServiceToWorker): void { this.sent.push(msg); }
  kill(): void { this.killed += 1; if (this.autoExit) this.die(0); }
  onMessage(cb: (m: VoiceWorkerToService) => void): void { this.msgCb = cb; }
  onExit(cb: (code: number | null) => void): void { this.exitCb = cb; }
  onStderr(cb: (line: string) => void): void { this.errCb = cb; }
  say(m: VoiceWorkerToService): void { this.msgCb?.(m); }
  die(code: number | null): void { this.exitCb?.(code); }
  printed(line: string): void { this.errCb?.(line); }
  types(): string[] { return this.sent.map((m) => m.type); }
}

const INSTALLED = {
  voiceRoot: '/fake/voice',
  addonPath: '/fake/voice/runtime/package/sherpa-onnx.node',
  wrapperEntryPath: '/fake/voice/runtime/package/sherpa-onnx.js',
  modelDir: '/fake/voice/model/parakeet',
};

function harness(opts: { installed?: boolean; alive?: number[] } = {}) {
  const workers: FakeWorker[] = [];
  const snapshots: (readonly string[] | undefined)[] = [];
  const events: Array<{ to: number; event: VoiceEvent }> = [];
  const alive = new Set(opts.alive ?? [1, 2]);
  const goneCallbacks = new Map<number, Set<() => void>>();
  const assets: VoiceAssetsApi = {
    installed: () => ((opts.installed ?? true) ? INSTALLED : null),
    install: async () => INSTALLED,
  };
  const service = new VoiceService({
    assets,
    spawnWorker: (phrases?: readonly string[]) => { snapshots.push(phrases); const w = new FakeWorker(); workers.push(w); return w; },
    deliver: (to, event) => { events.push({ to, event }); },
    isWindowAlive: (id) => alive.has(id),
    onWindowGone: (id, cb) => {
      const set = goneCallbacks.get(id) ?? new Set();
      set.add(cb);
      goneCallbacks.set(id, set);
      return () => { set.delete(cb); };
    },
    platform: 'linux',
    arch: 'x64',
  });
  return {
    service, workers, snapshots, events,
    /** The CURRENT worker: the newest spawned, so a test that replaces a dead one reaches the live engine. */
    get worker() { return workers[workers.length - 1]; },
    endings: () => events.map((e) => e.event).filter((e) => e.type === 'final' || e.type === 'error'),
    count: (type: string) => events.filter((e) => e.event.type === type).length,
    closeWindow: (id: number) => { alive.delete(id); for (const cb of goneCallbacks.get(id) ?? []) cb(); },
  };
}
type Harness = ReturnType<typeof harness>;
const messageOfEnding = (h: Harness) => (h.endings()[0] as { message: string }).message;

describe('voice service: one ending per start', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const READY = { type: 'ready' } as const;
  // Each row drives one way a session can end, then says what the person gets. The row's runner also proves the ending really
  // ENDED the session: the microphone is free for the next tap rather than stuck "already listening".
  const WAYS: Array<[string, (h: Harness) => void, (h: Harness) => void]> = [
    ['you stop it: one final, and a late duplicate from the engine is ignored', (h) => {
      h.worker.say(READY);
      h.service.stop();
      expect(h.worker.types()).toContain('stop');
      h.worker.say({ type: 'pass-begin', segmentSeconds: 3 });
      h.worker.say({ type: 'final', text: 'call mum tomorrow.' });
      h.worker.say({ type: 'final', text: 'call mum tomorrow.' });
    }, (h) => expect(h.endings()).toEqual([{ type: 'final', text: 'call mum tomorrow.' }])],
    ['the engine vanishes without a word: still one ending, with its exit code', (h) => { h.worker.die(0); },
      (h) => { expect(h.endings()).toHaveLength(1); expect(messageOfEnding(h)).toMatch(/exit code 0/); }],
    ['you cancel: nothing at all is sent, whatever the engine says afterwards', (h) => {
      h.worker.say(READY);
      h.service.cancel();
      expect(h.worker.types()).toContain('cancel');
      h.worker.say({ type: 'final', text: 'words nobody asked to keep' });
      h.worker.say({ type: 'error', stage: 'pass', message: 'too late' });
      h.worker.die(0);
    }, (h) => expect(h.events).toEqual([])],
    ['the engine crashes mid-pass: one error with its exit code and its own last words', (h) => {
      h.worker.say(READY);
      h.worker.say({ type: 'pass-begin', segmentSeconds: 4 });
      h.worker.printed('sherpa-onnx: std::bad_alloc');
      h.worker.die(3);
    }, (h) => { expect(h.endings()).toHaveLength(1); expect(messageOfEnding(h)).toMatch(/exit code 3/); expect(messageOfEnding(h)).toContain('sherpa-onnx: std::bad_alloc'); }],
    ['the engine will not load: one error with the loader\'s own sentence, and the engine is thrown away', (h) => {
      h.worker.say({ type: 'error', stage: 'load', message: "sherpa-onnx.node: version `GLIBCXX_3.4.29' not found" });
      expect(h.worker.killed).toBe(1);
    }, (h) => expect(h.endings()).toEqual([{ type: 'error', message: "sherpa-onnx.node: version `GLIBCXX_3.4.29' not found" }])],
    ['a pass throws: one error, and the crash that follows adds nothing', (h) => {
      h.worker.say(READY);
      h.worker.say({ type: 'pass-begin', segmentSeconds: 6 });
      h.worker.say({ type: 'error', stage: 'pass', message: 'decodeAsync failed: invalid feature dim' });
      h.worker.die(1);
    }, (h) => expect(h.endings()).toEqual([{ type: 'error', message: 'decodeAsync failed: invalid feature dim' }])],
    ['the window is closed: the session ends silently and the engine is unloaded at once', (h) => {
      h.worker.say(READY);
      h.worker.say({ type: 'pass-begin', segmentSeconds: 2 });
      h.closeWindow(1);
      expect(h.worker.types()).toContain('cancel');
      expect(h.worker.killed).toBe(1);
    }, (h) => expect(h.endings()).toEqual([])],
    ['the engine neither exits nor answers: the deadline ends it once, with its last words', (h) => {
      h.worker.say(READY);
      h.worker.printed('parakeet: decoding');
      h.worker.say({ type: 'pass-begin', segmentSeconds: 12 });
      vi.advanceTimersByTime(passDeadlineMs(12) - 1);
      expect(h.endings()).toEqual([]);   // still within its budget
      vi.advanceTimersByTime(1);
      expect(h.worker.killed).toBe(1);
      h.worker.die(null);               // the kill's exit must NOT become a second ending
    }, (h) => { expect(h.endings()).toHaveLength(1); expect(messageOfEnding(h)).toContain('parakeet: decoding'); }],
  ];
  it.each(WAYS)('%s', async (_name, drive, verify) => {
    const h = harness();
    await h.service.start(1);
    drive(h);
    verify(h);
    await expect(h.service.start(2)).resolves.toBeUndefined();
  });

  // The 20 s "return your words" clock must not count the load (a slow first load would kill a healthy engine); a cancel during the
  // load used to clear the load clock and nothing re-armed it, so tap, cancel, tap, stop on a hung load waited forever.
  it.each([
    ['an engine that never finishes loading', /load/, async (h: Harness) => { await h.service.start(1); }],
    ['an engine that never returns its words after Stop', /words/, async (h: Harness) => { await h.service.start(1); h.worker.say(READY); h.service.stop(); }],
    ['a second tap during the same hung load', /load/, async (h: Harness) => { await h.service.start(1); h.service.cancel(); await h.service.start(1); h.service.stop(); }],
  ])('%s is ended with one error', async (_name, expected, setup) => {
    const h = harness();
    await setup(h);
    vi.advanceTimersByTime(60_000);
    expect(h.endings()).toHaveLength(1);
    expect(messageOfEnding(h)).toMatch(expected);
  });

  it('a stop during the load waits on the load clock, then the words clock', async () => {
    const h = harness();
    await h.service.start(1);
    h.service.stop();
    vi.advanceTimersByTime(30_000);   // a slow load, still under a minute
    expect(h.endings()).toEqual([]);
    h.worker.say(READY);
    vi.advanceTimersByTime(19_000);
    expect(h.endings()).toEqual([]);
    vi.advanceTimersByTime(1_000);    // now the 20 s clock has run out
    expect(messageOfEnding(h)).toMatch(/words/);
  });

  it('refuses a second window with a reason, leaving the running session alone; the same window replaces its own leftover', async () => {
    const h = harness();
    await h.service.start(1);
    await expect(h.service.start(2)).rejects.toThrow(/another/);
    expect(h.endings()).toEqual([]);
    h.service.stop();
    h.worker.say({ type: 'final', text: 'still mine' });
    expect(h.endings()).toEqual([{ type: 'final', text: 'still mine' }]);

    // WHY: a window's composer only asks to start when it believes nothing listens, so a session still held for it is one it lost
    // (composer taken off screen, page reloaded); refusing broke voice in that window until restart.
    await h.service.start(1);
    h.worker.say(READY);
    await expect(h.service.start(1)).resolves.toBeUndefined();
    expect(h.worker.types().slice(-2)).toEqual(['cancel', 'start']); // the old one cancelled silently, then a new one began
    expect(h.endings()).toHaveLength(1);
  });

  it('refuses a window that closed, and an engine that is not downloaded, without spawning anything', async () => {
    const h = harness();
    h.closeWindow(1);
    await expect(h.service.start(1, ['Destin'])).rejects.toThrow();
    const missing = harness({ installed: false });
    await expect(missing.service.start(1)).rejects.toThrow();
    expect(h.workers).toEqual([]);
    expect(missing.workers).toEqual([]);
  });

  it('sends live words only to the window that opened the microphone, and heartbeats only while a pass runs', async () => {
    const h = harness();
    await h.service.start(2);
    h.worker.say(READY);
    vi.advanceTimersByTime(2_000);
    expect(h.count('heartbeat')).toBe(0);
    h.worker.say({ type: 'pass-begin', segmentSeconds: 1 });
    vi.advanceTimersByTime(1_500);
    const during = h.count('heartbeat');
    expect(during).toBeGreaterThan(1);
    h.worker.say({ type: 'pass-end', segmentSeconds: 1, ms: 45 });
    h.worker.say({ type: 'partial', committed: 'One.', tail: 'two' });
    vi.advanceTimersByTime(61_000);
    expect(h.endings()).toEqual([]);           // a loaded engine is not killed by the load clock
    expect(h.count('heartbeat')).toBe(during); // stopped when the pass ended, which is what arms the composer's own watchdog
    expect(h.events.filter((e) => e.event.type === 'partial')).toEqual([{ to: 2, event: { type: 'partial', committed: 'One.', tail: 'two' } }]);
  });

  // WHY: a killed engine's `exit` can arrive after the user tapped the mic again; without an "is this still our worker?" check the
  // dead one ended the NEW session with an invented "closed unexpectedly" and orphaned a 1.14 GB engine.
  it('a dead worker cannot end a live session', async () => {
    const h = harness();
    await h.service.start(1);
    const first = h.worker;
    first.say({ type: 'error', stage: 'load', message: 'no GLIBCXX' });
    expect(h.endings()).toHaveLength(1);
    await h.service.start(1);
    const second = h.worker;
    expect(second).not.toBe(first);
    first.printed('the dead engine had something to say');
    first.die(0);
    first.say({ type: 'final', text: 'from the dead' });
    expect(h.endings()).toHaveLength(1);
    h.service.stop();
    expect(second.types()).toContain('stop');  // still reachable, not orphaned behind a nulled reference
    second.die(2);                             // and its own crash does not borrow the dead one's last words
    expect(h.endings()).toHaveLength(2);
    expect(JSON.stringify(h.endings()[1])).not.toContain('dead engine');
  });

  it('each pass of a long finish gets the words clock afresh', async () => {
    const h = harness();
    await h.service.start(1);
    h.worker.say(READY);
    h.service.stop();
    for (let i = 0; i < 10; i++) { // 30 s in all, past one words clock
      h.worker.say({ type: 'pass-begin', segmentSeconds: 15 });
      vi.advanceTimersByTime(3_000);
      h.worker.say({ type: 'pass-end', segmentSeconds: 15, ms: 3_000 });
    }
    expect(h.endings()).toEqual([]);
    h.worker.say({ type: 'final', text: 'all of it' });
    expect(h.endings()).toEqual([{ type: 'final', text: 'all of it' }]);
  });

  it('a load failure on damaged files sends the download card back', async () => {
    const h = harness();
    const assets = (h.service as any).deps.assets;
    const removeIfDamaged = vi.fn(async () => { assets.installed = () => null; return true; });
    assets.removeIfDamaged = removeIfDamaged;
    await h.service.start(1);
    h.worker.say({ type: 'error', stage: 'load', message: 'bad model' });
    await vi.waitFor(() => expect(h.events.some((e: any) => e.event.type === 'readiness' && e.event.readiness.state === 'needs-download')).toBe(true));
    expect(removeIfDamaged).toHaveBeenCalledTimes(1);
  });

  it('Cancel stops the download and puts the download card back, without an error', async () => {
    const h = harness({ installed: false });
    const assets = (h.service as any).deps.assets;
    let report!: (p: any) => void;
    assets.install = vi.fn((on: any, signal: AbortSignal) => new Promise((_res, rej) => { report = on; signal.addEventListener('abort', () => rej(signal.reason)); }));
    const running = h.service.download(1);
    report({ phase: 'downloading', receivedBytes: 1, totalBytes: 10, percent: 10 });
    h.service.cancelDownload();
    await expect(running).resolves.toBeUndefined();
    report({ phase: 'downloading', receivedBytes: 2, totalBytes: 10, percent: 20 }); // a late slice must not bring the bar back
    expect(h.service.status().state).toBe('needs-download');
  });

  it('a second window sees the same download progress and the ready, whether it pressed Download or only asked', async () => {
    const h = harness({ installed: false, alive: [1, 2, 3] });
    let report!: (p: { phase: 'downloading'; percent: number; receivedBytes: number; totalBytes: number } | { phase: 'ready' }) => void;
    let finish!: () => void;
    (h.service as any).deps.assets.install = (on: typeof report) => new Promise<void>((res) => { report = on; finish = res; });
    const first = h.service.download(1);
    const second = h.service.download(2);
    h.service.status(3);
    report({ phase: 'downloading', percent: 40, receivedBytes: 4, totalBytes: 10 });
    report({ phase: 'ready' });
    finish();
    await Promise.all([first, second]);
    for (const win of [1, 2, 3]) {
      const states = h.events.filter((e) => e.to === win && e.event.type === 'readiness').map((e) => (e.event as any).readiness);
      expect(states.map((r) => r.percent), `window ${win}`).toContain(40);
      expect(states.at(-1).state, `window ${win}`).toBe('ready');
    }
  });
});

describe('voice service: replacing the engine when the vocabulary changes', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('copies the vocabulary, reuses the engine for the same list and swaps it (one resident at a time) for a changed one', async () => {
    const h = harness();
    const phrases = ['Destin'];
    await h.service.start(1, phrases);
    const old = h.worker;
    old.autoExit = false;
    phrases[0] = 'Phoebe'; // changed after the start: the engine was handed a copy
    expect(h.snapshots).toEqual([['Destin']]);
    old.say({ type: 'ready' });
    old.say({ type: 'final', text: 'Destin' });
    await h.service.start(1, ['Destin']);
    expect(h.workers).toHaveLength(1);       // same list: the resident engine is reused
    h.service.cancel();
    const next = h.service.start(1, phrases);
    expect(old.killed).toBe(1);               // changed list: the old engine is asked to close...
    expect(h.workers).toHaveLength(1);        // ...and no second engine exists until it has
    h.service.pushAudio(1, new ArrayBuffer(32), 0.2);
    old.say({ type: 'final', text: 'stale' });
    old.die(0);
    await next;
    expect(h.snapshots).toEqual([['Destin'], ['Phoebe']]);
    expect(h.worker.types()).toEqual(['start', 'audio']); // audio sent while waiting is queued behind start
    expect(h.endings()).toEqual([{ type: 'final', text: 'Destin' }]);
    h.service.cancel();
    await h.service.start(1, []);              // no vocabulary at all: the engine is swapped and spawned without a list
    expect(h.snapshots).toEqual([['Destin'], ['Phoebe'], undefined]);
    h.service.shutdown();
  });

  it('a stop or cancel while the replacement waits is honoured behind the start, and an engine that never exits ends in one error', async () => {
    const h = harness();
    await h.service.start(1, ['Destin']);
    const old = h.worker;
    old.autoExit = false;
    h.service.cancel();
    const next = h.service.start(1, ['Phoebe']);
    await expect(h.service.start(2, ['Zyphora'])).rejects.toThrow(/another/); // the replacing session already owns the microphone
    h.service.pushAudio(1, new ArrayBuffer(32), 0.2);
    h.service.stop();
    old.die(0);
    await next;
    expect(h.worker.types()).toEqual(['start', 'audio', 'stop']);
    h.worker.say({ type: 'ready' });
    h.worker.say({ type: 'final', text: 'Phoebe' });
    expect(h.endings()).toEqual([{ type: 'final', text: 'Phoebe' }]);

  });

  it('a cancel while the old engine is still closing prevents any spawn, and one that never reports closing ends in one error', async () => {
    const h = harness();
    await h.service.start(1, ['Destin']);
    const old = h.worker;
    old.autoExit = false;
    const next = h.service.start(1, ['Phoebe']); // a reload of the same window reserves the microphone at once
    await expect(h.service.start(2, ['Zyphora'])).rejects.toThrow(/another/);
    h.service.cancel();
    old.die(0);
    await next;
    expect(h.workers).toHaveLength(1);
    expect(h.endings()).toEqual([]);

    // And one that never reports closing rejects the start at the load deadline with exactly one error and no second engine.
    const stuck = harness();
    await stuck.service.start(1, ['Destin']);
    stuck.worker.autoExit = false;
    stuck.service.cancel();
    const never = stuck.service.start(1, ['Phoebe']);
    stuck.service.stop();
    const rejected = expect(never).rejects.toThrow(/closing/);
    vi.advanceTimersByTime(60_000);
    await rejected;
    expect(stuck.workers).toHaveLength(1);
    expect(stuck.endings()).toHaveLength(1);
    stuck.worker.die(0);
    await stuck.service.start(2, ['Phoebe']);
    expect(stuck.workers).toHaveLength(2);
  });

  it('an idle engine is unloaded after ten minutes and the next start takes a fresh vocabulary', async () => {
    const h = harness();
    await h.service.start(1, ['Destin']);
    const old = h.worker;
    old.autoExit = false;
    old.say({ type: 'ready' });
    old.say({ type: 'final', text: 'Destin' });
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(old.killed).toBe(1);
    old.die(0);
    await h.service.start(1, ['Phoebe']);
    expect(h.snapshots).toEqual([['Destin'], ['Phoebe']]);
    h.service.shutdown();
  });
});

describe('voice service: the silence stop', () => {
  // Two quiet seconds AFTER you have spoken close the mic; a session that has heard nothing is never closed by silence.
  const TALKING = MIC_FLOOR * 5;
  const ROOM = MIC_FLOOR / 10;
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  async function listening() {
    const h = harness();
    await h.service.start(1);
    h.worker.say({ type: 'ready' });
    const feed = (rms: number, ms: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 100) {
        h.service.pushAudio(1, new ArrayBuffer(3_200), rms);
        vi.advanceTimersByTime(100);
      }
    };
    return { h, feed, stopped: () => h.worker.types().includes('stop') };
  }

  it('never closes the mic before you have said anything', async () => {
    const { feed, stopped } = await listening();
    feed(ROOM, 10_000);
    expect(stopped()).toBe(false);
  });

  it('closes two seconds after you stop talking, a loud burst resets the clock, and only one stop goes out with no audio after it', async () => {
    const { h, feed, stopped } = await listening();
    feed(TALKING, 500);
    expect(h.worker.types()).toContain('audio'); // sound goes straight to the engine while it listens
    feed(ROOM, 1_500);
    expect(stopped()).toBe(false);
    feed(TALKING, 200);              // a pause mid-sentence does not end it
    feed(ROOM, SILENCE_STOP_MS - 200);
    expect(stopped()).toBe(false);
    feed(ROOM, 300);
    expect(stopped()).toBe(true);
    feed(ROOM, 3_000);
    const sent = h.worker.sent;
    expect(sent.filter((m) => m.type === 'stop')).toHaveLength(1);
    expect(sent.slice(sent.findIndex((m) => m.type === 'stop')).some((m) => m.type === 'audio')).toBe(false);
  });
});

describe('voice service: how main.ts wires it to Electron', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    electronHost.app.getAppPath.mockReturnValue(path.resolve(__dirname, '..'));
    electronHost.fork.mockReturnValue(electronHost.child);
    vi.spyOn(VoiceAssets.prototype, 'installed').mockReturnValue(INSTALLED);
  });
  afterEach(() => { shutdownVoiceHandlers(); vi.restoreAllMocks(); });
  const posted = () => electronHost.child.postMessage.mock.calls.map(([message]) => message);

  it('forks the engine with an absolute dev resource path and sends a vocabulary snapshot before start, never in argv', async () => {
    const profile = path.resolve(__dirname, 'fake-profile');
    startVoice(profile);
    const phrases = ['Destin', 'two words'];
    await getVoiceService()!.start(1, phrases);
    phrases[0] = 'Saved later';
    expect(electronHost.fork.mock.calls[0][1]).toEqual([profile, path.resolve(__dirname, '../resources/voice/parakeet-tdt-v3.vocab')]);
    getVoiceService()!.pushAudio(1, new ArrayBuffer(8), 0.1);
    expect(posted()).toEqual([{ type: 'vocabulary', phrases: ['Destin', 'two words'] }, { type: 'start' }, { type: 'audio', chunk: expect.anything() }]);
  });

  it('keeps the empty-list protocol to a bare start, and a failed spawn releases the microphone for the next window', async () => {
    startVoice(path.resolve(__dirname, 'fake-profile'));
    electronHost.fork.mockImplementationOnce(() => { throw new Error('fork failed'); });
    await expect(getVoiceService()!.start(1, ['Destin'])).rejects.toThrow('fork failed');
    await expect(getVoiceService()!.start(2)).resolves.toBeUndefined();
    expect(posted()).toEqual([{ type: 'start' }]);
  });
});
