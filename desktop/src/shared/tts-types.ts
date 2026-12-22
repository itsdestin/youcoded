// Read aloud (card 267 task 9, rebuilt as tiers 2026-12-13): the shapes the computer's backend, the page and the host apps agree on.
// Three voices, picked per device in Settings (owner: "offer tiers"):
//  1. "device": this device's own speech engine, whatever its quality. The PAGE speaks it (the browser's speechSynthesis) or, in the phone apps,
//     asks the app's host (Android TextToSpeech, iOS AVSpeechSynthesizer) through the speech:* host calls. No download, no cost, offline. Never touches the backend.
//  2. "basic": the YouCoded basic voice (KittenTTS), run on the computer (sherpa-onnx, downloaded once). Its audio is pushed to the window that asked.
//  3. "cloud": a paid voice (Google, OpenAI, OpenRouter), charged per reading.

/** The tiers: this device's own voice, the YouCoded basic voice (KittenTTS nano, ~64 MB; small and quick) and a paid cloud voice.
 *  WHY no 'builtin' (owner, 2026-12-21: "i think we should just drop kokoro tbh"): Kokoro is gone. A saved `mode: 'builtin'` (its old name) is read as 'basic' by parseTier below. */
export type ReadAloudTier = 'device' | 'basic' | 'cloud';

/** A saved or sent tier as one of today's tiers, or null for anything else. WHY 'builtin' reads as 'basic': the person's saved engine (Kokoro) no longer exists, so every place
 *  that reads a saved choice (the backend file, the page's own copy, the store) shows and uses the basic voice instead. It is a changed choice, not a silent runtime fallback: the saved
 *  file is never rewritten, and if the basic voice is not downloaded the normal "Not downloaded yet" + Download path applies. */
export function parseTier(v: unknown): ReadAloudTier | null {
  return v === 'device' || v === 'basic' || v === 'cloud' ? v : v === 'builtin' ? 'basic' : null;
}

/** What the setting card stores for ONE device: on a computer and in the Android app, media-prefs.json `readAloud`; in a phone/tablet browser connected to a computer,
 *  that browser's own localStorage (so each device keeps its own choice). `makerId`/`voice` matter only for Cloud. */
export interface ReadAloudSettings {
  /** The tier chosen on this device; null = never chosen, so the device's default applies (Linux computer: the basic voice; everything else: this device's voice). */
  mode: ReadAloudTier | null;
  /** A sound maker id from the catalog (e.g. 'openai-voice'); null = the default maker. */
  makerId: string | null;
  /** That maker's own spelling of a voice name; null = the maker's default voice. */
  voice: string | null;
  /** This device's own voice, as its engine names it (a speech:status voice id); null = the engine's own default. */
  deviceVoice: string | null;
  /** The YouCoded basic voice's choice (a BASIC_VOICES id, the speaker number as text); null = the default (Bella). Anything else saved (including the old eSpeak names) reads as null. A saved Kokoro speaker (the old `builtinVoice`) is ignored: that voice is gone. */
  basicVoice: string | null;
  /** The basic voice last chosen for each language (a message in Spanish is read by the Spanish one). A language never chosen uses its first voice. */
  basicByLang: Partial<Record<BasicLang, string>>;
  /** How fast every voice talks: 1 = normal, SPEED_DEFAULT (1.75) until the person sets it, clamped to SPEED_MIN..SPEED_MAX. */
  speed: number;
}

/** Talking speed: the saved number, its bounds, and the one place a stray value becomes a sane one. */
// WHY 1.75 (owner, 2026-12-21: even 1.5x felt too slow): the speed a person gets until they move the slider. Exported so every default (saved file, page copy, workbench) names this one number.
export const SPEED_DEFAULT = 1.75; const SPEED_MIN = 0.5, SPEED_MAX = 3.0;
/** WHY here: the page, the saved file and the backend all take a speed from somewhere untrusted (a phone, an old file); not a number = the default speed, otherwise held inside the bounds. */
export function clampSpeed(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(SPEED_MAX, Math.max(SPEED_MIN, v)) : SPEED_DEFAULT;
}

