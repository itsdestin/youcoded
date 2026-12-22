// Shared by the media providers: ONE request, typed failures, never a retry: a timed out or 5xx paid request may have been billed.
import { MediaAbortError, MediaProviderError } from '../errors';
import { readImageInfo } from '../image-size';
import type { PictureResult } from '../types';

export function redact(text: string, key: string): string {
  return key ? text.split(key).join('[key]') : text;
}

/** Longest a paid request may take (pictures: ~60-120 s), so a silent service cannot hold the chat's limit. A timeout counts as
 *  "may have been charged". */
export const PAID_REQUEST_TIMEOUT_MS = 300_000;

/** Caller's signal plus the timeout. */
function withTimeout(signal: AbortSignal | null | undefined): { signal: AbortSignal; done: () => void; timedOut: () => boolean } {
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (signal?.aborted) ac.abort(); else signal?.addEventListener('abort', onAbort, { once: true });
  let fired = false;
  const timer = setTimeout(() => { fired = true; ac.abort(); }, PAID_REQUEST_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();
  // `fired` tells a timeout from Stop.
  return { signal: ac.signal, done: () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }, timedOut: () => fired && !signal?.aborted };
}

/** Sends exactly once. Already aborted = never sent; abort later = sent:true. Other network failures are 'unknown' with the
 *  error's own text. */
export async function sendOnce(
  fetchImpl: typeof fetch, url: string, init: RequestInit, key: string,
): Promise<{ status: number; text: string }> {
  if (init.signal?.aborted) throw new MediaAbortError(false);
  const t = withTimeout(init.signal);
  try {
    let res: Response;
    try {
      // A redirect would re-send the paid POST and key elsewhere.
      res = await fetchImpl(url, { ...init, signal: t.signal, redirect: 'error' });
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw new MediaAbortError(true, t.timedOut());
      const detail = redact(e instanceof Error ? `${e.name}: ${e.message}` : String(e), key);
      throw new MediaProviderError('unknown', 'The request could not be completed.', `Network error: ${detail}`);
    }
    let text: string;
    try { text = await res.text(); } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw new MediaAbortError(true, t.timedOut());
      throw new MediaProviderError('unknown', 'The reply could not be read.', redact(`HTTP ${res.status}; body unreadable: ${(e as Error)?.message ?? e}`, key));
    }
    return { status: res.status, text };
  } finally { t.done(); }
}

/** A 2xx with an `error` object and no picture is a failure; returns the status to classify by, else null. */
export function failureStatus(status: number, parsed: any, hasImage: boolean): number | null {
  if (status < 200 || status >= 300) return status;
  if (parsed && typeof parsed === 'object' && parsed.error && !hasImage) {
    const n = Number(parsed.error.code ?? parsed.error.status);
    return Number.isInteger(n) && n >= 100 && n < 600 ? n : status;
  }
  return null;
}

export function tryJson(text: string): any {
  try { return JSON.parse(text); } catch { return undefined; }
}

export function describeFailure(status: number, text: string, parsed: any, key: string): string {
  const own = parsed?.error?.message ?? parsed?.error ?? parsed?.message;
  const said = typeof own === 'string' ? own : own ? JSON.stringify(own) : text;
  return redact(`HTTP ${status}: ${said}`.slice(0, 1500), key);
}

export function unknownError(status: number, text: string, parsed: any, key: string): MediaProviderError {
  const detail = describeFailure(status, text, parsed, key);
  return new MediaProviderError('unknown', `The service returned an error (HTTP ${status}).`, detail);
}

/** An unusable 200: the money may be spent. */
export function unreadable(why: string, text: string, key: string): MediaProviderError {
  return new MediaProviderError('unknown', 'The service replied, but the picture could not be read.', redact(`${why}. Reply began: ${text.slice(0, 400)}`, key));
}

export function toPicture(bytes: Uint8Array, costUsd: number | undefined, costComputed: boolean, text: string, key: string): PictureResult {
  // Dimensions from the real header, never the request.
  const info = readImageInfo(bytes);
  if (!info) throw unreadable('The returned bytes are not a PNG, JPEG or WebP picture', text.length > 400 ? '' : text, key);
  return { bytes, mime: info.mime, width: info.width, height: info.height, costUsd, costComputed };
}

