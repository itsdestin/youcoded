// The speech worker, a separate utilityProcess because recognition is a long
// blocking calculation. The parent passes the data folder as argv[2]; all paths
// come from voice-pin.ts.
//
// Parakeet cannot stream, so we "re-hear" a growing recording every few hundred
// ms; each answer replaces the last (hence grey text: splitAtLastSentenceEnd).
import * as path from 'path';
import { createRequire } from 'module';
import { verifyVoiceVocabularyAsset } from './voice-recognizer-vocabulary';
import { splitAtLastSentenceEnd } from '../../shared/voice-types';
import { addonPath, wrapperEntryPath, modelDir, MODEL_FILES } from './voice-pin';

/** 16 kHz mono, what the renderer worklet produces and Parakeet expects. */
export const VOICE_SAMPLE_RATE = 16_000;

/** 100 ms; all timing counts frames. */
export const FRAME_SAMPLES = VOICE_SAMPLE_RATE / 10;

/** Below this RMS (0..1) a frame is silence. Generous on purpose: it only places
 *  cuts. The 2 s microphone stop lives in the service. */
export const SPEECH_RMS_FLOOR = 0.01;

/** Don't cut sooner, so ordinary pauses don't fragment sentences. */
const COMMIT_MIN_SECONDS = 5;

/** Then this much quiet ends the stretch. */
const COMMIT_PAUSE_SECONDS = 0.8;

/** Every pass re-hears the whole stretch, so long monologues get cut. */
export const HARD_CUT_SECONDS = 15;

/** Gap AFTER a pass completes, not an interval. */
export const PASS_GAP_MS = 200;

/** Expected pass cost, so the service can treat a wedged worker (e.g. swapping)
 *  as dead instead of showing "Finishing…" forever. Measured points,
 *  interpolated, extrapolated at the last slope. */
const MEASURED_PASS_COST: ReadonlyArray<readonly [seconds: number, ms: number]> = [
  [1, 44], [6, 155], [12, 282], [24, 563],
];

export function expectedPassMs(segmentSeconds: number): number {
  const table = MEASURED_PASS_COST;
  if (segmentSeconds <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i += 1) {
    const [x0, y0] = table[i - 1];
    const [x1, y1] = table[i];
    if (segmentSeconds <= x1) {
      return y0 + ((segmentSeconds - x0) / (x1 - x0)) * (y1 - y0);
    }
  }
  // Keep the last rate: under-estimating would be a false alarm.
  const [xa, ya] = table[table.length - 2];
  const [xb, yb] = table[table.length - 1];
  return yb + (segmentSeconds - xb) * ((yb - ya) / (xb - xa));
}

export type VoiceWorkerInbound =
  /** Audio may arrive while loading; it is kept. */
  | { type: 'start' }
  /** Sent once, before the first start. */
  | { type: 'vocabulary'; phrases: readonly string[] }
  /** Raw 16-bit samples. */
  | { type: 'audio'; chunk: ArrayBuffer }
  /** One last pass, then exactly one `final`. */
  | { type: 'stop' }
  /** Emit nothing at all. */
  | { type: 'cancel' };

export type VoiceWorkerOutbound =
  | { type: 'ready' }
  /** The engine's or OS's own words. `load` = engine won't start here; `pass` = it
   *  choked on this sound. */
  | { type: 'error'; stage: 'load' | 'pass'; message: string }
  /** The service turns this into a deadline (expectedPassMs). */
  | { type: 'pass-begin'; segmentSeconds: number }
  | { type: 'pass-end'; segmentSeconds: number; ms: number }
  /** `committed` renders solid, `tail` grey. */
  | { type: 'partial'; committed: string; tail: string }
  /** Exactly one follows every `stop`. */
  | { type: 'final'; text: string };

export function int16ToFloat32(chunk: ArrayBuffer): Float32Array {
  const ints = new Int16Array(chunk);
  const out = new Float32Array(ints.length);
  for (let i = 0; i < ints.length; i += 1) out[i] = ints[i] / 32768;
  return out;
}

function rmsOf(samples: Float32Array, from: number, count: number): number {
  let sum = 0;
  const end = Math.min(from + count, samples.length);
  const n = Math.max(1, end - from);
  for (let i = from; i < end; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / n);
}

