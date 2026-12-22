// sherpa-onnx OfflineTts in its own utility process: synthesis is a long blocking
// calculation. The queue is bounded to TTS_AHEAD sentences past what the page has
// played (`ack`). A new `speak` replaces the reading; `stop` sends no event.
import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';
import { addonPath, wrapperEntryPath } from './voice-pin';
import { TTS_AHEAD, TTS_TOKENS_FILE, TTS_VOICES_FILE, BASIC_MODEL_FILE, PACK_MODEL_FILE, modelDirFor, speechDataDirs } from './tts-pin';
import { BASIC_DEFAULT_VOICE, clampSpeed, type BasicLang } from '../../shared/tts-types';
import { splitForEngine } from '../../shared/split-speech';

/** A generate can't be interrupted and long "sentences" took minutes, so cap each
 *  call (the first smaller, so sound starts fast). */
const TTS_FIRST_PART_CHARS = 80, TTS_MAX_PART_CHARS = 150;

export { TTS_AHEAD };

// Measured: 2 threads are ~35% quicker than 1 and leave the machine usable.
const KITTEN_THREADS = 2;

export type TtsWorkerIn =
  | { type: 'speak'; readId: string; sentences: string[]; from: number; /** which language's voice; absent = English */ lang?: BasicLang; /** the speaker (the basic voice's speaker id); absent = the default */ sid?: number; /** talking speed, 1 = normal; absent = 1 */ speed?: number }
  | { type: 'stop'; readId: string }
  | { type: 'ack'; readId: string; seq: number };

export type TtsWorkerOut =
  | { type: 'chunk'; readId: string; seq: number; sentence: number; sampleRate: number; samples: Float32Array }
  | { type: 'done'; readId: string }
  | { type: 'error'; readId: string; message: string }
  /** Sent once however a speak ends, so the service knows the process is free. */
  | { type: 'settled'; readId: string };

export interface TtsEngine { sampleRate: number; generate(text: string, sid: number, speed: number): Float32Array }

export interface TtsWorkerDeps {
  create(lang: BasicLang): Promise<TtsEngine>;
  send(m: TtsWorkerOut): void;
  /** Lets a stop/ack be handled between sentences. */
  yieldTurn(): Promise<void>;
}

export class TtsWorkerCore {
  /** Never dropped here (engine memory returns only on GC); the service restarts
   *  the process past TTS_MAX_LANGS. */
  private engines = new Map<BasicLang, Promise<TtsEngine>>();
  /** Changing it cancels the reading. */
  private current: string | null = null;
  private acked = -1;
  private wake: (() => void) | null = null;
  private loop: Promise<void> = Promise.resolve();
  constructor(private readonly d: TtsWorkerDeps) {}

  /** For tests. */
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
    const lang = m.lang ?? 'en';
    try {
      let e = this.engines.get(lang);
      if (!e) this.engines.set(lang, e = this.d.create(lang));
      engine = await e;
    }
    catch (e) {
      this.engines.delete(lang); // a failed load may be retried
      if (this.current === readId) { this.current = null; this.d.send({ type: 'error', readId, message: (e as Error)?.message ?? String(e) }); }
      return;
    }
    let seq = 0;
    for (let i = Math.max(0, m.from); i < m.sentences.length; i++) {
      // Parts share the sentence number: highlight and Pause work per sentence.
      for (const part of splitForEngine(m.sentences[i], seq === 0 ? TTS_FIRST_PART_CHARS : TTS_MAX_PART_CHARS, TTS_MAX_PART_CHARS)) {
        // The bound; woken by ack, stop or a new speak.
        while (this.current === readId && seq - (this.acked + 1) >= TTS_AHEAD) await new Promise<void>((r) => { this.wake = r; });
        this.wake = null;
        if (this.current !== readId) return;
        let samples: Float32Array;
        try { samples = engine.generate(part, m.sid ?? Number(BASIC_DEFAULT_VOICE), clampSpeed(m.speed)); }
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

/** `requireModule` is for tests. Freed by ending the process. */
export async function createTtsEngine(userDataPath: string, requireModule?: (p: string) => unknown, lang: BasicLang = 'en'): Promise<TtsEngine> {
  const addon = addonPath(userDataPath);
  const req = requireModule ?? createRequire(addon);
  let sherpa: { OfflineTts: new (config: unknown) => { sampleRate: number; generate(r: { text: string; sid: number; speed: number; enableExternalBuffer?: boolean }): { samples: Float32Array } } };
  try { req(addon); sherpa = req(wrapperEntryPath(userDataPath)) as typeof sherpa; }
  catch (err) { return Promise.reject(new Error(`The speech engine could not be loaded: ${err instanceof Error ? err.message : String(err)}`)); }
  // Configs follow sherpa-onnx's Kitten example.
  const dir = modelDirFor(userDataPath, lang);
  // The pronunciation data may come with the English voice or alone.
  const dirs = speechDataDirs(userDataPath);
  const dataDir = await fs.promises.access(path.join(dirs[0], 'phontab')).then(() => dirs[0], () => dirs[1]);
  const kitten = { model: path.join(dir, lang === 'en' ? BASIC_MODEL_FILE : PACK_MODEL_FILE), voices: path.join(dir, TTS_VOICES_FILE), tokens: path.join(dir, TTS_TOKENS_FILE), dataDir };
  let tts: InstanceType<typeof sherpa.OfflineTts>;
  try { tts = new sherpa.OfflineTts({ model: { kitten, numThreads: KITTEN_THREADS, provider: 'cpu', debug: false }, maxNumSentences: 1 }); }
  catch (err) { return Promise.reject(new Error(`The basic voice could not be loaded: ${err instanceof Error ? err.message : String(err)}`)); }
  // enableExternalBuffer:false: Electron's memory cage refuses sherpa-owned buffers
  // ("External buffers are not allowed"), though plain Node accepts them.
  // Speed goes to the model, not resampling.
  return Promise.resolve({ sampleRate: tts.sampleRate, generate: (text, sid, speed) => tts.generate({ text, sid, speed, enableExternalBuffer: false }).samples });
}

function runTtsWorker(userDataPath: string, port: { on(e: 'message', cb: (ev: { data: TtsWorkerIn }) => void): void; postMessage(m: TtsWorkerOut): void }): TtsWorkerCore {
  const core = new TtsWorkerCore({
    create: (lang) => createTtsEngine(userDataPath, undefined, lang),
    send: (m) => port.postMessage(m),
    yieldTurn: () => new Promise<void>((r) => setImmediate(r)),
  });
  port.on('message', (e) => core.handle(e.data));
  return core;
}

// Only a utilityProcess child has `parentPort`.
const parentPort = (process as unknown as { parentPort?: Parameters<typeof runTtsWorker>[1] }).parentPort;
if (parentPort) runTtsWorker(process.argv[2], parentPort);