/** The YouCoded basic voice's choices: KittenTTS nano v0.8's eight speakers, in the model's own order (sherpa-onnx speaker ids 0..7). The id is the number as text. */
export const BASIC_VOICES: ReadonlyArray<{ id: string; label: string }> = [
  { id: '0', label: 'Jasper (man)' }, { id: '1', label: 'Bella (woman)' }, { id: '2', label: 'Bruno (man)' }, { id: '3', label: 'Luna (woman)' },
  { id: '4', label: 'Hugo (man)' }, { id: '5', label: 'Rosie (woman)' }, { id: '6', label: 'Leo (man)' }, { id: '7', label: 'Kiki (woman)' },
];
export const BASIC_DEFAULT_VOICE = '1';

// ── The basic voice in other languages (owner, 2026-12-22: "at least 1 or 2 multilingual options that will still run relatively quickly/well with permissive licenses") ──
// KittenTTS 2 nano: one small voice pack per language, each downloaded only when it is wanted. English stays the voice above.
export const BASIC_LANGS = ['en', 'es', 'fr', 'de', 'it', 'pt', 'ru', 'hi'] as const;
export type BasicLang = (typeof BASIC_LANGS)[number];
export const BASIC_LANG_NAMES: Record<BasicLang, string> = { en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese', ru: 'Russian', hi: 'Hindi' };
const pack = (lang: BasicLang, ...names: string[]) => names.map((n) => ({ id: `${lang}/${n.split(' ')[0].toLowerCase()}`, label: n }));
/** Every basic voice by language, each list in its model's own speaker order (a voice's place IS its speaker number). The first one is that language's default, except English (Bella). */
export const BASIC_VOICES_BY_LANG: Record<BasicLang, ReadonlyArray<{ id: string; label: string }>> = {
  en: BASIC_VOICES,
  es: pack('es', 'Sofia (woman)', 'Elena (woman)', 'Pablo (man)', 'Mateo (man)'),
  fr: pack('fr', 'Juliette (woman)', 'Gabriel (man)', 'Nicolas (man)'),
  de: pack('de', 'Anna (woman)', 'Mia (woman)', 'Lukas (man)', 'Paul (man)'),
  it: pack('it', 'Francesca (woman)', 'Alessandro (man)', 'Giorgio (man)', 'Davide (man)'),
  pt: pack('pt', 'Juliana (woman)', 'Larissa (woman)', 'Gustavo (man)', 'Caio (man)'),
  ru: pack('ru', 'Olga (woman)', 'Tatiana (woman)', 'Sergei (man)', 'Alexei (man)'),
  hi: pack('hi', 'Priya (woman)', 'Ananya (woman)', 'Arjun (man)', 'Vikram (man)'),
};
export function parseBasicLang(v: unknown): BasicLang | null { return BASIC_LANGS.includes(v as BasicLang) ? (v as BasicLang) : null; }
/** The language a basic voice speaks; English for the default and for anything not offered. */
export function basicLangOf(id: string | null | undefined): BasicLang { return BASIC_LANGS.find((l) => BASIC_VOICES_BY_LANG[l].some((v) => v.id === id)) ?? 'en'; }
export function basicDefaultFor(lang: BasicLang): string { return lang === 'en' ? BASIC_DEFAULT_VOICE : BASIC_VOICES_BY_LANG[lang][0].id; }
/** The model's speaker number for a voice. */
export function basicSpeaker(id: string): { lang: BasicLang; sid: number } { const lang = basicLangOf(id); return { lang, sid: Math.max(0, BASIC_VOICES_BY_LANG[lang].findIndex((v) => v.id === id)) }; }
/** The saved per-language choices, keeping only a real voice of that very language. */
export function parseBasicByLang(v: unknown): Partial<Record<BasicLang, string>> {
  const out: Partial<Record<BasicLang, string>> = {};
  if (v && typeof v === 'object') for (const l of BASIC_LANGS) { const id = (v as Record<string, unknown>)[l]; if (BASIC_VOICES_BY_LANG[l].some((x) => x.id === id)) out[l] = id as string; }
  return out;
}

/** A saved or sent basic-voice choice as an offered id, or null for anything else. WHY: the eSpeak-era names ('en-us', 'gmw/en'…) and any stray value must mean "the default", never an error. */
export function parseBasicVoice(v: unknown): string | null { return BASIC_LANGS.some((l) => BASIC_VOICES_BY_LANG[l].some((x) => x.id === v)) ? (v as string) : null; }
/** What the basic voice's one-time download is, in MB (the archive is 63.8 MB). Pinned to the real archive by tests/tts-assets.test.ts. */
export const BASIC_VOICE_DOWNLOAD_MB = 64;
/** About what one other language weighs, for the moment its exact size is not known (it is already downloading). Pinned by tests/kitten-pack.test.ts. */
export const BASIC_PACK_MB = 20;

/** What the page needs to know about this device's own voice. `voices` may be empty while `available` is true (an engine with only its default). */
export interface DeviceVoiceStatus {
  available: boolean;
  /** Plain words when not available ("This device has no voices installed."). */
  reason?: string;
  voices: Array<{ id: string; name: string; lang: string }>;
}

/** The basic voice's own state, as the first-time card draws it (same phases as voice typing's download). */
export type TtsVoiceState =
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
  /** Does this service let the app choose the talking speed? When not, the slider is hidden while this voice is chosen. */
  takesSpeed?: boolean;
}

