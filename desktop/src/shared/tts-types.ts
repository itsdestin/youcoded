// Read aloud (card 267 task 9, rebuilt as three tiers 2026-12-13): the shapes the computer's backend, the page and the host apps agree on.
// Three voices, picked per device in Settings (owner: "offer tiers"):
//  1. "device": this device's own speech engine, whatever its quality. The PAGE speaks it (the browser's speechSynthesis) or, in the phone apps,
//     asks the app's host (Android TextToSpeech, iOS AVSpeechSynthesizer) through the speech:* host calls. No download, no cost, offline. Never touches the backend.
//  2. "builtin": Kokoro, run on the computer (sherpa-onnx, downloaded once). Its audio is pushed to the window that asked.
//  3. "cloud": a paid voice (Google, OpenAI, OpenRouter), charged per reading.

/** The tiers. 'builtin' is Kokoro (the natural-sounding voice, ~104 MB); 'basic' is the YouCoded basic voice (eSpeak NG, ~13 MB; fast and robotic, no AI).
 *  WHY 'basic' is a new tier value and not a Kokoro setting: saved choices of the three older values keep meaning exactly what they did (media-prefs.json is never rewritten). */
export type ReadAloudTier = 'device' | 'builtin' | 'basic' | 'cloud';

/** What the setting card stores for ONE device: on a computer and in the Android app, media-prefs.json `readAloud`; in a phone/tablet browser connected to a computer,
 *  that browser's own localStorage (so each device keeps its own choice). `makerId`/`voice` matter only for Cloud. */
export interface ReadAloudSettings {
  /** The tier chosen on this device; null = never chosen, so the device's default applies (computer: built-in; everything else: this device's voice). */
  mode: ReadAloudTier | null;
  /** A sound maker id from the catalog (e.g. 'openai-voice'); null = the default maker. */
  makerId: string | null;
  /** That maker's own spelling of a voice name; null = the maker's default voice. */
  voice: string | null;
  /** The built-in voice's speaker (a BUILTIN_VOICES id); null = the default (Sarah). */
  builtinVoice: number | null;
  /** This device's own voice, as its engine names it (a speech:status voice id); null = the engine's own default. */
  deviceVoice: string | null;
  /** The YouCoded basic voice's choice (a BASIC_VOICES id); null = the default (American). */
  basicVoice: string | null;
}

/** The YouCoded basic voice's choices: eSpeak NG voice names (the engine's own spelling; "+f3" is its female variant, "+m3" a deeper male one). Few on purpose. */
export const BASIC_VOICES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'en-us', label: 'American' }, { id: 'en-us+f3', label: 'American (higher)' }, { id: 'en-us+m3', label: 'American (deeper)' },
  { id: 'gmw/en', label: 'British' }, { id: 'gmw/en+f3', label: 'British (higher)' }, { id: 'gmw/en-GB-scotland', label: 'Scottish' },
];
export const BASIC_DEFAULT_VOICE = 'en-us';
/** What the basic voice's one-time download is, in MB (the npm tarball is 12.5 MB). Pinned to the real archive by tests/tts-assets.test.ts. */
export const BASIC_VOICE_DOWNLOAD_MB = 13;

/** The eleven speakers of the built-in voice (Kokoro v0.19, sherpa-onnx speaker ids 0..10, in the model's own order). */
export const BUILTIN_VOICES: ReadonlyArray<{ id: number; label: string }> = [
  { id: 0, label: 'Default (American)' }, { id: 1, label: 'Bella (American)' }, { id: 2, label: 'Nicole (American)' }, { id: 3, label: 'Sarah (American)' },
  { id: 4, label: 'Sky (American)' }, { id: 5, label: 'Adam (American)' }, { id: 6, label: 'Michael (American)' }, { id: 7, label: 'Emma (British)' },
  { id: 8, label: 'Isabella (British)' }, { id: 9, label: 'George (British)' }, { id: 10, label: 'Lewis (British)' },
];
export const BUILTIN_DEFAULT_VOICE = 3;

/** What the page needs to know about this device's own voice. `voices` may be empty while `available` is true (an engine with only its default). */
export interface DeviceVoiceStatus {
  available: boolean;
  /** Plain words when not available ("This device has no voices installed."). */
  reason?: string;
  voices: Array<{ id: string; name: string; lang: string }>;
}

/** The built-in voice's own state, as the first-time card draws it (same phases as voice typing's download). */
export type TtsBuiltinState =
  | { state: 'ready' }
  | { state: 'needs-download'; sizeMb: number }
  | { state: 'downloading'; percent: number }
  | { state: 'unpacking' }
  | { state: 'unavailable'; reason: string };

/** One cloud voice maker the setting card can offer. */
interface TtsMakerOption {
  id: string;
  /** "OpenAI" or "Google": the account that is charged. */
  service: string;
  label: string;
  voices: string[];
  defaultVoice: string;
  /** false = no saved key for this service, so choosing it would do nothing yet. */
  hasAccount: boolean;
}

