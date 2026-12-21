// The Read aloud choice of THIS device (card 267, read-aloud tiers: "saved per device").
//  - the computer and the Android app are the owner of their own backend: the choice lives in its media-prefs.json (window.claude.media);
//  - a phone/tablet/other browser connected to a computer is NOT the owner (the backend refuses it the media settings, and the file is the computer's),
//    so its choice lives in that browser's own localStorage. Two devices on one computer can therefore read differently.
import type { ReadAloudSettings } from '../../../shared/tts-types';
import { BUILTIN_VOICES, SPEED_DEFAULT, clampSpeed, parseBasicVoice } from '../../../shared/tts-types';
import { getCapabilities } from '../../platform';

const KEY = 'youcoded-read-aloud-prefs';
const EMPTY: ReadAloudSettings = { mode: null, makerId: null, voice: null, builtinVoice: null, deviceVoice: null, basicVoice: null, speed: SPEED_DEFAULT };

function readLocal(): ReadAloudSettings {
  try {
    const j = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    return {
      mode: j?.mode === 'cloud' || j?.mode === 'builtin' || j?.mode === 'device' || j?.mode === 'basic' ? j.mode : null,
      makerId: null, voice: null, // the cloud service and voice are the computer's (shown by status), never edited from here
      builtinVoice: Number.isInteger(j?.builtinVoice) && j.builtinVoice >= 0 && j.builtinVoice < BUILTIN_VOICES.length ? j.builtinVoice : null,
      deviceVoice: typeof j?.deviceVoice === 'string' ? j.deviceVoice : null,
      basicVoice: parseBasicVoice(j?.basicVoice), // WHY: old eSpeak names read as the default voice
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
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* private mode: the choice lasts until the page closes */ }
    return next;
  },
};
