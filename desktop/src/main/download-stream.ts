// Shared download mechanics for the three big-file downloaders (models, engine, voice):
// resume with Range, restart when the server ignores it, stream to disk, survive a
// disk-full stream error. Each caller keeps what is genuinely its own: its progress
// shape, its error sentences, what "already complete" means, verify-and-delete, and the
// rename that publishes the file.
//
// Pure Node: NO `electron` import, and fetch is injected. The phone runs this same
// backend through headless boot (voice's default fetch is Electron's net.fetch, shimmed
// there), and tests/create-runtime.test.ts walks the import graph for `electron`.
import * as fs from 'fs';
import type { Writable } from 'stream';

/** The progress throttle all three downloaders used. */
const PROGRESS_INTERVAL_MS = 250;

/** Opens the file a download is written to. The default is `fs.createWriteStream`;
 *  it is a seam so a test can hand back a stream that fails on its own (disk
 *  full) after a successful write, which a real file cannot do on demand.
 *  WHY: the crash guard on stream 'error' only matters for an error raised
 *  OUTSIDE a pending write callback, and no ordinary fake reaches that path. */
export type OpenWrite = (file: string, opts: { flags: string }) => Writable;

/** The slice of fetch this needs. `typeof fetch` and voice's net.fetch wrapper both fit. */
export type DownloadFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

export interface FetchToFileOptions {
  fetchImpl: DownloadFetch;
  url: string;
  /** The in-flight file (`.partial` / `.download`). Its size is the resume offset.
   *  The caller owns verification and publishing; nothing here renames or deletes it
   *  except to restart from zero. */
  dest: string;
  /** Models pass one. Omitted from the fetch init when absent (net.fetch is never
   *  handed `signal: undefined`), and checked every read turn so a cancel always
   *  breaks the loop even if the fetch ignores it. */
  signal?: AbortSignal;
  /** Throttled to PROGRESS_INTERVAL_MS, plus one final call at the end.
   *  `received` is the total file size so far INCLUDING any resumed part;
   *  `total` is Content-Length + the resumed part, or null when the server gave no length. */
  onProgress?: (received: number, total: number | null) => void;
  errors: {
    http(status: number): string;
    empty(): string;
    /** Applied ONLY when the fetch call itself rejects (matches voice: a read error
     *  mid-stream stays raw, and so does an abort). Absent = the raw error. */
    network?(e: unknown): string;
  };
  openWrite?: OpenWrite;
  /** Give up when nothing at all arrives for this long (a connection that died without saying so), with this sentence. The part-file stays, so a retry resumes. */
  stall?: { ms: number; message: string };
  /** Models only (overnight fix, merged onto the shared helper 2026-12-11). When the
   *  server answers 416 to a resume and says the file is exactly the size already on
   *  disk (Content-Range `*\/<total>`, else `expectedBytes`), keep the file and return
   *  its size instead of starting over; the caller's checksum then decides. */
  keepCompleteOn416?: { expectedBytes?: number };
}

/** Download `url` into `dest`, resuming a partial file. Resolves with the final file
 *  size on disk (including the resumed part). Rejects with the caller's sentences. */
export async function fetchToFile(o: FetchToFileOptions): Promise<{ bytes: number }> {
  const { fetchImpl, url, dest, signal, errors } = o;
  const openWrite = o.openWrite ?? fs.createWriteStream;

  let start = await sizeOf(dest);
  const request = async (from: number): Promise<Response> => {
    // headers undefined (not {}) at offset 0 and no `signal` key without one: the
    // callers' tests and net.fetch both read the init exactly as it used to be built.
    const init: { headers?: Record<string, string>; signal?: AbortSignal } = {
      headers: from > 0 ? { Range: `bytes=${from}-` } : undefined,
    };
    if (signal) init.signal = signal;
    try {
      return await fetchImpl(url, init);
    } catch (e) {
      if (!errors.network || (e instanceof Error && e.name === 'AbortError')) throw e;
      throw new Error(errors.network(e));
    }
  };

  let res = await request(start);
  if (res.status === 416 && o.keepCompleteOn416 && start > 0) {
    // WHY: a model .partial that is already the whole file (the app quit during the final
    // checksum pass) makes the server answer 416. Throwing it away would re-download tens
    // of GB; keep it and let the checksum decide instead.
    const total = Number(/\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? o.keepCompleteOn416.expectedBytes);
    if (total === start) { await res.body?.cancel().catch(() => {}); return { bytes: start }; } // benign: releasing an empty 416 body; nothing to report if it is already closed
  }
  if (res.status === 416) {
    // The partial file is already the whole file (or longer). Start clean — ONCE: a
    // server that answers 416 even with no Range header falls through to the HTTP
    // error below instead of looping forever (all three copies used to recurse).
    await fs.promises.rm(dest, { force: true });
    start = 0;
    res = await request(0);
  }
  if (!res.ok && res.status !== 206) throw new Error(errors.http(res.status));
  if (start > 0 && res.status !== 206) {
    // The server ignored Range and is sending the whole file again.
    await fs.promises.rm(dest, { force: true });
    start = 0;
  }
  if (!res.body) throw new Error(errors.empty());

  const lenHeader = res.headers.get('content-length');
  const total = lenHeader ? Number(lenHeader) + start : null;
  const ws = openWrite(dest, { flags: start > 0 ? 'a' : 'w' });
  // A write-stream 'error' emitted OUTSIDE a pending write callback (disk full, EACCES,
  // an async flush during end()) is otherwise unhandled — and an unhandled stream
  // 'error' crashes the Electron main process. Capture it and surface it as a normal
  // failed download instead. (Audit B2; pinned by the disk-full tests of all three callers.)
  let streamError: Error | null = null;
  ws.on('error', (e: Error) => { streamError = e; });
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  let received = start;
  let lastEmit = 0;
  try {
    for (;;) {
      if (streamError) throw streamError;
      // K3: don't rely SOLELY on fetch honoring the signal — check each turn so a
      // cancel always breaks the loop.
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const { done, value } = await (o.stall ? withStall(reader.read(), o.stall) : reader.read());
      if (done) break;
      received += value.byteLength;
      await new Promise<void>((resolve, reject) => ws.write(value, (err) => (err ? reject(err) : resolve())));
      const now = Date.now();
      if (now - lastEmit >= PROGRESS_INTERVAL_MS) { lastEmit = now; o.onProgress?.(received, total); }
    }
    o.onProgress?.(received, total);
  } finally {
    const released = reader.cancel().catch(() => {}); // release the body on every exit path
    if (!o.stall) await released; // WHY not awaited with a stall limit: a dead connection may never answer the cancel either
    await new Promise<void>((resolve) => ws.end(() => resolve()));
  }
  // A flush error surfacing only at end() must fail the download, not pass silently.
  if (streamError) throw streamError;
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