export interface TtsStatus {
  /** The backend's own saved settings (its cloud service and voice are the ones a cloud reading uses, on every door). */
  settings: ReadAloudSettings;
  /** Null on a door that cannot run the built-in voice (a paired phone, a remote browser, the Android backend). */
  builtin: TtsBuiltinState | null;
  /** The YouCoded basic voice: same doors and same states as `builtin`. */
  basic: TtsBuiltinState | null;
  /** What a device that never chose reads with: a Linux computer the basic voice (most Linux machines have no speech voice installed), everything else its own voice. */
  defaultTier: 'basic' | 'device';
  /** The cloud voice a read would use, or why there is none. */
  cloud: { ready: true; makerLabel: string; service: string; voice: string } | { ready: false; reason: string };
  makers: TtsMakerOption[];
}

/** Pushed to the window that asked (never broadcast): the built-in voice's audio, its download progress, and how a reading ended. */
export type TtsEvent =
  /** One sentence of sound. `samples` are 32-bit floats, mono. */
  | { type: 'chunk'; readId: string; seq: number; sentence: number; sampleRate: number; samples: ArrayBuffer }
  | { type: 'done'; readId: string }
  | { type: 'error'; readId: string; message: string }
  | { type: 'readiness'; state: TtsBuiltinState };

export interface TtsSpeakRequest {
  /** The page makes one per reading; main keys its state by it. */
  readId: string;
  /** The chat the message is in (cloud reads are charged to it). Absent for the setting card's sample. */
  sessionId?: string;
  /** The words, a sentence each. Code and tables are already replaced by the short spoken notes. */
  sentences: string[];
  /** Start at this sentence (resuming after Pause). */
  from: number;
  /** Which paid-or-free backend voice this reading is for. WHY explicit: a reading is charged only when the page SAYS cloud; a missing tier never turns on a paid voice.
   *  (The device's own voice is never asked of the backend.) */
  tier?: 'builtin' | 'basic' | 'cloud';
  /** The built-in voice's speaker (BUILTIN_VOICES id); absent = the default. */
  builtinVoice?: number;
  /** The basic voice's choice (BASIC_VOICES id); absent = the default. */
  basicVoice?: string;
  /** The setting card's "Play a sample": read with the cloud voice being shown, charged to no chat. */
  sample?: { makerId: string; voice: string };
}

export type TtsSpeakResult =
  /** Built-in voice: audio will arrive as `tts:chunk` pushes. */
  | { ok: true; via: 'builtin' }
  /** Cloud: this group of sentences as one sound; ask again with `from: to + 1` until `done`. */
  | { ok: true; via: 'cloud'; audio: { mime: string; base64: string }; from: number; to: number; done: boolean; voiceLabel: string }
  /** The built-in voice is not on this computer yet: show the one-time card. */
  | { ok: false; needs: 'download' }
  | { ok: false; error: string; kind?: 'no-account' | 'limit' | 'stopped' | 'failed' };

/** Which downloadable voice a download or remove is for; absent = Kokoro (what the calls meant before the basic voice existed). */
export interface TtsVoiceRef { engine?: 'builtin' | 'basic' }

export interface TtsChannelTypes {
  'tts:status': { request: void; response: TtsStatus };
  'tts:download': { request: TtsVoiceRef | void; response: { ok: boolean; error?: string } };
  'tts:remove': { request: TtsVoiceRef | void; response: { ok: boolean; error?: string } };
  'tts:speak': { request: TtsSpeakRequest; response: TtsSpeakResult };
  'tts:stop': { request: { readId: string }; response: { ok: true } };
  /** The page has finished playing this sentence's sound; the voice may make another (a bounded queue). */
  'tts:ack': { request: { readId: string; seq: number }; response: void };
}

export interface TtsBridge {
  status: () => Promise<TtsStatus>;
  download: (engine?: 'builtin' | 'basic') => Promise<{ ok: boolean; error?: string }>;
  /** Take a downloaded voice off this computer (no screen calls it today: the card's Remove voice button was dropped on 2026-12-20; kept for the backend and tests). */
  remove: (engine?: 'builtin' | 'basic') => Promise<{ ok: boolean; error?: string }>;
  speak: (req: TtsSpeakRequest) => Promise<TtsSpeakResult>;
  stop: (readId: string) => Promise<{ ok: true }>;
  ack: (readId: string, seq: number) => void;
  onEvent: (cb: (e: TtsEvent | DeviceTtsEvent) => void) => () => void;
}

/** What a phone app's own speech engine reports through the host (a `speech:event` push). It makes no audio the page can see, so it reports sentence numbers.
 *  The web engine (speechSynthesis) reports the same shapes from the page itself. Contract documented in docs/android-runtime.md → "Device voice host contract". */
export type DeviceTtsEvent =
  | { type: 'device-sentence'; readId: string; sentence: number }
  | { type: 'device-done'; readId: string }
  | { type: 'device-error'; readId: string; message: string };

/** About how big the built-in voice download is, in MB, for the first-time card ("about 103 MB"); the pinned archive must stay under this (tests/tts-assets.test.ts).
 *  Was 100 ("under 100 MB") for Piper; Kokoro's archive is 103.2 MB, so the honest promise is "about 105 MB". */
export const READ_ALOUD_VOICE_LIMIT_MB = 105;

/** The size, in MB, the first-time card and the setting card tell the person the built-in voice download is (the archive is 103.2 MB). Pinned equal to tts-pin.ts's TTS_MODEL_MB by tests/tts-assets.test.ts. */
export const READ_ALOUD_VOICE_DOWNLOAD_MB = 104;
