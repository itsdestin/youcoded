// The read-aloud voice's own program (card 267 task 9, design §9): sherpa-onnx's OfflineTts in a separate utility process, never in main.
//
// WHY a separate process: making one sentence of speech is one long calculation (measured 2026-12-13 on this machine: about 4.5 seconds of
// audio in 0.2 s, and loading the voice takes 1.2 s). Done inside the app it would freeze the chat for that long, over and over. Forked like
// voice-worker.ts: the parent passes the app's data folder, all paths come from tts-pin.ts / voice-pin.ts.
//
// THE QUEUE IS BOUNDED. A long message is half an hour of sound; making all of it at once would hold ~160 MB. The worker stays at most
// TTS_AHEAD sentences ahead of what the page has finished playing (the page says so with `ack`), so memory stays a few sentences.
// One reading at a time: a new `speak` replaces the old one; `stop` ends it without any event (the page already knows).
import * as path from 'path';
import { createRequire } from 'module';
import { addonPath, wrapperEntryPath } from './voice-pin';
import { TTS_AHEAD, TTS_DATA_DIR, TTS_MODEL_FILE, TTS_TOKENS_FILE, TTS_VOICES_FILE, ttsModelDir, basicModelDir, BASIC_MODEL_FILE } from './tts-pin';
import { BUILTIN_DEFAULT_VOICE, clampSpeed } from '../../shared/tts-types';
import { splitForEngine } from '../../shared/split-speech';

/** WHY a ceiling: one very long "sentence" (a list line, a table row; sentencesOf only cuts at . ! ? before a capital) went to the engine whole, and under load a single generate took minutes
 *  and could not be interrupted. Each call now gets at most this many characters (the very first of a reading fewer, so sound starts fast), cut at commas, then spaces (owner report 2026-12-19). */
const TTS_FIRST_PART_CHARS = 80, TTS_MAX_PART_CHARS = 150;

export { TTS_AHEAD };

// Thread counts. Kokoro: two (unchanged since 2026-12-13). Kitten: MEASURED 2026-12-21 on this 32-thread machine while it was under heavy load (load average ~31), runtime 1.13.7,
// a 100-character sentence, median of 5 runs, two alternating rounds: 1 thread 1085-1110 ms for 9.8 s of sound, 2 threads 695-723 ms (about 35% quicker); at speed 2: 537-594 ms vs 369-396 ms.
// Load time was 0.3-0.4 s either way. Two threads it is: still about 13x faster than talking, and it does not take the whole machine.
const KOKORO_THREADS = 2;
const KITTEN_THREADS = 2;

export type TtsWorkerIn =
  | { type: 'speak'; readId: string; sentences: string[]; from: number; /** the speaker (the model's speaker id: Kokoro's or the basic voice's); absent = the default */ sid?: number; /** talking speed, 1 = normal; absent = 1 */ speed?: number }
  | { type: 'stop'; readId: string }
  | { type: 'ack'; readId: string; seq: number };

export type TtsWorkerOut =
  | { type: 'chunk'; readId: string; seq: number; sentence: number; sampleRate: number; samples: Float32Array }
  | { type: 'done'; readId: string }
  | { type: 'error'; readId: string; message: string }
  /** Sent once when a speak has finished being handled however it ended (done, error, stopped, replaced). The computer uses it to know the process is free again. */
  | { type: 'settled'; readId: string };

export interface TtsEngine { sampleRate: number; generate(text: string, sid: number, speed: number): Float32Array }

export interface TtsWorkerDeps {
  create(): Promise<TtsEngine>;
  send(m: TtsWorkerOut): void;
  /** Lets a waiting message (stop, ack) be handled between two sentences. In the real process: setImmediate. */
  yieldTurn(): Promise<void>;
}

export class TtsWorkerCore {
  private engine: Promise<TtsEngine> | null = null;
  /** The current reading's id, or null. Changing it is how a reading is cancelled. */
  private current: string | null = null;
  private acked = -1;
  private wake: (() => void) | null = null;
  private loop: Promise<void> = Promise.resolve();
  constructor(private readonly d: TtsWorkerDeps) {}

  /** Resolves when the running reading has ended (done, error or stopped). For the tests. */
  settled(): Promise<void> { return this.loop; }

  handle(m: TtsWorkerIn): void {
    if (m.type === 'speak') {
      this.current = m.readId; this.acked = -1; this.wake?.();
      const prev = this.loop;
      this.loop = prev.then(() => this.run(m)).finally(() => this.d.send({ type: 'settled', readId: m.readId }));
    } else if (m.type === 'stop') {
      if (this.current === m.readId) { this.current = null; this.wake?.(); }
    } else if (m.type === 'ack') {
      if (this.current === m.readId && m.seq > this.acked) { this.acked = m.seq; this.wake?.(); }
    }
  }

  private async run(m: Extract<TtsWorkerIn, { type: 'speak' }>): Promise<void> {
    const { readId } = m;
    if (this.current !== readId) return;
    let engine: TtsEngine;
    try { engine = await (this.engine ??= this.d.create()); }
    catch (e) {
      this.engine = null; // WHY: a failed load may be tried again by the next reading
      if (this.current === readId) { this.current = null; this.d.send({ type: 'error', readId, message: (e as Error)?.message ?? String(e) }); }
      return;
    }
    let seq = 0;
    for (let i = Math.max(0, m.from); i < m.sentences.length; i++) {
      // WHY parts of one sentence share its number: the page highlights by sentence, and Pause resumes from a sentence.
      for (const part of splitForEngine(m.sentences[i], seq === 0 ? TTS_FIRST_PART_CHARS : TTS_MAX_PART_CHARS, TTS_MAX_PART_CHARS)) {
        // WHY wait here, per part: the bound. Woken by an ack (room to make more) or by stop / a new speak.
        while (this.current === readId && seq - (this.acked + 1) >= TTS_AHEAD) await new Promise<void>((r) => { this.wake = r; });
        this.wake = null;
        if (this.current !== readId) return;
        let samples: Float32Array;
        try { samples = engine.generate(part, m.sid ?? BUILTIN_DEFAULT_VOICE, clampSpeed(m.speed)); }
        catch (e) { if (this.current === readId) { this.current = null; this.d.send({ type: 'error', readId, message: (e as Error)?.message ?? String(e) }); } return; }
        if (this.current !== readId) return;
        this.d.send({ type: 'chunk', readId, seq, sentence: i, sampleRate: engine.sampleRate, samples });
        seq++;
        await this.d.yieldTurn();
      }
    }
    if (this.current === readId) { this.current = null; this.d.send({ type: 'done', readId }); }
  }
}

