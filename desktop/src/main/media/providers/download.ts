// Streams a download to disk: a video is too big to buffer in the main process.
import fs from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MediaAbortError, MediaProviderError } from '../errors';
import { describeFailure, isTransientStatus, redact, tryJson } from './common';

const MAX_HOPS = 3;

/** `host` equals an entry, or ends with `.suffix` for a `*.suffix` entry. */
const hostAllowed = (host: string, allowed: readonly string[]): boolean =>
  allowed.some((a) => (a.startsWith('*.') ? host.endsWith(a.slice(1)) : host === a));

const fail = (message: string, detail: string, key: string) => new MediaProviderError('unknown', message, redact(detail, key));

/** Security: redirects are followed by hand (3, https, allowed hosts) and `headers` (the key) go only to the first host. Writes
 *  `dest.part` then renames; an empty or non-video body is refused. */
export async function downloadToFile(
  fetchImpl: typeof fetch, url: string, headers: Record<string, string>, dest: string, key: string,
  signal: AbortSignal | undefined, allowedHosts: readonly string[],
): Promise<{ bytes: number }> {
  // A free GET: sent:false.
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
    const refused = r.status >= 400 && !isTransientStatus(r.status);
    throw new MediaProviderError('unknown', `The video could not be downloaded (HTTP ${r.status}).`, describeFailure(r.status, text, tryJson(text), key), undefined, refused);
  }
  const type = (r.headers.get('content-type') ?? '').toLowerCase();
  if (!type.startsWith('video/')) {
    await r.body.cancel().catch(() => {}); // benign: closing a body we are done with
    throw fail('The download was not a video.', `HTTP ${r.status}; content-type: ${type || 'none'}`, key);
  }
  const part = `${dest}.part`;
  // A stale .part must not be mistaken for this one.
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
