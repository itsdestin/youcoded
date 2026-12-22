// The Read aloud choice of THIS device. The computer and the Android app own their backend, so it lives in
// media-prefs.json. A browser connected to a computer is refused media settings, so its choice stays in its
// own localStorage (two devices on one computer can read differently).
import type { ReadAloudSettings } from '../../../shared/tts-types';
import { SPEED_DEFAULT, clampSpeed, parseBasicByLang, parseBasicVoice, parseTier } from '../../../shared/tts-types';
import { getCapabilities } from '../../platform';

const KEY = 'youcoded-read-aloud-prefs';
const EMPTY: ReadAloudSettings = { mode: null, makerId: null, voice: null, deviceVoice: null, basicVoice: null, basicByLang: {}, speed: SPEED_DEFAULT };

function readLocal(): ReadAloudSettings {
  try {
    const j = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    return {
      mode: parseTier(j?.mode), // a saved 'builtin' voice no longer exists; it reads as the basic voice
      makerId: null, voice: null, // the cloud service and voice are the computer's (shown by status), never edited from here
      deviceVoice: typeof j?.deviceVoice === 'string' ? j.deviceVoice : null,
      basicVoice: parseBasicVoice(j?.basicVoice), // old eSpeak names read as the default voice
      basicByLang: parseBasicByLang(j?.basicByLang),
      speed: clampSpeed(j?.speed),
    };
  } catch { return { ...EMPTY }; }
}

export const readAloudPrefs = {
  /** True when this device keeps its own choice in its own backend (the computer, the Android app). */
  ownsBackendPrefs: (): boolean => !!getCapabilities().mediaOwner && !!window.claude?.media?.prefsGet,
  async get(): Promise<ReadAloudSettings> {
    if (readAloudPrefs.ownsBackendPrefs()) return (await window.claude.media.prefsGet()).readAloud;
    return readLocal();
  },
  async set(patch: Partial<ReadAloudSettings>): Promise<ReadAloudSettings> {
    if (readAloudPrefs.ownsBackendPrefs()) return (await window.claude.media.prefsSet(patch)).readAloud;
    const next = { ...readLocal(), ...patch };
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* benign: private mode: the choice lasts until the page closes */ }
    return next;
  },
};