/** Load sherpa-onnx's OfflineTts from the downloaded runtime and one voice model: Kokoro (the built-in voice) or KittenTTS (the YouCoded basic voice). `requireModule` is injectable for tests.
 *  WHY one process holds ONE model (not both): each voice has its own service and process (tts-handlers.ts), so a model is loaded lazily on that voice's first reading, kept warm until
 *  ten idle minutes (tts-service.ts) and then freed by ending the whole process. Nothing is ever swapped inside a process, so there is no second OfflineTts to dispose and no way for a
 *  switch between the voices to leak: the worst case is both voices loaded at once (Kokoro ~160 MB + Kitten ~80 MB) until their idle timers end them. */
export function createTtsEngine(userDataPath: string, which: 'kokoro' | 'basic' = 'kokoro', requireModule?: (p: string) => unknown): Promise<TtsEngine> {
  const addon = addonPath(userDataPath);
  const req = requireModule ?? createRequire(addon);
  let sherpa: { OfflineTts: new (config: unknown) => { sampleRate: number; generate(r: { text: string; sid: number; speed: number; enableExternalBuffer?: boolean }): { samples: Float32Array } } };
  try { req(addon); sherpa = req(wrapperEntryPath(userDataPath)) as typeof sherpa; }
  catch (err) { return Promise.reject(new Error(`The speech engine could not be loaded: ${err instanceof Error ? err.message : String(err)}`)); }
  // WHY these configs: sherpa-onnx's own examples (https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/kokoro.html and .../kitten.html): model, voices.bin (the speakers), tokens and the
  // espeak-ng speech data. Kokoro replaced the Piper (vits) config on 2026-12-13; Kitten replaced eSpeak NG as the basic voice on 2026-12-21.
  // THREADS: see KITTEN_THREADS / KOKORO_THREADS above (measured).
  const kind = which === 'basic'
    ? { dir: basicModelDir(userDataPath), threads: KITTEN_THREADS, build: (dir: string) => ({ kitten: { model: path.join(dir, BASIC_MODEL_FILE), voices: path.join(dir, TTS_VOICES_FILE), tokens: path.join(dir, TTS_TOKENS_FILE), dataDir: path.join(dir, TTS_DATA_DIR) } }) }
    : { dir: ttsModelDir(userDataPath), threads: KOKORO_THREADS, build: (dir: string) => ({ kokoro: { model: path.join(dir, TTS_MODEL_FILE), voices: path.join(dir, TTS_VOICES_FILE), tokens: path.join(dir, TTS_TOKENS_FILE), dataDir: path.join(dir, TTS_DATA_DIR) } }) };
  let tts: InstanceType<typeof sherpa.OfflineTts>;
  try { tts = new sherpa.OfflineTts({ model: { ...kind.build(kind.dir), numThreads: kind.threads, provider: 'cpu', debug: false }, maxNumSentences: 1 }); }
  catch (err) { return Promise.reject(new Error(`The ${which === 'basic' ? 'basic' : 'built-in'} voice could not be loaded: ${err instanceof Error ? err.message : String(err)}`)); }
  // WHY enableExternalBuffer:false: by default sherpa-onnx hands back samples in memory it owns (an
  // "external" buffer). Electron's V8 memory cage refuses those, so inside the app every reading failed with
  // "External buffers are not allowed" — plain Node (where the earlier synthesis check ran) accepts them.
  // false makes sherpa copy the samples into an ordinary buffer. Found on the first real run, 2026-12-13.
  // WHY speed goes to the model's own setting (1 = normal): the engine makes the sound at that pace, instead of the page resampling finished sound.
  return Promise.resolve({ sampleRate: tts.sampleRate, generate: (text, sid, speed) => tts.generate({ text, sid, speed, enableExternalBuffer: false }).samples });
}

function runTtsWorker(userDataPath: string, engine: 'kokoro' | 'basic', port: { on(e: 'message', cb: (ev: { data: TtsWorkerIn }) => void): void; postMessage(m: TtsWorkerOut): void }): TtsWorkerCore {
  const core = new TtsWorkerCore({
    // WHY chosen by an argument: Kokoro and the basic voice (Kitten) are separate downloads with separate processes (tts-handlers.ts), so each loads only its own model.
    create: () => createTtsEngine(userDataPath, engine),
    send: (m) => port.postMessage(m),
    yieldTurn: () => new Promise<void>((r) => setImmediate(r)),
  });
  port.on('message', (e) => core.handle(e.data));
  return core;
}

// Electron's utilityProcess gives the forked file a `parentPort`; nothing else does (same test voice-worker.ts uses).
const parentPort = (process as unknown as { parentPort?: Parameters<typeof runTtsWorker>[2] }).parentPort;
if (parentPort) runTtsWorker(process.argv[2], process.argv[3] === 'basic' ? 'basic' : 'kokoro', parentPort);
