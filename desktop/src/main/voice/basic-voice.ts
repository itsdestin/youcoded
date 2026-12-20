// The YouCoded basic voice's engine (2026-12-20): eSpeak NG as WebAssembly, loaded from the folder the computer downloaded it into (tts-pin.ts → basicFileSet).
// Runs inside the read-aloud utility process (tts-worker.ts), never in the app's main process.
//
// WHY this file is the whole boundary with the engine: eSpeak NG is GPL-3.0 and YouCoded is MIT, so the engine is never bundled or linked as source. It is a
// separate downloaded component, and this is the one narrow call into it: text and a voice name in, sound out. Nothing else of ours touches its internals.
//
// WHY one instance, made once: the emscripten module compiles its WebAssembly when it is made (about 0.1 s here), so it is made on the first reading and every
// part after that only synthesises (a sentence in a few milliseconds even on a busy machine).
import { pathToFileURL } from 'url';
import * as path from 'path';
import { BASIC_DEFAULT_VOICE, BASIC_VOICES } from '../../shared/tts-types';
import { basicModelDir, BASIC_FILE } from './tts-pin';
import type { TtsEngine } from './tts-worker';

/** How fast it talks: eSpeak's own default, a clear and not hurried pace (about what a screen reader uses before people speed it up). */
export const BASIC_WORDS_PER_MINUTE = 175;

interface EspeakWorker {
  get_samplerate(): number;
  set_rate(wordsPerMinute: number): void;
  set_voice(name: string, language: string): number;
  /** The callback gets each piece of 16-bit sound as it is made; returning true stops the synthesis. */
  synthesize(text: string, onSound: (pcm: Int16Array, events: unknown[]) => boolean): void;
}
type EspeakModule = { default: () => Promise<{ eSpeakNGWorker: new () => EspeakWorker }> };

/** WHY not a plain `import()`: this file is compiled to CommonJS, where TypeScript turns `import()` into `require()`, which cannot load the engine (it is an ES module). */
// eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
const nativeImport = new Function('url', 'return import(url)') as (url: string) => Promise<EspeakModule>;

/** `load` is injectable for tests. */
export async function createBasicEngine(userDataPath: string, load?: (fileUrl: string) => Promise<EspeakModule>): Promise<TtsEngine> {
  let worker: EspeakWorker;
  try {
    const mod = await (load ?? nativeImport)(pathToFileURL(path.join(basicModelDir(userDataPath), BASIC_FILE)).href);
    const { eSpeakNGWorker } = await mod.default();
    worker = new eSpeakNGWorker();
    worker.set_rate(BASIC_WORDS_PER_MINUTE);
  } catch (err) { throw new Error(`The basic voice could not be loaded: ${err instanceof Error ? err.message : String(err)}`); }
  const sampleRate = worker.get_samplerate();
  let voice = '';
  return {
    sampleRate,
    generate(text, _sid, wanted) {
      // WHY the list check: the name comes over a message from the page; only the offered voices are ever handed to the engine.
      const name = BASIC_VOICES.some((v) => v.id === wanted) ? wanted! : BASIC_DEFAULT_VOICE;
      if (name !== voice) {
        // WHY the check on the answer: the engine says non-zero when it has no such voice (its own words go to the log, not the page).
        if (worker.set_voice(name, '') !== 0) throw new Error('The basic voice could not switch to that voice.');
        voice = name;
      }
      const pieces: Int16Array[] = []; let n = 0;
      worker.synthesize(text, (pcm) => { pieces.push(pcm); n += pcm.length; return false; });
      // WHY floats: the page plays 32-bit float sound (the same as Kokoro's); the engine makes 16-bit whole numbers.
      const out = new Float32Array(n); let at = 0;
      for (const p of pieces) { for (let i = 0; i < p.length; i++) out[at + i] = p[i] / 32768; at += p.length; }
      return out;
    },
  };
}
