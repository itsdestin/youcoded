// ~/.youcoded/media-prefs.json — the last maker per kind and the chosen voice (design §3).
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { BUILTIN_VOICES, SPEED_DEFAULT, clampSpeed, parseBasicVoice, type ReadAloudSettings } from '../../shared/tts-types';

type MediaKind = 'picture' | 'sound' | 'video';
export interface MediaPrefs {
  v: 1;
  lastMaker: Partial<Record<MediaKind, string>>;
  voice: string | null;
  /** The Read aloud voice (card 267 task 9): never chosen = the device's own default (a computer: the free built-in voice). */
  readAloud: ReadAloudSettings;
}
const defaultReadAloud = (): ReadAloudSettings => ({ mode: null, makerId: null, voice: null, builtinVoice: null, deviceVoice: null, basicVoice: null, speed: SPEED_DEFAULT });
const defaults = (): MediaPrefs => ({ v: 1, lastMaker: {}, voice: null, readAloud: defaultReadAloud() });
function parseReadAloud(j: any): ReadAloudSettings {
  return {
    // WHY anything unknown means "not chosen" (null), never cloud: a surprise value must never silently turn on a paid voice. null = the device's own default
    // (a Linux computer: the basic voice; any other device: its own voice).
    // WHY 'basic' is just one more accepted word: a file saved before it existed has no basicVoice and keeps its mode, voices and cloud choice untouched (no rewrite, no migration step to get wrong).
    mode: j?.mode === 'cloud' || j?.mode === 'builtin' || j?.mode === 'device' || j?.mode === 'basic' ? j.mode : null,
    makerId: typeof j?.makerId === 'string' ? j.makerId : null,
    voice: typeof j?.voice === 'string' ? j.voice : null,
    // WHY the range check: only the model's eleven speakers exist; a stray number would fail every built-in reading.
    builtinVoice: Number.isInteger(j?.builtinVoice) && j.builtinVoice >= 0 && j.builtinVoice < BUILTIN_VOICES.length ? j.builtinVoice : null,
    // WHY the list check: only the offered speakers exist in the downloaded model; and WHY the old eSpeak names ('en-us', 'gmw/en'...) land on null (the default voice)
    // instead of failing: a file saved while the basic voice was eSpeak keeps its mode 'basic' and simply reads in the new default voice.
    basicVoice: parseBasicVoice(j?.basicVoice),
    // WHY clamped on every read: the file is hand-editable and a phone can send a value; a stray one must never reach an engine (a speed of 0 or 1000 breaks them).
    speed: clampSpeed(j?.speed),
    deviceVoice: typeof j?.deviceVoice === 'string' && j.deviceVoice.length <= 500 ? j.deviceVoice : null,
  };
}

// WHY lenient parsing, unlike the spend ledger: this file holds no money. A corrupt or odd file
// just means "forget my last choice", so it falls back to defaults rather than refusing.
function parse(raw: string | null): MediaPrefs {
  if (!raw) return defaults();
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return defaults();
    const lastMaker: MediaPrefs['lastMaker'] = {};
    for (const k of ['picture', 'sound', 'video'] as const) {
      if (typeof j.lastMaker?.[k] === 'string') lastMaker[k] = j.lastMaker[k];
    }
    return { v: 1, lastMaker, voice: typeof j.voice === 'string' ? j.voice : null, readAloud: parseReadAloud(j.readAloud) };
  } catch { return defaults(); }
}

export class MediaPrefsStore {
  private readonly file: string;
  constructor(opts: { homeRoot?: string; file?: string } = {}) {
    // Same ~/.youcoded location NativeHome uses; injectable so tests never touch the real one.
    this.file = opts.file ?? path.join(opts.homeRoot ?? os.homedir(), '.youcoded', 'media-prefs.json');
  }

  async get(): Promise<MediaPrefs> {
    try { return parse(await fs.readFile(this.file, 'utf8')); } catch { return defaults(); }
  }

  /** Merge a patch; a `lastMaker` patch changes only the kinds it names. Locked because the dev
   *  and built apps share this folder. */
  async update(patch: { lastMaker?: MediaPrefs['lastMaker']; voice?: string | null; readAloud?: Partial<ReadAloudSettings> }): Promise<MediaPrefs> {
    let out = defaults();
    const ok = await mutateFileUnderLock(this.file, (raw) => {
      const cur = parse(raw);
      out = {
        v: 1,
        lastMaker: { ...cur.lastMaker, ...(patch.lastMaker ?? {}) },
        voice: patch.voice === undefined ? cur.voice : patch.voice,
        readAloud: parseReadAloud({ ...cur.readAloud, ...(patch.readAloud ?? {}) }),
      };
      return JSON.stringify(out);
    });
    if (!ok) throw new Error('Could not save media preferences (file busy).');
    return out;
  }
}
