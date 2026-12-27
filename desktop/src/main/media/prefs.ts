// ~/.youcoded/media-prefs.json — the last maker per kind and the chosen voice (design §3).
import { notePrefsChanged } from '../synced-prefs/bus';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { SPEED_DEFAULT, clampSpeed, parseBasicByLang, parseBasicVoice, parseTier, type ReadAloudSettings } from '../../shared/tts-types';

type MediaKind = 'picture' | 'sound' | 'video';
export interface MediaPrefs {
  v: 1;
  lastMaker: Partial<Record<MediaKind, string>>;
  voice: string | null;
  /** Never chosen = the device's own default voice. */
  readAloud: ReadAloudSettings;
}
const defaultReadAloud = (): ReadAloudSettings => ({ mode: null, makerId: null, voice: null, deviceVoice: null, basicVoice: null, basicByLang: {}, speed: SPEED_DEFAULT });
const defaults = (): MediaPrefs => ({ v: 1, lastMaker: {}, voice: null, readAloud: defaultReadAloud() });
function parseReadAloud(j: any): ReadAloudSettings {
  return {
    // Unknown = null, never cloud: a surprise value must not turn on a paid voice. parseTier reads the removed Kokoro 'builtin' as 'basic'.
    mode: parseTier(j?.mode),
    makerId: typeof j?.makerId === 'string' ? j.makerId : null,
    voice: typeof j?.voice === 'string' ? j.voice : null,
    // Only speakers in the downloaded model; old eSpeak names become the default.
    basicVoice: parseBasicVoice(j?.basicVoice),
    basicByLang: parseBasicByLang(j?.basicByLang),
    // Clamped on read: a stray speed breaks engines.
    speed: clampSpeed(j?.speed),
    deviceVoice: typeof j?.deviceVoice === 'string' && j.deviceVoice.length <= 500 ? j.deviceVoice : null,
  };
}

// Lenient, unlike the ledger: no money here.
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
    // Same ~/.youcoded NativeHome uses.
    this.file = opts.file ?? path.join(opts.homeRoot ?? os.homedir(), '.youcoded', 'media-prefs.json');
  }

  async get(): Promise<MediaPrefs> {
    try { return parse(await fs.readFile(this.file, 'utf8')); } catch { return defaults(); }
  }

  /** `lastMaker` changes only the kinds named. Locked: dev and built apps share the folder. */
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
    notePrefsChanged();
    return out;
  }
}