/** Seconds of quiet at the end. */
export function trailingSilenceSeconds(frames: readonly number[]): number {
  let quiet = 0;
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    if (frames[i] >= SPEECH_RMS_FLOOR) break;
    quiet += 1;
  }
  return quiet / 10;
}

/** So a fan alone never commits a sentence. */
function heardSpeech(frames: readonly number[]): boolean {
  return frames.some((f) => f >= SPEECH_RMS_FLOOR);
}

export function shouldCommitOnPause(segmentSeconds: number, frames: readonly number[]): boolean {
  if (segmentSeconds <= COMMIT_MIN_SECONDS) return false;
  if (!heardSpeech(frames)) return false;
  return trailingSilenceSeconds(frames) >= COMMIT_PAUSE_SECONDS;
}

/** Where to cut a too-long stretch: the quietest tenth of the last second, so a
 *  word isn't split. Returns a sample count. */
export function hardCutSamples(frames: readonly number[], totalSamples: number): number {
  const lookback = Math.min(10, frames.length); // the last second, in frames
  if (lookback === 0) return totalSamples;
  const first = frames.length - lookback;
  let quietest = first;
  for (let i = first; i < frames.length; i += 1) {
    if (frames[i] < frames[quietest]) quietest = i;
  }
  // Cut after the quiet frame so the next stretch opens on speech.
  return Math.min(totalSamples, (quietest + 1) * FRAME_SAMPLES);
}

export function joinSegments(parts: readonly string[]): string {
  return parts.map((p) => p.trim()).filter(Boolean).join(' ');
}

/** Loosely typed: sherpa-onnx is downloaded at runtime, not a dependency. */
export interface SherpaModule {
  OfflineRecognizer: {
    createAsync(config: unknown): Promise<{
      createStream(hotwords?: string): unknown;
      decodeAsync(stream: unknown): Promise<void>;
      getResult(stream: unknown): { text: string };
    }>;
  };
}

/** Loads the native addon BEFORE the JS wrapper: the wrapper's loader swallows
 *  the real error and gives irrelevant advice. `requireModule` is for tests. */
