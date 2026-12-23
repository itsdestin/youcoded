// Shared download mechanics (models, engine, voice): Range resume, restart, stream to disk.
// Callers own verification and publishing. Pure Node: no `electron` import, fetch is injected.
import * as fs from 'fs';
import * as path from 'path';
import type { Writable } from 'stream';

const PROGRESS_INTERVAL_MS = 250;

/** Default `fs.createWriteStream`. A seam so a test can emit a stream 'error' outside a write. */
export type OpenWrite = (file: string, opts: { flags: string }) => Writable;

/** The slice of fetch this needs. `typeof fetch` and voice's net.fetch wrapper both fit. */
export type DownloadFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

export interface FetchToFileOptions {
  fetchImpl: DownloadFetch;
  url: string;
  /** The in-flight file; its size is the resume offset. Deleted here only to restart. */
  dest: string;
  /** Omitted from the init when absent (net.fetch never gets `signal: undefined`). */
  signal?: AbortSignal;
  /** Throttled to PROGRESS_INTERVAL_MS, plus one final call at the end.
   *  `received` is the total file size so far INCLUDING any resumed part;
   *  `total` is Content-Length + the resumed part, or null when the server gave no length. */
  onProgress?: (received: number, total: number | null) => void;
  errors: {
    http(status: number): string;
    empty(): string;
    /** ONLY when the fetch call rejects; read errors and aborts stay raw. */
    network?(e: unknown): string;
  };
  openWrite?: OpenWrite;
  /** Give up when nothing at all arrives for this long (a connection that died without saying so), with this sentence. The part-file stays, so a retry resumes. */
  stall?: { ms: number; message: string };
  /** Ride out a bad connection: try again (resuming by Range) after a rejected fetch, a dropped or
   *  silent stream, HTTP 408/429 or 5xx. One try per delay, counted since the last NEW byte. Never
   *  after an abort, another status or a write failure. */
  retry?: {
    delaysMs: readonly number[];
    /** The sentence once the tries run out. `why` is the HTTP status, or 'connection'. */
    gaveUp(why: 'connection' | number): string;
  };
  /** On a 416 whose total (Content-Range `*\/<total>`, else `expectedBytes`) equals the size on
   *  disk, keep the file; the caller's checksum decides. */
  keepCompleteOn416?: { expectedBytes?: number };
}

/** The model and engine downloads' limits: about a minute of tries, and a minute of silence. */
export const DOWNLOAD_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000];
export const DOWNLOAD_STALL_MS = 60_000;

/** Download `url` into `dest`, resuming a partial file. Resolves with the final file
 *  size on disk (including the resumed part). Rejects with the caller's sentences. */
export async function fetchToFile(o: FetchToFileOptions): Promise<{ bytes: number }> {
  // The furthest the file has got: a server that restarts from zero each time must still run out of tries.
  let best = o.retry ? await sizeOf(o.dest) : 0;
  for (let failures = 0; ; ) {
    const attempt: Attempt = {};
    try {
      return await fetchOnce(o, attempt);
    } catch (e) {
      // The one system code a person can act on gets words; the part-file is still there.
      if (isDiskFull(e)) throw new Error('Not enough free space to finish the download. The part already downloaded is kept.', { cause: e });
      if (attempt.writeFailed && WRITE_CODES.has((e as NodeJS.ErrnoException).code ?? '')) throw new Error(await cannotWrite(path.dirname(o.dest)), { cause: e });
      if (!o.retry || attempt.transient === undefined || o.signal?.aborted) throw e;
      const size = await sizeOf(o.dest);
      if (size > best) { best = size; failures = 0; }
      if (failures >= o.retry.delaysMs.length) throw new Error(o.retry.gaveUp(attempt.transient), { cause: e });
      await pause(o.retry.delaysMs[failures++], o.signal);
    }
  }
}

/** What writing to a pulled, read-only or locked drive answers. */
const WRITE_CODES = new Set(['EIO', 'ENOENT', 'ENODEV', 'ENXIO', 'EACCES', 'EPERM', 'EROFS', 'UNKNOWN']);

/** Claims the folder is gone only after looking. */
async function cannotWrite(folder: string): Promise<string> {
  const there = await fs.promises.stat(folder).then(() => true, () => false);
  return there ? `Couldn't write to ${folder}. The part already downloaded is kept.`
    : `${folder} isn't there any more, so the download stopped. If it is on a removable drive, plug it back in and try again.`;
}

/** Node's code, or what `tar` says when it runs out. Follows `cause`: a full disk may arrive wrapped. */
export function isDiskFull(e: unknown): boolean {
  const err = e as { code?: string; stderr?: unknown; message?: string; cause?: unknown } | null;
  return err?.code === 'ENOSPC' || /ENOSPC|No space left on device|not enough space/i.test(`${err?.stderr ?? ''} ${err?.message ?? ''}`)
    || (err?.cause !== undefined && isDiskFull(err.cause));
}

