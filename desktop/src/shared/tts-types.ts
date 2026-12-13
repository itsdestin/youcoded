// Read aloud (card 267 task 9, design §9/§11): the shapes the computer's backend, the phone's shim and the screen agree on.
// The voice on the computer is the built-in one (sherpa-onnx, downloaded once); the Android app uses the phone's own voice
// through the host call; a paired phone or remote browser, and anyone who picked "Cloud", uses a paid voice.

/** What the setting card stores (media-prefs.json `readAloud`). `makerId`/`voice` matter only for Cloud. */
export interface ReadAloudSettings {
  mode: 'builtin' | 'cloud';
  /** A sound maker id from the catalog (e.g. 'openai-voice'); null = the default maker. */
  makerId: string | null;
  /** That maker's own spelling of a voice name; null = the maker's default voice. */
  voice: string | null;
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
  settings: ReadAloudSettings;
  /** What choosing Read aloud on THIS screen does. The backend answers builtin / cloud / none; only the Android app's page turns a built-in
   *  choice into 'phone' (the phone's own voice, through the app's host call). */
  route: 'builtin' | 'cloud' | 'phone' | 'none';
  /** Null on a door that cannot run the built-in voice (a paired phone, a remote browser, the Android backend). */
  builtin: TtsBuiltinState | null;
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

export interface TtsChannelTypes {
  'tts:status': { request: void; response: TtsStatus };
  'tts:download': { request: void; response: { ok: boolean; error?: string } };
  'tts:remove': { request: void; response: { ok: boolean; error?: string } };
  'tts:speak': { request: TtsSpeakRequest; response: TtsSpeakResult };
  'tts:stop': { request: { readId: string }; response: { ok: true } };
  /** The page has finished playing this sentence's sound; the voice may make another (a bounded queue). */
  'tts:ack': { request: { readId: string; seq: number }; response: void };
}

export interface TtsBridge {
  status: () => Promise<TtsStatus>;
  download: () => Promise<{ ok: boolean; error?: string }>;
  /** Take the built-in voice off this computer (the setting card's Remove voice). */
  remove: () => Promise<{ ok: boolean; error?: string }>;
  speak: (req: TtsSpeakRequest & { via?: 'phone' }) => Promise<TtsSpeakResult>;
  stop: (readId: string, via?: 'phone') => Promise<{ ok: true }>;
  ack: (readId: string, seq: number) => void;
  onEvent: (cb: (e: TtsEvent | PhoneTtsEvent) => void) => () => void;
}

/** The Android app's voice reports in sentence numbers; it makes no audio the page can see. */
export type PhoneTtsEvent =
  | { type: 'phone-sentence'; readId: string; sentence: number }
  | { type: 'phone-done'; readId: string }
  | { type: 'phone-error'; readId: string; message: string };

/** About how big the built-in voice download is, in MB, for the first-time card's "under 100 MB". */
export const READ_ALOUD_VOICE_LIMIT_MB = 100;
