// window.claude.tts and the voice prefs for the workbench (card 267 task 9): a fake voice, so every Read aloud state can be drawn and photographed.
// `?readAloudDemo=` picks the story: 1 (a reading part-way, frozen), offer (the voice is not downloaded), downloading (42 percent), ready (reads
// silently), removed (voice not on this computer, nothing started), none (no voice at all), phone (the phone's own voice).
import type { TtsBridge, TtsStatus, TtsEvent, PhoneTtsEvent, ReadAloudSettings } from '../../../shared/tts-types';

const story = () => (typeof location === 'undefined' ? '1' : new URLSearchParams(location.search).get('readAloudDemo') ?? '1');
const MAKERS: TtsStatus['makers'] = [
  { id: 'openai-voice', service: 'OpenAI', label: 'OpenAI voice', voices: ['marin', 'nova', 'onyx', 'shimmer'], defaultVoice: 'marin', hasAccount: true },
  { id: 'gemini-voice', service: 'Google', label: 'Google voice', voices: ['Kore', 'Puck', 'Charon'], defaultVoice: 'Kore', hasAccount: true },
  // WHY: so the picker can be drawn with OpenRouter in it (`?readAloudDemo=openrouter` selects it).
  { id: 'openrouter-voice', service: 'OpenRouter', label: 'OpenRouter Gemini voice', voices: ['Kore', 'Puck', 'Charon'], defaultVoice: 'Kore', hasAccount: true },
];

export function createTtsMock(): { tts: TtsBridge; prefsGet: () => Promise<{ readAloud: ReadAloudSettings }>; prefsSet: (p: Partial<ReadAloudSettings>) => Promise<{ readAloud: ReadAloudSettings }> } {
  // WHY `openrouter`: draws the Cloud card with OpenRouter already picked as the service.
  let settings: ReadAloudSettings = { mode: story() === 'cloud' || story() === 'openrouter' ? 'cloud' : 'builtin', makerId: story() === 'openrouter' ? 'openrouter-voice' : null, voice: story() === 'openrouter' ? 'Kore' : null };
  let removed = false;
  let handler: (e: TtsEvent | PhoneTtsEvent) => void = () => {};
  const status = async (): Promise<TtsStatus> => {
    const s = story();
    return {
      settings,
      route: s === 'none' ? 'none' : s === 'phone' ? 'phone' : settings.mode,
      builtin: removed || s === 'removed' || s === 'offer' || s === 'downloading' ? { state: 'needs-download', sizeMb: 65 } : { state: 'ready' },
      cloud: s === 'none' ? { ready: false, reason: 'No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.' } : { ready: true, makerLabel: 'Google voice', service: 'Google', voice: 'Kore' },
      makers: MAKERS,
    };
  };
  return {
    tts: {
      status,
      download: () => {
        if (story() === 'downloading') { setTimeout(() => handler({ type: 'readiness', state: { state: 'downloading', percent: 42 } }), 0); return new Promise(() => {}); }
        return Promise.resolve({ ok: true });
      },
      remove: async () => { removed = true; return { ok: true }; },
      speak: async () => ({ ok: true as const, via: 'builtin' as const }),
      stop: async () => ({ ok: true as const }),
      ack: () => {},
      onEvent: (cb) => { handler = cb; return () => {}; },
    },
    prefsGet: async () => ({ readAloud: settings }),
    prefsSet: async (p) => { settings = { ...settings, ...p }; return { readAloud: settings }; },
  };
}
