// Pieces the three picture providers share: ONE request, no retries, typed failures.
// WHY no retry here (design §6): a paid request that timed out or returned 5xx may still have been
// billed, so repeating it could charge twice. Deliberately NOT using providers/provider-failure.ts'
// retry wrappers. The assistant may ask again; that goes back through the money card.
import { MediaAbortError, MediaProviderError } from '../errors';
import { readImageInfo } from '../image-size';
import type { PictureResult } from '../types';

export function redact(text: string, key: string): string {
  return key ? text.split(key).join('[key]') : text;
}

/** WHY 5 minutes: pictures are the slowest paid request and take about 60-120 s at the services' worst (high-quality image models); 300 s is 2.5x
 *  that, so a real slow answer is never cut off, while a service that accepted the call and went silent no longer holds the chat's limit forever.
 *  Speech and video-start requests answer in far less. A timeout is reported exactly like Stop after sending: "may have been charged". */
export const PAID_REQUEST_TIMEOUT_MS = 300_000;

/** The caller's signal plus the whole-request timeout, and a way to stop the timer once the body is read. */
function withTimeout(signal: AbortSignal | null | undefined): { signal: AbortSignal; done: () => void; timedOut: () => boolean } {
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (signal?.aborted) ac.abort(); else signal?.addEventListener('abort', onAbort, { once: true });
  let fired = false;
  const timer = setTimeout(() => { fired = true; ac.abort(); }, PAID_REQUEST_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();
  // WHY `fired`: lets the caller tell "the time ran out" from "the person pressed Stop" (both look like an AbortError).
  return { signal: ac.signal, done: () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }, timedOut: () => fired && !signal?.aborted };
}

/** Sends exactly once. Abort handling (see MediaAbortError): an already-aborted signal never sends
 *  (sent:false); an abort during fetch or while reading the body is sent:true. Any other network failure
 *  becomes 'unknown' with only the error's own text — no guessed cause. */
export async function sendOnce(
  fetchImpl: typeof fetch, url: string, init: RequestInit, key: string,
): Promise<{ status: number; text: string }> {
  if (init.signal?.aborted) throw new MediaAbortError(false);
  const t = withTimeout(init.signal);
  try {
    let res: Response;
    try {
      // WHY redirect:'error': a 307/308 would make fetch re-send the paid POST (and its key) to another URL.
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

/** A 2xx reply that carries an `error` object and no picture is a failure (OpenRouter and others can
 *  answer 200 with the real status inside the body). Returns the status to classify by, else null. */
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

// ---- shared by the sound and video clients (card 267 task 4) ----
const OPENROUTER_BILLING_URL = 'https://openrouter.ai/settings/credits';

/** A 2xx reply to a paid call that we could not make sense of. The money may be spent, so it stays 'unknown'. */
export function unreadableReply(what: string, why: string, text: string, key: string): MediaProviderError {
  return new MediaProviderError('unknown', `The service replied, but the ${what} could not be read.`, redact(`${why}. Reply began: ${text.slice(0, 400)}`, key));
}

/** Same OpenRouter failure mapping as the picture client: only what OpenRouter itself states. */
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

/** Google: a 429 counts as busy only when its own message says rate limit (RESOURCE_EXHAUSTED also means quota/billing). */
export function mapGoogleFailure(failed: number, text: string, parsed: any, key: string): MediaProviderError {
  const detail = describeFailure(failed, text, parsed, key);
  const msg = String(parsed?.error?.message ?? '');
  if (failed === 429 && /rate.?limit|too many requests|requests per minute/i.test(msg)) return new MediaProviderError('busy', 'Google is busy right now.', detail);
  return unknownError(failed, text, parsed, key);
}

/** Is this poll failure one a later poll could get past? Network trouble, timeouts, rate limits, 5xx. */
export const isTransientStatus = (s: number): boolean => s === 408 || s === 429 || s >= 500;

/** Like sendOnce, but keeps the body as BYTES. WHY: audio is binary; reading it with res.text() would corrupt it. */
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
    // The text view is only for error replies; a success body is never decoded.
    return { status: res.status, bytes, text: res.status >= 200 && res.status < 300 ? '' : bytes.toString('utf8') };
  } finally { t.done(); }
}

/** Reads a WAV's real layout by walking its chunks (a header is not always 44 bytes: LIST etc. may precede
 *  `data`). Returns null when it is not a PCM-style RIFF/WAVE. A data size of 0 or 0xFFFFFFFF (streamed
 *  files) or one that overruns the buffer means "to the end". */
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