/** Set by an attempt that failed in a way worth trying again. */
interface Attempt { transient?: 'connection' | number; writeFailed?: boolean }

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    // An abort that came while the part-file was being measured fires no event any more.
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const abort = () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

async function fetchOnce(o: FetchToFileOptions, attempt: Attempt): Promise<{ bytes: number }> {
  const { fetchImpl, url, dest, signal, errors } = o;
  const openWrite = o.openWrite ?? fs.createWriteStream;

  let start = await sizeOf(dest);
  const request = async (from: number): Promise<Response> => {
    // headers undefined (not {}) at offset 0, no `signal` key without one: tests read the init.
    const init: { headers?: Record<string, string>; signal?: AbortSignal } = {
      headers: from > 0 ? { Range: `bytes=${from}-` } : undefined,
    };
    if (signal) init.signal = signal;
    try {
      if (!o.stall) return await fetchImpl(url, init);
      const answer = fetchImpl(url, init);
      // A request we stop waiting for must not keep its connection if it answers later.
      return await withStall(answer, o.stall).catch((e) => {
        void answer.then((late) => late.body?.cancel()).catch(() => {}); // benign: an abandoned request has nothing left to report
        throw e;
      });
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') throw e;
      attempt.transient = 'connection';
      if (!errors.network) throw e;
      throw new Error(errors.network(e));
    }
  };

  let res = await request(start);
  if (res.status === 416 && o.keepCompleteOn416 && start > 0) {
    // A .partial already whole (quit during the checksum) gets 416: do not re-download it.
    const total = Number(/\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? o.keepCompleteOn416.expectedBytes);
    if (total === start) { await res.body?.cancel().catch(() => {}); return { bytes: start }; } // benign: releasing an empty 416 body; nothing to report if it is already closed
  }
  if (res.status === 416) {
    // Partial is whole or longer: start clean ONCE, so a server that always says 416 cannot loop.
    await fs.promises.rm(dest, { force: true });
    start = 0;
    res = await request(0);
  }
  if (!res.ok && res.status !== 206) {
    if (res.status === 408 || res.status === 429 || res.status >= 500) attempt.transient = res.status;
    await res.body?.cancel().catch(() => {}); // benign: releasing an error page nobody reads
    throw new Error(errors.http(res.status));
  }
  if (start > 0 && res.status !== 206) {
    // The server ignored Range and is sending the whole file again.
    await fs.promises.rm(dest, { force: true });
    start = 0;
  }
  if (!res.body) throw new Error(errors.empty());

  const lenHeader = res.headers.get('content-length');
  const total = lenHeader ? Number(lenHeader) + start : null;
  const ws = openWrite(dest, { flags: start > 0 ? 'a' : 'w' });
  // A stream 'error' outside a write callback (disk full) crashes the main process if unhandled.
  let streamError: Error | null = null;
  ws.on('error', (e: Error) => { streamError = e; });
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  let received = start;
  let lastEmit = 0;
  try {
    for (;;) {
      if (streamError) { attempt.writeFailed = true; throw streamError; }
      // A cancel must break the loop even if fetch ignores the signal.
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const { done, value } = await (o.stall ? withStall(reader.read(), o.stall) : reader.read()).catch((e: unknown) => {
        if (!streamError) attempt.transient = 'connection'; // the line dropped; a failed write is not this
        throw e;
      });
      if (done) break;
      received += value.byteLength;
      await new Promise<void>((resolve, reject) => ws.write(value, (err) => (err ? reject(err) : resolve())))
        .catch((e: unknown) => { attempt.writeFailed = true; throw e; });
      const now = Date.now();
      if (now - lastEmit >= PROGRESS_INTERVAL_MS) { lastEmit = now; o.onProgress?.(received, total); }
    }
    o.onProgress?.(received, total);
  } finally {
    const released = reader.cancel().catch(() => {}); // benign: releasing the body on every exit path; the download's own error is already on its way
    if (!o.stall) await released; // WHY not awaited with a stall limit: a dead connection may never answer the cancel either
    await new Promise<void>((resolve) => ws.end(() => resolve()));
  }
  // A flush error surfacing only at end() must fail the download, not pass silently.
  if (streamError) { attempt.writeFailed = true; throw streamError; }
  return { bytes: received };
}

async function withStall<T>(p: Promise<T>, stall: { ms: number; message: string }): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([p, new Promise<never>((_r, reject) => { t = setTimeout(() => reject(new Error(stall.message)), stall.ms); })]); }
  finally { clearTimeout(t); }
}

async function sizeOf(file: string): Promise<number> {
  try { return (await fs.promises.stat(file)).size; } catch { return 0; } // benign: no file yet means a fresh download from byte zero
}