export function fromBase64(b64: unknown): Uint8Array | null {
  if (typeof b64 !== 'string' || !b64) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.length ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : null;
}

// ---- shared by sound and video ----
const OPENROUTER_BILLING_URL = 'https://openrouter.ai/settings/credits';

/** Money may be spent, so 'unknown'. */
export function unreadableReply(what: string, why: string, text: string, key: string): MediaProviderError {
  return new MediaProviderError('unknown', `The service replied, but the ${what} could not be read.`, redact(`${why}. Reply began: ${text.slice(0, 400)}`, key));
}

/** Only what OpenRouter itself states. */
export function mapOpenRouterFailure(failed: number, text: string, parsed: any, key: string): MediaProviderError {
  const detail = describeFailure(failed, text, parsed, key);
  if (failed === 402) {
    const source = parsed?.error?.metadata?.limit_source;
    if (source === 'openrouter_credits') return new MediaProviderError('out-of-credit', 'OpenRouter is out of credit.', detail, OPENROUTER_BILLING_URL);
    if (source === 'openrouter_in_flight_budget') return new MediaProviderError('busy', 'OpenRouter is busy right now.', detail);
    return unknownError(failed, text, parsed, key);
  }
  if (failed === 429) return new MediaProviderError('busy', 'OpenRouter is busy right now.', detail);
  if (Array.isArray(parsed?.error?.metadata?.reasons)) return new MediaProviderError('refused', 'The request was refused.', detail);
  return unknownError(failed, text, parsed, key);
}

/** RESOURCE_EXHAUSTED also means quota or billing: busy only if the message says rate limit. */
export function mapGoogleFailure(failed: number, text: string, parsed: any, key: string): MediaProviderError {
  const detail = describeFailure(failed, text, parsed, key);
  const msg = String(parsed?.error?.message ?? '');
  if (failed === 429 && /rate.?limit|too many requests|requests per minute/i.test(msg)) return new MediaProviderError('busy', 'Google is busy right now.', detail);
  return unknownError(failed, text, parsed, key);
}

/** Could a later poll get past this? */
export const isTransientStatus = (s: number): boolean => s === 408 || s === 429 || s >= 500;

/** sendOnce keeping BYTES: res.text() would corrupt audio. */
export async function sendOnceBytes(
  fetchImpl: typeof fetch, url: string, init: RequestInit, key: string,
): Promise<{ status: number; bytes: Buffer; text: string }> {
  if (init.signal?.aborted) throw new MediaAbortError(false);
  const t = withTimeout(init.signal);
  try {
    let res: Response;
    try {
      res = await fetchImpl(url, { ...init, signal: t.signal, redirect: 'error' });
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw new MediaAbortError(true, t.timedOut());
      const detail = redact(e instanceof Error ? `${e.name}: ${e.message}` : String(e), key);
      throw new MediaProviderError('unknown', 'The request could not be completed.', `Network error: ${detail}`);
    }
    let bytes: Buffer;
    try { bytes = Buffer.from(await res.arrayBuffer()); } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw new MediaAbortError(true, t.timedOut());
      throw new MediaProviderError('unknown', 'The reply could not be read.', redact(`HTTP ${res.status}; body unreadable: ${(e as Error)?.message ?? e}`, key));
    }
    // Only error replies are decoded.
    return { status: res.status, bytes, text: res.status >= 200 && res.status < 300 ? '' : bytes.toString('utf8') };
  } finally { t.done(); }
}

/** Walks the chunks (the header is not always 44 bytes). Null if not PCM RIFF/WAVE; data size 0, 0xFFFFFFFF or overrunning = to
 *  the end. */
export function parseWav(buf: Buffer): { durationSec: number; dataBytes: number } | null {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null;
  let pos = 12; let byteRate = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4); const size = buf.readUInt32LE(pos + 4); const body = pos + 8;
    if (id === 'fmt ' && body + 16 <= buf.length) byteRate = buf.readUInt32LE(body + 8);
    if (id === 'data') {
      const remaining = buf.length - body;
      const dataBytes = size === 0 || size === 0xffffffff || size > remaining ? remaining : size;
      return byteRate > 0 ? { durationSec: dataBytes / byteRate, dataBytes } : null;
    }
    pos = body + size + (size % 2);
  }
  return null;
}
