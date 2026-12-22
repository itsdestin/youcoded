// Loading a made file by media id (card #267, design §8): media:info (name, maker, cost, size) then media:read (the bytes).
//
// WHY a cache keyed by chat + media id: the chat list unmounts rows that scroll away; without it every scroll back would re-read a multi-megabyte
// picture through the bridge.
// WHY object addresses (blob:) and not data: addresses (R5): a data address is the picture as base64 TEXT (a third bigger than the file) and lives
// as long as anything holds it; a blob is the bytes once, and is let go (revoked) when its entry is evicted. An entry still on screen is never evicted.
// WHY a synchronous "resolved" map beside the promise cache (R4 / performance rule 12): a promise can only be read a frame late. A row that scrolls
// back in starts from the resolved value, so it paints the picture itself on its first frame and the chat does not jump. And the size is reported as
// soon as media:info answers, so even a first load reserves the right height before the bytes arrive.
import { useEffect, useState } from 'react';
import type { MediaInfoResult, MediaReadResult } from '../../../shared/media-types';
import { wavPeaks } from './media-audio';

type Info = Extract<MediaInfoResult, { ok: true }>['info'];
interface LoadedMedia {
  info: Info;
  /** An object address ready for <img>. Absent when the file is not here or too large to bring here. */
  src?: string;
  /** Why there is no picture: 'not-here' (made elsewhere or deleted) or 'too-large'. */
  missing?: 'not-here' | 'too-large';
  /** A sound only: its wave (loudness 0 to 1 per bar), read from the WAV once when the bytes arrive. Absent = the box draws an even row. */
  peaks?: number[];
}
/** `size` is the picture's own width/height once media:info has answered, so the placeholder can already have the right shape. */
export type MediaLoad = { state: 'loading'; size?: { width: number; height: number } } | { state: 'gone' } | { state: 'ready'; media: LoadedMedia };

/** WHY a cap on audio: a sound is decoded for its wave and held as a blob; the largest speech either maker can send (4,000 characters) is about 15 MB, so 20 MB is generous, and anything bigger is named instead of loaded. */
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const CACHE_MAX = 12;
/** Beyond this the oldest unused pictures are let go even if there are fewer than CACHE_MAX of them. */
const CACHE_MAX_BYTES = 96 * 1024 * 1024;

interface Entry { promise: Promise<MediaLoad>; resolved?: MediaLoad; url?: string; bytes: number; refs: number; info?: Info; onInfo: Set<(i: Info) => void> }
const cache = new Map<string, Entry>();

const bridge = () => (window as any).claude?.media as { info: (s: string, m: string) => Promise<MediaInfoResult>; read: (s: string, m: string) => Promise<MediaReadResult> } | undefined;
const keyOf = (sessionId: string, mediaId: string) => `${sessionId}:${mediaId}`;

function blobUrl(mime: string, data: { bytes?: Uint8Array; base64?: string }): { url: string; bytes: number; peaks?: number[] } {
  // WHY bytes first: the desktop door hands them over ready; base64 is only the phone / remote-browser door (see MediaReadResult).
  // WHY Uint8Array.from over the decoded string and not an index loop: the engine runs it natively, and a few megabytes of audio no longer hold the page for a visible moment.
  const arr: Uint8Array<ArrayBuffer> = (data.bytes as Uint8Array<ArrayBuffer> | undefined) ?? Uint8Array.from(atob(data.base64 ?? ''), (c) => c.charCodeAt(0));
  // WHY here: the bytes are in hand now and nowhere else; a sound's wave costs one pass over them and is kept with the entry (nothing re-reads the audio later).
  const peaks = mime.startsWith('audio/') ? wavPeaks(arr) ?? undefined : undefined;
  return { url: URL.createObjectURL(new Blob([arr], { type: mime })), bytes: arr.length, ...(peaks ? { peaks } : {}) };
}

