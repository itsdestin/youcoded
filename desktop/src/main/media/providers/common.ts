// Pieces the three picture providers share: ONE request, no retries, typed failures.
// WHY no retry here (design §6): a paid request that timed out or returned 5xx may still have been
// billed, so repeating it could charge twice. Deliberately NOT using providers/provider-failure.ts'
// retry wrappers. The assistant may ask again; that goes back through the money card.
import { MediaProviderError } from '../errors';
import { readImageInfo } from '../image-size';
import type { PictureResult } from '../types';

function redact(text: string, key: string): string {
  return key ? text.split(key).join('[key]') : text;
}

/** Sends exactly once. An abort propagates untouched (the runner owns Stop); any other network
 *  failure becomes 'unknown' with only the error's own text — no guessed cause. */
export async function sendOnce(
  fetchImpl: typeof fetch, url: string, init: RequestInit, key: string,
): Promise<{ status: number; text: string }> {
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    const detail = redact(e instanceof Error ? `${e.name}: ${e.message}` : String(e), key);
    throw new MediaProviderError('unknown', 'The request could not be completed.', `Network error: ${detail}`);
  }
  let text: string;
  try { text = await res.text(); } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    throw new MediaProviderError('unknown', 'The reply could not be read.', redact(`HTTP ${res.status}; body unreadable: ${(e as Error)?.message ?? e}`, key));
  }
  return { status: res.status, text };
}

export function tryJson(text: string): any {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** `HTTP 502: <the service's own message, else the first part of its body>` */
export function describeFailure(status: number, text: string, parsed: any, key: string): string {
  const own = parsed?.error?.message ?? parsed?.error ?? parsed?.message;
  const said = typeof own === 'string' ? own : own ? JSON.stringify(own) : text;
  return redact(`HTTP ${status}: ${said}`.slice(0, 1500), key);
}

export function unknownError(status: number, text: string, parsed: any, key: string): MediaProviderError {
  const detail = describeFailure(status, text, parsed, key);
  return new MediaProviderError('unknown', `The service returned an error (HTTP ${status}).`, detail);
}

/** A 200 we could not make sense of (bad JSON, no image, not a picture). The money may be spent. */
export function unreadable(why: string, text: string, key: string): MediaProviderError {
  return new MediaProviderError('unknown', 'The service replied, but the picture could not be read.', redact(`${why}. Reply began: ${text.slice(0, 400)}`, key));
}

export function toPicture(bytes: Uint8Array, costUsd: number | undefined, costComputed: boolean, text: string, key: string): PictureResult {
  // WHY required: width/height must come from the actual image header, never the request.
  const info = readImageInfo(bytes);
  if (!info) throw unreadable('The returned bytes are not a PNG, JPEG or WebP picture', text.length > 400 ? '' : text, key);
  return { bytes, mime: info.mime, width: info.width, height: info.height, costUsd, costComputed };
}

export function fromBase64(b64: unknown): Uint8Array | null {
  if (typeof b64 !== 'string' || !b64) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.length ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : null;
}