export interface TtsStatus {
  /** The backend's own saved settings (its cloud service and voice are the ones a cloud reading uses, on every door). */
  settings: ReadAloudSettings;
  /** The YouCoded basic voice. Null on a door that cannot run it (a paired phone, a remote browser, the Android backend). */
  basic: TtsVoiceState | null;
  /** The same voice in the other languages, a state each. Null wherever `basic` is. */
  basicLangs: Partial<Record<BasicLang, TtsVoiceState>> | null;
  /** What a device that never chose reads with: a Linux computer the basic voice (most Linux machines have no speech voice installed), everything else its own voice. */
  defaultTier: 'basic' | 'device';
  /** The cloud voice a read would use, or why there is none. */
  cloud: { ready: true; makerLabel: string; service: string; voice: string } | { ready: false; reason: string };
  makers: TtsMakerOption[];
}

/** Pushed to the window that asked (never broadcast): the basic voice's audio, its download progress, and how a reading ended. */
export type TtsEvent =
  /** One sentence of sound. `samples` are 32-bit floats, mono. */
  | { type: 'chunk'; readId: string; seq: number; sentence: number; sampleRate: number; samples: ArrayBuffer }
  | { type: 'done'; readId: string }
  | { type: 'error'; readId: string; message: string }
  | { type: 'readiness'; lang: BasicLang; state: TtsVoiceState };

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
  tier?: 'basic' | 'cloud';
  /** The basic voice's choice (BASIC_VOICES id); absent = the default. */
  basicVoice?: string;
  /** Talking speed for this reading (1 = normal); absent or odd = SPEED_DEFAULT, bounded by clampSpeed. */
  speed?: number;
  /** The setting card's "Play a sample": read with the cloud voice being shown, charged to no chat. */
  sample?: { makerId: string; voice: string };
}

export type TtsSpeakResult =
  /** Basic voice: audio will arrive as `tts:chunk` pushes. */
  | { ok: true; via: 'builtin' }
  /** Cloud: this group of sentences as one sound; ask again with `from: to + 1` until `done`. */
  | { ok: true; via: 'cloud'; audio: { mime: string; base64: string }; from: number; to: number; done: boolean; voiceLabel: string }
  /** The basic voice is not on this computer yet: show the one-time card. */
  | { ok: false; needs: 'download'; sizeMb: number }
  | { ok: false; error: string; kind?: 'no-account' | 'limit' | 'stopped' | 'failed' };

export interface TtsChannelTypes {
  'tts:status': { request: void; response: TtsStatus };
  'tts:download': { request: { lang?: BasicLang } | void; response: { ok: boolean; error?: string } };
  'tts:speak': { request: TtsSpeakRequest; response: TtsSpeakResult };
  'tts:stop': { request: { readId: string }; response: { ok: true } };
  /** The page has finished playing this sentence's sound; the voice may make another (a bounded queue). */
  'tts:ack': { request: { readId: string; seq: number }; response: void };
}

export interface TtsBridge {
  status: () => Promise<TtsStatus>;
  /** Which language's voice to fetch; absent = English. */
  download: (lang?: BasicLang) => Promise<{ ok: boolean; error?: string }>;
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
