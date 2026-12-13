// Loading a made file by media id (card #267, design §8): media:info (name, maker, cost, size) then media:read (the bytes).
// WHY a small cache keyed by chat + media id: the chat list unmounts rows that scroll away; without it every scroll back would re-read a multi-megabyte
// picture through the bridge. Capped (data addresses are big), oldest dropped first.
import { useEffect, useState } from 'react';
import type { MediaInfoResult, MediaReadResult } from '../../../shared/media-types';

interface LoadedMedia {
  info: Extract<MediaInfoResult, { ok: true }>['info'];
  /** A data: address ready for <img>. Absent when the file is not here or too large to bring here. */
  src?: string;
  /** Why there is no picture: 'not-here' (made elsewhere or deleted) or 'too-large'. */
  missing?: 'not-here' | 'too-large';
}
export type MediaLoad = { state: 'loading' } | { state: 'gone' } | { state: 'ready'; media: LoadedMedia };

const CACHE_MAX = 12;
const cache = new Map<string, Promise<MediaLoad>>();

const bridge = () => (window as any).claude?.media as { info: (s: string, m: string) => Promise<MediaInfoResult>; read: (s: string, m: string) => Promise<MediaReadResult> } | undefined;

async function load(sessionId: string, mediaId: string): Promise<MediaLoad> {
  const b = bridge();
  if (!b) return { state: 'gone' };
  const info = await b.info(sessionId, mediaId).catch(() => null);
  // "no such file" = made on another computer, another chat's id or never recorded: the box says it is not here (never a broken picture).
  if (!info || !info.ok) return { state: 'gone' };
  if (!info.info.onThisComputer) return { state: 'ready', media: { info: info.info, missing: 'not-here' } };
  const read = await b.read(sessionId, mediaId).catch(() => null);
  if (!read || !read.ok) {
    return { state: 'ready', media: { info: info.info, missing: read && /too large/i.test(read.error) ? 'too-large' : 'not-here' } };
  }
  return { state: 'ready', media: { info: info.info, src: `data:${read.mime};base64,${read.base64}` } };
}

/** Starts (or reuses) the load; exported for the actions that need the same bytes. */
function loadMedia(sessionId: string, mediaId: string): Promise<MediaLoad> {
  const key = `${sessionId}:${mediaId}`;
  let p = cache.get(key);
  if (!p) {
    p = load(sessionId, mediaId);
    cache.set(key, p);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
    // A failed load must not be remembered: the next mount asks again.
    void p.then((r) => { if (r.state === 'gone') cache.delete(key); });
  }
  return p;
}
export function clearMediaCache(): void { cache.clear(); }

export function useMediaFile(sessionId: string, mediaId: string): MediaLoad {
  const [value, setValue] = useState<MediaLoad>({ state: 'loading' });
  useEffect(() => {
    let live = true;
    setValue({ state: 'loading' });
    void loadMedia(sessionId, mediaId).then((r) => { if (live) setValue(r); });
    return () => { live = false; };
  }, [sessionId, mediaId]);
  return value;
}
