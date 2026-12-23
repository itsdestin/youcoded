// window.claude.tts and voice prefs: a fake voice for every Read aloud state.
// `?readAloudDemo=` 1 (part-way, frozen), offer, downloading, ready, removed, none, phone, browser, device,
// basic-offer, cloud, openrouter, novoice, language-offer.
import { BASIC_LANGS, SPEED_DEFAULT, type TtsBridge, type TtsStatus, type TtsEvent, type DeviceTtsEvent, type ReadAloudSettings } from '../../../shared/tts-types';

const story = () => (typeof location === 'undefined' ? '1' : new URLSearchParams(location.search).get('readAloudDemo') ?? '1');
/** `?readAloudOs=linux
 * windows
 * mac`: Linux defaults to the basic voice, others to device voices; the
 * user-agent is faked for the voices' system name. */
const os = () => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('readAloudOs'));
/** `?readAloudVoices=none
 * downloading`; absent = ready. */
const voicesDemo = () => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('readAloudVoices'));
/** `?readAloudVoice=es/mateo`: already chosen. */
const voiceDemo = () => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('readAloudVoice'));
const FAKE_UA: Record<string, string> = {
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36',
};
const MAKERS: TtsStatus['makers'] = [
  { id: 'openai-voice', service: 'OpenAI', label: 'OpenAI voice', voices: ['marin', 'nova', 'onyx', 'shimmer'], defaultVoice: 'marin', hasAccount: true },
  { id: 'gemini-voice', service: 'Google', label: 'Google voice', voices: ['Kore', 'Puck', 'Charon'], defaultVoice: 'Kore', hasAccount: true },
  { id: 'openrouter-voice', service: 'OpenRouter', label: 'OpenRouter Gemini voice', voices: ['Kore', 'Puck', 'Charon'], defaultVoice: 'Kore', hasAccount: true },
];

/** A fake speech engine (three voices, or none for `novoice`) that speaks nothing. */
function installFakeSpeechEngine(): void {
  if (typeof window === 'undefined') return;
  const ua = FAKE_UA[os() ?? ''];
  if (ua) Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
  const none = story() === 'novoice' || story() === 'none';
  const voices = none ? [] : [{ voiceURI: 'wb-1', name: 'Samantha', lang: 'en-US' }, { voiceURI: 'wb-2', name: 'Daniel', lang: 'en-GB' }, { voiceURI: 'wb-3', name: 'Karen', lang: 'en-AU' }];
  const fake = { speaking: false, getVoices: () => voices, speak: () => {}, cancel: () => {}, addEventListener: () => {}, removeEventListener: () => {} };
  Object.defineProperty(window, 'speechSynthesis', { value: fake, configurable: true });
  if (!(window as any).SpeechSynthesisUtterance) (window as any).SpeechSynthesisUtterance = function (this: any, t: string) { this.text = t; };
}

export function createTtsMock(): { tts: TtsBridge; prefsGet: () => Promise<{ readAloud: ReadAloudSettings }>; prefsSet: (p: Partial<ReadAloudSettings>) => Promise<{ readAloud: ReadAloudSettings }> } {
  let settings: ReadAloudSettings = { mode: story() === 'cloud' || story() === 'openrouter' ? 'cloud' : story() === 'device' || story() === 'phone' || story() === 'browser' || story() === 'novoice' || story() === 'none' ? 'device' : story() === 'basic-offer' ? 'basic' : null, deviceVoice: null, basicVoice: voiceDemo(), basicByLang: {}, speed: SPEED_DEFAULT, makerId: story() === 'openrouter' ? 'openrouter-voice' : null, voice: story() === 'openrouter' ? 'Kore' : null };
    installFakeSpeechEngine();
  // Several listeners, as the real bridges allow: the read-aloud store and the settings card both listen.
  const handlers = new Set<(e: TtsEvent | DeviceTtsEvent) => void>();
  const status = async (): Promise<TtsStatus> => {
    const s = story();
    return {
      settings,
      // null on phone / browser hides the basic voice, as the real non-desktop answer does.
      basic: s === 'phone' || s === 'browser' ? null : voicesDemo() === 'none' || s === 'removed' || s === 'offer' || s === 'basic-offer' ? { state: 'needs-download', sizeMb: 64 } : voicesDemo() === 'downloading' || s === 'downloading' ? { state: 'downloading', percent: 42 } : { state: 'ready' },
      // Only Spanish is downloaded, so both heading kinds show; `language-offer`: none.
      basicLangs: s === 'phone' || s === 'browser' ? null : Object.fromEntries(BASIC_LANGS.map((l) => [l, l === 'es' && s !== 'language-offer' ? { state: 'ready' as const } : { state: 'needs-download' as const, sizeMb: 20 }])),
      // Linux never chose = the basic voice; others and phones = the device's voice.
      defaultTier: s === 'phone' || s === 'browser' || (os() !== null && os() !== 'linux') ? 'device' : 'basic',
      cloud: s === 'none' ? { ready: false, reason: 'No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.' } : { ready: true, makerLabel: 'Google voice', service: 'Google', voice: 'Kore' },
      makers: MAKERS,
    };
  };
  return {
    tts: {
      status,
      download: () => {
        if (story() === 'downloading') { setTimeout(() => handlers.forEach((h) => h({ type: 'readiness', lang: 'en', state: { state: 'downloading', percent: 42 } })), 0); return new Promise(() => {}); }
        return Promise.resolve({ ok: true });
      },
      cancelDownload: async () => ({ ok: true }),
      speak: async () => ({ ok: true as const, via: 'builtin' as const }),
      stop: async () => ({ ok: true as const }),
      ack: () => {},
      onEvent: (cb) => { handlers.add(cb); return () => { handlers.delete(cb); }; },
    },
    prefsGet: async () => ({ readAloud: settings }),
    prefsSet: async (p) => { settings = { ...settings, ...p }; return { readAloud: settings }; },
  };
}
