// ~/.youcoded/media-prefs.json — the last maker per kind and the chosen voice (design §3).
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mutateFileUnderLock } from '../artifacts/cas-write';

type MediaKind = 'picture' | 'sound' | 'video';
export interface MediaPrefs {
  v: 1;
  lastMaker: Partial<Record<MediaKind, string>>;
  voice: string | null;
}
const defaults = (): MediaPrefs => ({ v: 1, lastMaker: {}, voice: null });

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
    return { v: 1, lastMaker, voice: typeof j.voice === 'string' ? j.voice : null };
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
  async update(patch: { lastMaker?: MediaPrefs['lastMaker']; voice?: string | null }): Promise<MediaPrefs> {
    let out = defaults();
    const ok = await mutateFileUnderLock(this.file, (raw) => {
      const cur = parse(raw);
      out = {
        v: 1,
        lastMaker: { ...cur.lastMaker, ...(patch.lastMaker ?? {}) },
        voice: patch.voice === undefined ? cur.voice : patch.voice,
      };
      return JSON.stringify(out);
    });
    if (!ok) throw new Error('Could not save media preferences (file busy).');
    return out;
  }
}
