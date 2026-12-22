// This device's own voice for Read aloud (card 267, read-aloud tiers; owner: "choose between their device's built-in tts engine, regardless of how
// good/bad"). The speech engine the device already has, offered everywhere it exists, with no download and no cost:
//  - the PAGE's engine (`speechSynthesis`): the computer (Chromium uses SAPI on Windows, AVSpeechSynthesizer on macOS, speech-dispatcher on Linux), a
//    phone/tablet browser connected to the computer, and iPhone Safari (which has it too);
//  - the APP's engine, in the phone apps, through the host (`speech:status` / `speech:speak` / `speech:stop`, events as `speech:event` pushes): Android's
//    TextToSpeech today (PhoneVoice.kt), iOS's AVSpeechSynthesizer the same way. The contract is documented in docs/android-runtime.md → "Device voice host contract".
// Both speak sentence by sentence and report which sentence is being spoken, so Pause can resume from the right place (they make no audio the page can hold).
import { clampSpeed, type DeviceTtsEvent, type DeviceVoiceStatus } from '../../../shared/tts-types';
import { hasAndroidHost, invokeAndroidHost } from '../../android-local-bridge';

interface DeviceSpeakRequest { readId: string; sentences: string[]; from: number; /** a voice id from status().voices; null = the engine's own default */ voice: string | null; /** talking speed, 1 = normal; absent = 1 */ speed?: number }
export interface DeviceVoice {
  status(): Promise<DeviceVoiceStatus>;
  speak(req: DeviceSpeakRequest): Promise<{ ok: true } | { ok: false; error: string }>;
  stop(readId: string): Promise<void>;
  /** Called synchronously inside the user's click: some browsers (iPhone Safari) only let a page speak once a tap has asked for speech. */
  prime(): void;
  /** Events the page's own engine makes. The app host's events arrive through the backend bridge instead (remote-tts-bridge), so its onEvent is empty. */
  onEvent(cb: (e: DeviceTtsEvent) => void): () => void;
}

// WHY it lives in shared/: the built-in voice's process cuts long sentences the same way (src/main/voice/tts-worker.ts).
export { splitForSpeech } from '../../../shared/split-speech';
import { splitForSpeech } from '../../../shared/split-speech';

const NO_ENGINE = 'This device does not have a built-in voice the app can use.';
const NO_VOICES = 'This device has no voices installed.';
/** WHY 250: some engines (Chrome's, Android's) stop partway through a very long utterance; a sentence is nearly always shorter. */
const MAX_PART = 250;

/** iPhone, iPad and iPadOS-as-Mac Safari: the browsers that want a tap-time speech request before they will speak. */
function needsWarmUp(): boolean {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg|Electron/.test(ua) && typeof navigator !== 'undefined' && (navigator.maxTouchPoints ?? 0) > 1);
}