export function loadSherpa(
  userDataPath: string,
  requireModule?: (absolutePath: string) => unknown,
): SherpaModule {
  const addon = addonPath(userDataPath);
  const wrapper = wrapperEntryPath(userDataPath);
  // Needs a real file path: compiled to CommonJS in prod, module runner in tests.
  const req = requireModule ?? createRequire(addon);

  try {
    req(addon);
  } catch (err) {
    // Verbatim (docs/error-message-standards.md).
    throw new Error(
      `The speech engine could not be loaded from ${addon}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    return req(wrapper) as SherpaModule;
  } catch (err) {
    throw new Error(
      `The speech engine loaded but its JavaScript half could not be read from ${wrapper}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export interface RecognizerLike {
  decode(samples: Float32Array): Promise<string>;
}

/** Construction takes about a second. */
export async function createRecognizer(
  userDataPath: string, sherpa: SherpaModule, phrases: readonly string[] = [], vocabularyAssetPath?: string,
): Promise<RecognizerLike> {
  // Captured before the async load: Save cannot change a running recording.
  const hotwords = phrases.join('/');
  const bpeVocab = hotwords ? await verifyVoiceVocabularyAsset(vocabularyAssetPath) : undefined;
  const models = modelDir(userDataPath);
  const recognizer = await sherpa.OfflineRecognizer.createAsync({
    featConfig: { sampleRate: VOICE_SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      // Filenames come from the pin, so a re-pin can't pass tests and fail at load.
      transducer: {
        encoder: path.join(models, MODEL_FILES.encoder),
        decoder: path.join(models, MODEL_FILES.decoder),
        joiner: path.join(models, MODEL_FILES.joiner),
      },
      tokens: path.join(models, MODEL_FILES.tokens),
      numThreads: 4,
      modelType: 'nemo_transducer',
      debug: 0,
      ...(hotwords ? { modelingUnit: 'bpe', bpeVocab } : {}),
    },
    // Native TDT hotwords require beam search; empty lists keep greedy defaults.
    ...(hotwords ? { decodingMethod: 'modified_beam_search', maxActivePaths: 2, hotwordsScore: 0.5 } : {}),
  });
  return {
    async decode(samples: Float32Array): Promise<string> {
      const stream = (hotwords ? recognizer.createStream(hotwords) : recognizer.createStream()) as {
        acceptWaveform(w: { samples: Float32Array; sampleRate: number }): void;
      };
      stream.acceptWaveform({ samples, sampleRate: VOICE_SAMPLE_RATE });
      await recognizer.decodeAsync(stream);
      return recognizer.getResult(stream).text.trim();
    },
  };
}

export interface VoiceWorkerDeps {
  create: () => Promise<RecognizerLike>;
  send: (message: VoiceWorkerOutbound) => void;
  /** Injected to prove the only delay is the post-pass gap. */
  schedule?: (fn: () => void, ms: number) => void;
  now?: () => number;
}

/** Holds the open stretch and drives the re-hear loop. A stretch ("segment") is
 *  sound since the last finished sentence; committed text is solid; the tail
 *  after the last full stop is grey. */
export class VoiceWorkerCore {
  private readonly deps: Required<VoiceWorkerDeps>;

  private buffer = new Float32Array(VOICE_SAMPLE_RATE * 20);
  private length = 0;

  /** Loudness per completed tenth of a second. */
  private frames: number[] = [];
  /** Samples of the frame being filled. */
  private pending: number[] = [];

  private segments: string[] = [];

  private recognizer: RecognizerLike | null = null;
  private loading = false;
  private listening = false;
  private stopping = false;
  private passRunning = false;
  private passScheduled = false;
  /** Sound no pass has heard. A pass needs new sound or a stop: idle re-hearing
   *  burns a core and keeps the host's "stopped responding" clock alive. */
  private unheard = false;

  /** Bumped by start/cancel so stale passes stay silent. */
  private generation = 0;

  constructor(deps: VoiceWorkerDeps) {
    this.deps = {
      create: deps.create,
      send: deps.send,
      schedule: deps.schedule ?? ((fn, ms) => { setTimeout(fn, ms); }),
      now: deps.now ?? (() => Date.now()),
    };
  }

  handle(message: VoiceWorkerInbound): void {
    switch (message.type) {
      case 'start': this.start(); break;
      case 'audio': this.audio(int16ToFloat32(message.chunk)); break;
      case 'stop': this.stop(); break;
      case 'cancel': this.cancel(); break;
    }
  }

  start(): void {
    this.generation += 1;
    this.reset();
    this.listening = true;
    this.stopping = false;
    // An old scheduled pass stands down on the generation check.
    this.passScheduled = false;

    if (this.recognizer || this.loading) {
      // Engine exists or is loading.
      this.maybeRunPass();
      return;
    }
    this.loading = true;
    this.deps.create().then(
      (recognizer) => {
        this.loading = false;
        // Keep the engine whatever the generation: it belongs to no turn, and dropping it
        // left the next tap waiting on a load nobody would finish.
        this.recognizer = recognizer;
        // Always send `ready`: it stops the host's once-per-worker load clock.
        this.deps.send({ type: 'ready' });
        // Cancelled meanwhile; a STOP that arrived during loading still wants its words.
        if (!this.listening && !this.stopping) return;
        // Sound buffered during loading goes into the first pass.
        this.maybeRunPass();
      },
      (err: unknown) => {
        this.loading = false;
        // Always report: the host discards a failed engine on this.
        this.deps.send({
          type: 'error',
          stage: 'load',
          message: err instanceof Error ? err.message : String(err),
        });
      },
    );
  }

  audio(samples: Float32Array): void {
    if (!this.listening) return; // microphone is closed
    this.append(samples);
    this.maybeRunPass();
  }

  stop(): void {
    if (!this.listening && !this.stopping) return;
    this.listening = false;
    this.stopping = true;
    // A running pass or a loading engine will run the final pass when it lands;
    // answering now would return empty after launch or idle unload.
    if (!this.passRunning && !this.loading) this.runFinalPass();
  }

  cancel(): void {
    // The bump silences an in-flight pass.
    this.generation += 1;
    this.listening = false;
    this.stopping = false;
    this.passScheduled = false;
    this.reset();
  }

  private reset(): void {
    this.length = 0;
    this.frames = [];
    this.pending = [];
    this.segments = [];
    this.unheard = false;
  }

  private append(samples: Float32Array): void {
    if (this.length + samples.length > this.buffer.length) {
      const grown = new Float32Array(Math.max(this.buffer.length * 2, this.length + samples.length));
      grown.set(this.buffer.subarray(0, this.length));
      this.buffer = grown;
    }
    this.buffer.set(samples, this.length);
    this.length += samples.length;
    if (samples.length > 0) this.unheard = true;

    // Fill frames; chunk size is irrelevant.
    for (let i = 0; i < samples.length; i += 1) {
      this.pending.push(samples[i]);
      if (this.pending.length === FRAME_SAMPLES) {
        const frame = Float32Array.from(this.pending);
        this.frames.push(rmsOf(frame, 0, frame.length));
        this.pending = [];
      }
    }
  }

  /** Drop the first `count` samples of a closed stretch. */
  private dropSamples(count: number): void {
    const keep = Math.max(0, this.length - count);
    this.buffer.copyWithin(0, count, this.length);
    this.length = keep;
    const droppedFrames = Math.floor(count / FRAME_SAMPLES);
    this.frames = this.frames.slice(droppedFrames);
    // Drop the partial frame too, or later frame boundaries drift and the hard cut
    // lands inside a word.
    this.pending = [];
    // The leftover was never heard on its own.
    this.unheard = this.length > 0;
  }

  private get openSeconds(): number {
    return this.length / VOICE_SAMPLE_RATE;
  }

  private maybeRunPass(): void {
    if (this.passRunning || this.passScheduled) return;
    if (!this.recognizer) return; // still loading: the sound waits
    if (!this.listening && !this.stopping) return;
    // A waiting stop goes first: it is owed one `final`, even if empty.
    if (this.stopping) { this.runFinalPass(); return; }
    if (this.length === 0 || !this.unheard) return;
    this.runPass();
  }

  /** How much to hear, and whether it closes the stretch. */
  private planPass(): { samples: number; closes: boolean } {
    if (shouldCommitOnPause(this.openSeconds, this.frames)) {
      // Speaker stopped: the whole stretch is one sentence.
      return { samples: this.length, closes: true };
    }
    if (this.openSeconds >= HARD_CUT_SECONDS) {
      return { samples: hardCutSamples(this.frames, this.length), closes: true };
    }
    return { samples: this.length, closes: false };
  }

  private runPass(): void {
    const plan = this.planPass();
    const generation = this.generation;
    const segmentSeconds = plan.samples / VOICE_SAMPLE_RATE;
    // Copy, so arriving sound can't change what the engine reads.
    const audio = this.buffer.slice(0, plan.samples);
    // append() sets it again.
    this.unheard = false;

    this.passRunning = true;
    // Sent BEFORE the work: it bounds work that may never finish.
    this.deps.send({ type: 'pass-begin', segmentSeconds });
    const started = this.deps.now();

    this.recognizer!.decode(audio).then(
      (text) => this.onPassComplete(generation, plan, segmentSeconds, started, text, null),
      (err: unknown) => this.onPassComplete(generation, plan, segmentSeconds, started, '', err),
    );
  }

  private onPassComplete(
    generation: number,
    plan: { samples: number; closes: boolean },
    segmentSeconds: number,
    started: number,
    text: string,
    err: unknown,
  ): void {
    this.passRunning = false;
    // Stale: say nothing, but give a waiting newer session its pass, or its stop
    // never gets a `final`.
    if (generation !== this.generation) { this.maybeRunPass(); return; }

    this.deps.send({ type: 'pass-end', segmentSeconds, ms: this.deps.now() - started });

    if (err) {
      // One terminal error with the engine's own words.
      this.deps.send({
        type: 'error',
        stage: 'pass',
        message: err instanceof Error ? err.message : String(err),
      });
      // Stop listening, or a broken engine errors once per chunk.
      this.listening = false;
      // stop() skipped the final pass because this one was running; still owe `final`.
      if (this.stopping) this.emitFinal();
      return;
    }

    if (plan.closes) {
      // Commit; sound after the cut starts the next stretch.
      this.segments.push(text.trim());
      this.dropSamples(plan.samples);
      this.deps.send({ type: 'partial', committed: joinSegments(this.segments), tail: '' });
    } else {
      // The only implementation of the grey/solid rule (shared/voice-types.ts).
      const split = splitAtLastSentenceEnd(text);
      this.deps.send({
        type: 'partial',
        committed: joinSegments([...this.segments, split.committed]),
        tail: split.tail,
      });
    }

    this.scheduleNextPass();
  }

  /** Chained, not a timer: at most one pass in flight on any machine. */
  private scheduleNextPass(): void {
    if (this.stopping) { this.runFinalPass(); return; }
    if (!this.listening) return;
    this.passScheduled = true;
    const generation = this.generation;
    this.deps.schedule(() => {
      // A stale timer must not clear a newer session's flag.
      if (generation !== this.generation) return;
      this.passScheduled = false;
      this.maybeRunPass();
    }, PASS_GAP_MS);
  }

  /** After `stop`: exactly one `final`, never zero or two. A long recording is heard in
   *  pieces no longer than a live stretch: one huge pass can outlast the stop deadline. */
  private runFinalPass(): void {
    this.stopping = false;
    if (!this.recognizer || this.length === 0) {
      this.emitFinal();
      return;
    }
    const generation = this.generation;
    const samples = this.openSeconds > HARD_CUT_SECONDS
      ? hardCutSamples(this.frames.slice(0, HARD_CUT_SECONDS * 10), this.length)
      : this.length;
    const segmentSeconds = samples / VOICE_SAMPLE_RATE;
    const audio = this.buffer.slice(0, samples);
    this.passRunning = true;
    this.deps.send({ type: 'pass-begin', segmentSeconds });
    const started = this.deps.now();

    this.recognizer.decode(audio).then(
      (text) => {
        this.passRunning = false;
        // Stale: silent, but wake the waiter.
        if (generation !== this.generation) { this.maybeRunPass(); return; }
        this.deps.send({ type: 'pass-end', segmentSeconds, ms: this.deps.now() - started });
        this.segments.push(text.trim());
        this.dropSamples(samples);
        if (this.length > 0) this.runFinalPass(); else this.emitFinal();
      },
      (err: unknown) => {
        this.passRunning = false;
        if (generation !== this.generation) { this.maybeRunPass(); return; }
        this.deps.send({ type: 'pass-end', segmentSeconds, ms: this.deps.now() - started });
        // A failed last pass still answers with the words heard.
        this.deps.send({
          type: 'error',
          stage: 'pass',
          message: err instanceof Error ? err.message : String(err),
        });
        this.emitFinal();
      },
    );
  }

  private emitFinal(): void {
    const text = joinSegments(this.segments);
    this.generation += 1; // nothing from the closed session may speak again
    this.listening = false;
    this.stopping = false;
    this.passScheduled = false;
    this.reset();
    this.deps.send({ type: 'final', text });
  }
}

/** Exported, so importing in a test doesn't reach for a parent. */
export function runWorker(userDataPath: string, port: {
  on(event: 'message', cb: (e: { data: VoiceWorkerInbound }) => void): void;
  postMessage(message: VoiceWorkerOutbound): void;
}, vocabularyAssetPath?: string): VoiceWorkerCore {
  let phrases: readonly string[] = [];
  let configured = false;
  const core = new VoiceWorkerCore({
    create: async () => createRecognizer(userDataPath, loadSherpa(userDataPath), phrases, vocabularyAssetPath),
    send: (message) => port.postMessage(message),
  });
  port.on('message', (e) => {
    // Only the first vocabulary message counts.
    if (e.data.type === 'vocabulary') {
      if (!configured) { phrases = Object.freeze([...e.data.phrases]); configured = true; }
      return;
    }
    if (e.data.type === 'start') configured = true;
    core.handle(e.data);
  });
  return core;
}

// `parentPort` exists only in a utilityProcess child.
const parentPort = (process as unknown as { parentPort?: Parameters<typeof runWorker>[1] }).parentPort;
if (parentPort) {
  // A forked process cannot ask Electron for the data folder.
  runWorker(process.argv[2], parentPort, process.argv[3]);
}
