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
import { TTS_AHEAD, TTS_DATA_DIR, TTS_MODEL_FILE, TTS_TOKENS_FILE, TTS_VOICES_FILE, ttsModelDir } from './tts-pin';
import { BUILTIN_DEFAULT_VOICE } from '../../shared/tts-types';
import { splitForEngine } from '../../shared/split-speech';
import { createBasicEngine } from './basic-voice';

/** WHY a ceiling: one very long "sentence" (a list line, a table row; sentencesOf only cuts at . ! ? before a capital) went to the engine whole, and under load a single generate took minutes
 *  and could not be interrupted. Each call now gets at most this many characters (the very first of a reading fewer, so sound starts fast), cut at commas, then spaces (owner report 2026-12-19). */
const TTS_FIRST_PART_CHARS = 80, TTS_MAX_PART_CHARS = 150;

export { TTS_AHEAD };

export type TtsWorkerIn =
  | { type: 'speak'; readId: string; sentences: string[]; from: number; /** the speaker (Kokoro sid); absent = the default */ sid?: number; /** the voice's name (the basic voice's eSpeak spelling); Kokoro ignores it */ voice?: string }
  | { type: 'stop'; readId: string }
  | { type: 'ack'; readId: string; seq: number };

export type TtsWorkerOut =
  | { type: 'chunk'; readId: string; seq: number; sentence: number; sampleRate: number; samples: Float32Array }
  | { type: 'done'; readId: string }
  | { type: 'error'; readId: string; message: string }
  /** Sent once when a speak has finished being handled however it ended (done, error, stopped, replaced). The computer uses it to know the process is free again. */
  | { type: 'settled'; readId: string };

export interface TtsEngine { sampleRate: number; generate(text: string, sid: number, voice?: string): Float32Array }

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
        try { samples = engine.generate(part, m.sid ?? BUILTIN_DEFAULT_VOICE, m.voice); }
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

/** Load sherpa-onnx's OfflineTts from the downloaded runtime and voice. `requireModule` is injectable for tests. */
export function createTtsEngine(userDataPath: string, requireModule?: (p: string) => unknown): Promise<TtsEngine> {
  const addon = addonPath(userDataPath);
  const req = requireModule ?? createRequire(addon);
  let sherpa: { OfflineTts: new (config: unknown) => { sampleRate: number; generate(r: { text: string; sid: number; speed: number; enableExternalBuffer?: boolean }): { samples: Float32Array } } };
  try { req(addon); sherpa = req(wrapperEntryPath(userDataPath)) as typeof sherpa; }
  catch (err) { return Promise.reject(new Error(`The speech engine could not be loaded: ${err instanceof Error ? err.message : String(err)}`)); }
  const dir = ttsModelDir(userDataPath);
  // WHY this config: sherpa-onnx's own Kokoro example (https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/kokoro.html): model, voices.bin (the
  // eleven speakers), tokens and the espeak-ng speech data. Two threads: a sentence in a fraction of its own length without taking the whole machine.
  // Replaced the Piper (vits) config on 2026-12-13, card 267 read-aloud tiers.
  const tts = new sherpa.OfflineTts({
    model: { kokoro: { model: path.join(dir, TTS_MODEL_FILE), voices: path.join(dir, TTS_VOICES_FILE), tokens: path.join(dir, TTS_TOKENS_FILE), dataDir: path.join(dir, TTS_DATA_DIR) }, numThreads: 2, provider: 'cpu', debug: false },
    maxNumSentences: 1,
  });
  // WHY enableExternalBuffer:false: by default sherpa-onnx hands back samples in memory it owns (an
  // "external" buffer). Electron's V8 memory cage refuses those, so inside the app every reading failed with
  // "External buffers are not allowed" — plain Node (where the earlier synthesis check ran) accepts them.
  // false makes sherpa copy the samples into an ordinary buffer. Found on the first real run, 2026-12-13.
  return Promise.resolve({ sampleRate: tts.sampleRate, generate: (text, sid) => tts.generate({ text, sid, speed: 1, enableExternalBuffer: false }).samples });
}

function runTtsWorker(userDataPath: string, engine: 'kokoro' | 'basic', port: { on(e: 'message', cb: (ev: { data: TtsWorkerIn }) => void): void; postMessage(m: TtsWorkerOut): void }): TtsWorkerCore {
  const core = new TtsWorkerCore({
    // WHY chosen by an argument: Kokoro and the basic voice are separate downloads with separate processes (tts-handlers.ts), so each loads only its own engine.
    create: () => (engine === 'basic' ? createBasicEngine(userDataPath) : createTtsEngine(userDataPath)),
    send: (m) => port.postMessage(m),
    yieldTurn: () => new Promise<void>((r) => setImmediate(r)),
  });
  port.on('message', (e) => core.handle(e.data));
  return core;
}

// Electron's utilityProcess gives the forked file a `parentPort`; nothing else does (same test voice-worker.ts uses).
const parentPort = (process as unknown as { parentPort?: Parameters<typeof runTtsWorker>[2] }).parentPort;
if (parentPort) runTtsWorker(process.argv[2], process.argv[3] === 'basic' ? 'basic' : 'kokoro', parentPort);