/** The page's engine. `waitMs` is how long to wait for a browser that loads its voice list late (Chrome fills it a moment after load). */
export function createWebDeviceVoice(opts: { waitMs?: number } = {}): DeviceVoice {
  const listeners = new Set<(e: DeviceTtsEvent) => void>();
  const emit = (e: DeviceTtsEvent) => { for (const l of listeners) l(e); };
  // WHY a held list: Chrome drops an utterance's events once the object is garbage collected, which cut readings off mid-sentence.
  let live: unknown[] = [];
  let current: { readId: string } | null = null;
  let priming = false;
  const synth = (): SpeechSynthesis | null => (typeof window !== 'undefined' && (window as unknown as { speechSynthesis?: SpeechSynthesis }).speechSynthesis) || null;
  const waitMs = opts.waitMs ?? 1500;

  async function voices(s: SpeechSynthesis): Promise<SpeechSynthesisVoice[]> {
    let list = s.getVoices();
    if (list.length > 0 || waitMs <= 0) return list;
    // The list may load late: wait for the engine to say so, but never for long.
    await new Promise<void>((done) => {
      const t = setTimeout(done, waitMs);
      s.addEventListener?.('voiceschanged', () => { clearTimeout(t); done(); }, { once: true });
    });
    list = s.getVoices();
    return list;
  }

  return {
    async status() {
      const s = synth();
      if (!s) return { available: false, reason: NO_ENGINE, voices: [] };
      const list = await voices(s);
      if (list.length === 0) return { available: false, reason: NO_VOICES, voices: [] };
      const seen = new Set<string>();
      const out: DeviceVoiceStatus['voices'] = [];
      for (const v of list) { const id = v.voiceURI || v.name; if (!seen.has(id)) { seen.add(id); out.push({ id, name: v.name, lang: v.lang }); } }
      return { available: true, voices: out };
    },
    async speak(req) {
      const s = synth();
      if (!s) return { ok: false, error: NO_ENGINE };
      // WHY not when only the silent warm-up is pending: on iPhone Safari a cancel straight after it throws the permission away, and the reading is then silent.
      if (current || (s.speaking && !priming)) s.cancel();
      const me = { readId: req.readId };
      current = me; live = [];
      const picked = req.voice ? (await voices(s)).find((v) => (v.voiceURI || v.name) === req.voice) ?? null : null; // a voice that is gone = the default
      if (current !== me) return { ok: true }; // replaced or stopped while the list loaded
      const rate = clampSpeed(req.speed);
      const queue: Array<{ text: string; sentence: number; first: boolean; last: boolean }> = [];
      for (let i = Math.max(0, req.from); i < req.sentences.length; i++) {
        const parts = splitForSpeech(req.sentences[i], MAX_PART);
        parts.forEach((text, k) => queue.push({ text, sentence: i, first: k === 0, last: false }));
      }
      if (queue.length === 0) return { ok: false, error: 'There is nothing to read.' };
      queue[queue.length - 1].last = true;
      for (const q of queue) {
        const u = new SpeechSynthesisUtterance(q.text);
        if (picked) { u.voice = picked; u.lang = picked.lang; }
        // WHY set on every utterance: speechSynthesis has no global speed; each utterance carries its own `rate` (1 = the voice's normal pace).
        u.rate = rate;
        // WHY every handler checks `current`: a stopped or replaced reading's late reports must mean nothing.
        u.onstart = () => { if (current === me && q.first) emit({ type: 'device-sentence', readId: me.readId, sentence: q.sentence }); };
        u.onend = () => { if (current === me && q.last) { current = null; emit({ type: 'device-done', readId: me.readId }); } };
        u.onerror = (ev: { error?: string }) => {
          // WHY not 'canceled' / 'interrupted': that is how an engine reports being told to Stop, not a failure.
          if (current !== me || ev?.error === 'canceled' || ev?.error === 'interrupted') return;
          current = null; s.cancel();
          emit({ type: 'device-error', readId: me.readId, message: "This device's voice stopped." });
        };
        live.push(u);
        s.speak(u);
      }
      return { ok: true };
    },
    async stop(readId) {
      if (current && current.readId === readId) { current = null; live = []; synth()?.cancel(); }
    },
    prime() {
      const s = synth();
      // WHY only iPhone/iPad Safari: it lets a page speak only after a tap has asked for speech, and the empty utterance is that ask. Every other engine needs nothing,
      // and on a computer with no voices the ask itself can raise an error that has nothing to do with the voice being used.
      if (!s || !needsWarmUp()) return;
      try {
        const u = new SpeechSynthesisUtterance('');
        priming = true;
        const done = () => { priming = false; };
        u.onend = done; u.onerror = done;
        if (!s.speaking) s.speak(u); else priming = false;
      } catch { priming = false; /* no engine: status() says so later */ }
    },
    onEvent(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
}

/** The app's engine, through the host. */
function createHostDeviceVoice(): DeviceVoice {
  return {
    async status() {
      const h: { available?: boolean; reason?: string; voices?: DeviceVoiceStatus['voices'] } | undefined = await invokeAndroidHost('speech:status').catch(() => undefined); // benign: no answer is reported just below as "no voice the app can use"
      if (!h?.available) return { available: false, reason: h?.reason ?? 'This device has no voice the app can use.', voices: [] };
      return { available: true, voices: Array.isArray(h.voices) ? h.voices : [] };
    },
    speak: (req) => // WHY `rate` is always sent: PhoneVoice.kt applies it with setSpeechRate before each reading, so a reading with the default speed also undoes the previous one's.
    invokeAndroidHost('speech:speak', { readId: req.readId, sentences: req.sentences, from: req.from, voice: req.voice, rate: clampSpeed(req.speed) })
      .then(() => ({ ok: true as const }), (e: Error) => ({ ok: false as const, error: e.message })),
    stop: async (readId) => { await invokeAndroidHost('speech:stop', { readId }).catch(() => {}); }, // benign: stopping is best effort; the page already considers the reading over
    prime() { /* the app's engine needs no tap */ },
    onEvent: () => () => {},
  };
}

/** The engine this page should use: the app's own inside the phone apps, else the page's. */
export function createDeviceVoice(): DeviceVoice {
  return hasAndroidHost() ? createHostDeviceVoice() : createWebDeviceVoice();
}