async function load(sessionId: string, mediaId: string, entry: () => Entry | undefined): Promise<MediaLoad> {
  const b = bridge();
  if (!b) return { state: 'gone' };
  const info = await b.info(sessionId, mediaId).catch(() => null); // benign: a null answer is drawn as the "not on this computer" box
  // "no such file" = made on another computer, another chat's id or never recorded: the box says it is not here (never a broken picture).
  if (!info || !info.ok) return { state: 'gone' };
  const e = entry(); if (e) { e.info = info.info; e.onInfo.forEach((cb) => cb(info.info)); } // lets a mounted row reserve the height before the bytes arrive
  if (!info.info.onThisComputer) return { state: 'ready', media: { info: info.info, missing: 'not-here' } };
  // Named, never read: an oversized sound costs nothing to show as "too large".
  if (info.info.mime?.startsWith('audio/') && (info.info.sizeBytes ?? 0) > MAX_AUDIO_BYTES) return { state: 'ready', media: { info: info.info, missing: 'too-large' } };
  const read = await b.read(sessionId, mediaId).catch(() => null); // benign: a null answer is drawn as the "not on this computer" box
  if (!read || !read.ok) {
    return { state: 'ready', media: { info: info.info, missing: read && /too large/i.test(read.error) ? 'too-large' : 'not-here' } };
  }
  const made = blobUrl(read.mime, read);
  const e2 = entry(); if (e2) { e2.url = made.url; e2.bytes = made.bytes; } else URL.revokeObjectURL(made.url); // evicted while loading: nobody will ever show it
  return { state: 'ready', media: { info: info.info, src: made.url, ...(made.peaks ? { peaks: made.peaks } : {}) } };
}

function release(key: string, e: Entry) {
  if (e.url) URL.revokeObjectURL(e.url);
  cache.delete(key);
}
/** Lets go of the oldest entries nobody is showing until the cache is back under its limits. */
function evict() {
  let total = 0; for (const e of cache.values()) total += e.bytes;
  for (const [key, e] of cache) {
    if (cache.size <= CACHE_MAX && total <= CACHE_MAX_BYTES) break;
    if (e.refs > 0) continue; // on screen right now: never pull its picture out from under it
    total -= e.bytes; release(key, e);
  }
}

/** Starts (or reuses) the load. */
function entryFor(sessionId: string, mediaId: string): Entry {
  const key = keyOf(sessionId, mediaId);
  let e = cache.get(key);
  if (!e) {
    const fresh: Entry = { bytes: 0, refs: 0, onInfo: new Set(), promise: undefined as unknown as Promise<MediaLoad> };
    fresh.promise = load(sessionId, mediaId, () => (cache.get(key) === fresh ? fresh : undefined)).then((r) => {
      fresh.resolved = r;
      // A failed load must not be remembered: the next mount asks again.
      if (r.state === 'gone' && cache.get(key) === fresh) cache.delete(key);
      // WHY not a video still being made: its answer changes the moment it finishes, and a remembered "making" would hold the card on the
      // progress line after the file exists.
      if (r.state === 'ready' && r.media.info.jobState === 'making' && cache.get(key) === fresh) cache.delete(key);
      evict(); // its bytes now count toward the limit
      return r;
    });
    cache.set(key, fresh);
    e = fresh;
  }
  return e;
}

export function clearMediaCache(): void { for (const [k, e] of [...cache]) release(k, e); }

/** The value already known for this file, if any (used as the first frame's state). */
function peek(sessionId: string, mediaId: string): MediaLoad | undefined { return cache.get(keyOf(sessionId, mediaId))?.resolved; }

export function useMediaFile(sessionId: string, mediaId: string): MediaLoad {
  const initial = (): MediaLoad => peek(sessionId, mediaId) ?? { state: 'loading' };
  const [value, setValue] = useState<MediaLoad>(initial);
  // The state belongs to the file it was made for; when the file changes the first frame must already be the new file's (no one-frame flash of the old).
  const [forKey, setForKey] = useState(keyOf(sessionId, mediaId));
  if (forKey !== keyOf(sessionId, mediaId)) { setForKey(keyOf(sessionId, mediaId)); setValue(initial()); }
  useEffect(() => {
    let live = true;
    const e = entryFor(sessionId, mediaId);
    e.refs++; // WHY before evict(): the file about to be shown must never be the one let go
    evict();
    const sized = (i: Info) => { if (live && i.width && i.height) setValue((v) => (v.state === 'loading' ? { state: 'loading', size: { width: i.width!, height: i.height! } } : v)); };
    if (e.resolved) setValue(e.resolved);
    else {
      if (e.info) sized(e.info); else e.onInfo.add(sized);
      void e.promise.then((r) => { if (live) setValue(r); });
    }
    return () => { live = false; e.onInfo.delete(sized); e.refs--; evict(); };
  }, [sessionId, mediaId]);
  return value;
}
