// window.claude.tts and the voice prefs for the workbench (card 267 task 9): a fake voice, so every Read aloud state can be drawn and photographed.
// `?readAloudDemo=` picks the story: 1 (a reading part-way, frozen), offer (the voice is not downloaded), downloading (42 percent), ready (reads
// silently), removed (voice not on this computer, nothing started), none (no voice at all), phone (the Android app: no basic voice), browser (a phone/tablet
// browser connected to a computer: no basic voice, its own saved choice), device (this device's voice chosen), basic-offer (the basic voice chosen but not downloaded), cloud, openrouter.
import { BASIC_LANGS, SPEED_DEFAULT, type TtsBridge, type TtsStatus, type TtsEvent, type DeviceTtsEvent, type ReadAloudSettings } from '../../../shared/tts-types';

const story = () => (typeof location === 'undefined' ? '1' : new URLSearchParams(location.search).get('readAloudDemo') ?? '1');
/** `?readAloudOs=linux|windows|mac` (workbench only): which computer the card is drawn for. Linux defaults to the YouCoded basic voice, the others to the device's own voices; the
 *  page's user-agent is faked so the device voices carry the right system name ("Windows voices", "Apple voices"). */
const os = () => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('readAloudOs'));
/** `?readAloudVoices=none|downloading` (design photos only): none = the basic voice is not on the computer; downloading = the basic voice is part-way (42 percent). Absent = ready. */
const voicesDemo = () => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('readAloudVoices'));
/** `?readAloudVoice=es/mateo` (workbench only): the basic voice already chosen. */
const voiceDemo = () => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('readAloudVoice'));
const FAKE_UA: Record<string, string> = {
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36',
};
const MAKERS: TtsStatus['makers'] = [
  { id: 'openai-voice', service: 'OpenAI', label: 'OpenAI voice', voices: ['marin', 'nova', 'onyx', 'shimmer'], defaultVoice: 'marin', hasAccount: true },
  { id: 'gemini-voice', service: 'Google', label: 'Google voice', voices: ['Kore', 'Puck', 'Charon'], defaultVoice: 'Kore', hasAccount: true },
  // WHY: so the picker can be drawn with OpenRouter in it (`?readAloudDemo=openrouter` selects it).
  { id: 'openrouter-voice', service: 'OpenRouter', label: 'OpenRouter Gemini voice', voices: ['Kore', 'Puck', 'Charon'], defaultVoice: 'Kore', hasAccount: true },
];

/** WHY: the workbench browser has no speech engine of its own, so a fake one is put on the page: it lists three voices (or none, for `?readAloudDemo=novoice`) and
 *  "speaks" nothing, so the device-voice card can be drawn in both states. Workbench only. */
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
  // WHY `openrouter`: draws the Cloud card with OpenRouter already picked as the service.
  let settings: ReadAloudSettings = { mode: story() === 'cloud' || story() === 'openrouter' ? 'cloud' : story() === 'device' || story() === 'phone' || story() === 'browser' || story() === 'novoice' || story() === 'none' ? 'device' : story() === 'basic-offer' ? 'basic' : null, deviceVoice: null, basicVoice: voiceDemo(), basicByLang: {}, speed: SPEED_DEFAULT, makerId: story() === 'openrouter' ? 'openrouter-voice' : null, voice: story() === 'openrouter' ? 'Kore' : null };
    installFakeSpeechEngine();
  let handler: (e: TtsEvent | DeviceTtsEvent) => void = () => {};
  const status = async (): Promise<TtsStatus> => {
    const s = story();
    return {
      settings,
      // WHY null on phone / browser: the basic voice cannot run there, so the card hides it (same as the real backend's non-desktop answer).
      basic: s === 'phone' || s === 'browser' ? null : voicesDemo() === 'none' || s === 'removed' || s === 'offer' || s === 'basic-offer' ? { state: 'needs-download', sizeMb: 64 } : voicesDemo() === 'downloading' || s === 'downloading' ? { state: 'downloading', percent: 42 } : { state: 'ready' },
      // Spanish is on the computer, the other languages are still to download, so both kinds of heading can be drawn. `?readAloudDemo=language-offer`: none are.
      basicLangs: s === 'phone' || s === 'browser' ? null : Object.fromEntries(BASIC_LANGS.map((l) => [l, l === 'es' && s !== 'language-offer' ? { state: 'ready' as const } : { state: 'needs-download' as const, sizeMb: 20 }])),
      // Linux (and the plain workbench) never chose = the basic voice; any other computer, and the phone stories, = the device's own voice.
      defaultTier: s === 'phone' || s === 'browser' || (os() !== null && os() !== 'linux') ? 'device' : 'basic',
      cloud: s === 'none' ? { ready: false, reason: 'No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.' } : { ready: true, makerLabel: 'Google voice', service: 'Google', voice: 'Kore' },
      makers: MAKERS,
    };
  };
  return {
    tts: {
      status,
      download: () => {
        if (story() === 'downloading') { setTimeout(() => handler({ type: 'readiness', lang: 'en', state: { state: 'downloading', percent: 42 } }), 0); return new Promise(() => {}); }
        return Promise.resolve({ ok: true });
      },
      speak: async () => ({ ok: true as const, via: 'builtin' as const }),
      stop: async () => ({ ok: true as const }),
      ack: () => {},
      onEvent: (cb) => { handler = cb; return () => {}; },
    },
    prefsGet: async () => ({ readAloud: settings }),
    prefsSet: async (p) => { settings = { ...settings, ...p }; return { readAloud: settings }; },
  };
}
