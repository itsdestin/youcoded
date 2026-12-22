// Streams a download to disk. WHY (performance rule 1): a video can be tens of megabytes; buffering it in
// the main process would stall everything, so bytes go socket -> file in chunks and no sync fs is used.
import fs from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MediaAbortError, MediaProviderError } from '../errors';
import { describeFailure, redact, tryJson } from './common';

const MAX_HOPS = 3;

/** `host` equals an entry, or ends with `.suffix` for a `*.suffix` entry. */
const hostAllowed = (host: string, allowed: readonly string[]): boolean =>
  allowed.some((a) => (a.startsWith('*.') ? host.endsWith(a.slice(1)) : host === a));

const fail = (message: string, detail: string, key: string) => new MediaProviderError('unknown', message, redact(detail, key));

/** GET `url` and write the body to `dest`.
 *  - Redirects are followed by hand (max 3 hops), each to https on an allowed host. WHY: the key rides on this
 *    request, and a redirect could carry it to a stranger. `headers` (which hold the key) go ONLY to the first
 *    host; a hop to another allowed host (a CDN) is sent bare.
 *  - Writes `dest.part` and renames when complete, so a dropped or stopped download never looks finished.
 *  - A zero-byte body, or one that is not video/*, is refused: it is an error page, not a video. */
export async function downloadToFile(
  fetchImpl: typeof fetch, url: string, headers: Record<string, string>, dest: string, key: string,
  signal: AbortSignal | undefined, allowedHosts: readonly string[],
): Promise<{ bytes: number }> {
  // Nothing was sent, so sent:false (the paid call happened long ago; this is a free GET).
  if (signal?.aborted) throw new MediaAbortError(false);
  let current = url; const firstHost = new URL(url).hostname;
  let res: Response | undefined;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    let u: URL;
    try { u = new URL(current); } catch { throw fail('The video link was not a valid address, so it was not downloaded.', `Link: ${current.slice(0, 200)}`, key); }
    if (u.protocol !== 'https:' || !hostAllowed(u.hostname, allowedHosts)) {
      throw fail('The video link pointed somewhere unexpected, so it was not downloaded.', `Link host: ${u.protocol}//${u.hostname}`, key);
    }
    try {
      res = await fetchImpl(current, { method: 'GET', headers: u.hostname === firstHost ? headers : {}, signal, redirect: 'manual' });
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw new MediaAbortError(true);
      throw fail('The video could not be downloaded.', `Network error: ${e instanceof Error ? `${e.name}: ${e.message}` : e}`, key);
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      const next = new URL(res.headers.get('location')!, current).toString();
      await res.body?.cancel().catch(() => {}); // benign: closing a body we are done with
      if (hop === MAX_HOPS) throw fail('The video link redirected too many times, so it was not downloaded.', `Stopped after ${MAX_HOPS} redirects`, key);
      current = next; continue;
    }
    break;
  }
  const r = res!;
  if (r.status < 200 || r.status >= 300 || !r.body) {
    let text = ''; try { text = await r.text(); } catch { /* benign: the status is what matters */ }
    throw new MediaProviderError('unknown', `The video could not be downloaded (HTTP ${r.status}).`, describeFailure(r.status, text, tryJson(text), key));
  }
  const type = (r.headers.get('content-type') ?? '').toLowerCase();
  if (!type.startsWith('video/')) {
    await r.body.cancel().catch(() => {}); // benign: closing a body we are done with
    throw fail('The download was not a video.', `HTTP ${r.status}; content-type: ${type || 'none'}`, key);
  }
  const part = `${dest}.part`;
  // WHY remove first: a stale .part from a crashed earlier run must never be mixed with, or mistaken for, this one.
  await rm(part, { force: true });
  let bytes = 0;
  try {
    const src = Readable.fromWeb(r.body as any);
    src.on('data', (c: Buffer) => { bytes += c.length; });
    await pipeline(src, fs.createWriteStream(part, { flags: 'wx' }), { signal });
    if (bytes === 0) throw fail('The video download was empty.', `HTTP ${r.status}; content-type: ${type}; 0 bytes`, key);
    await rename(part, dest);
  } catch (e) {
    await rm(part, { force: true }).catch(() => {}); // benign: deleting a half-written file; a leftover is harmless
    if ((e as Error)?.name === 'AbortError') throw new MediaAbortError(true);
    if (e instanceof MediaProviderError) throw e;
    throw fail('The video download was interrupted.', `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? e}`, key);
  }
  return { bytes };
}

/** Hosts that may serve a finished video, per service. */
export const OPENROUTER_VIDEO_HOSTS = ['openrouter.ai', '*.openrouter.ai'] as const;
export const GOOGLE_VIDEO_HOSTS = ['generativelanguage.googleapis.com', '*.googleapis.com', '*.googleusercontent.com'] as const;
