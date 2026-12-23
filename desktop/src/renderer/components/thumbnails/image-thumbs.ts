// Small picture previews for file cards: one queue, one cache, one background worker, because
// decoding full pictures per card freezes the files pane.
//  - A computer gets raw bytes; a phone gets base64 and the worker decodes it.
//  - At most MAX_CONCURRENT run; a card gone before its turn is not read.
//  - With the file's mtime a repeat is answered from cache; without it the bytes are read and
//    the preview reused only if the file's own mtime and size match.
import ThumbWorker from './image-thumb.worker?worker';
import type { ThumbReply, ThumbRequest } from './image-thumb.worker';

/** Pictures read and shrunk at the same time. */
export const MAX_CONCURRENT = 3;
/** Finished previews kept; the least recently used is let go (its blob URL revoked) past this. */
export const CACHE_LIMIT = 300;
/** A worker with nothing to do for this long is stopped (memory back); the next preview starts a new one. */
const WORKER_IDLE_MS = 60_000;

type Port = Pick<Worker, 'onmessage' | 'onerror' | 'postMessage' | 'terminate'>;
type ReadReply = { ok?: boolean; bytes?: Uint8Array; base64?: string; mtimeMs?: number; size?: number } | null | undefined;
type ReadBinary = (path: string, opts?: { raw?: boolean }) => Promise<ReadReply>;

export interface ThumbDeps {
  readBinary: ReadBinary | null;
  spawn: (() => Port) | null;
}

/** svg cannot be decoded in a worker; gif keeps its motion. Both are built as they are (still off the page's thread). */
const PASSTHROUGH = new Set(['svg', 'gif']);

export function createThumbLoader(deps: ThumbDeps) {
  /** Finished previews, least recently used first. Key: path + version (caller's) or path + file stamp (from the read). */
  const urls = new Map<string, string>();
  /** Loads in flight, shared by every card asking for the same key; `wanted` counts cards still waiting. */
  const inflight = new Map<string, { promise: Promise<string | null>; wanted: number }>();
  const waiting: Array<() => void> = [];
  let active = 0;
  let worker: Port | null = null;
  let nextId = 1;
  const pending = new Map<number, (r: ThumbReply) => void>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const stopWorker = () => { worker?.terminate(); worker = null; for (const [id, done] of pending) done({ id, ok: false, error: 'worker stopped' }); pending.clear(); };
  const getWorker = (): Port | null => {
    if (worker) return worker;
    if (!deps.spawn) return null;
    try {
      const w = deps.spawn();
      w.onmessage = (e: MessageEvent<ThumbReply>) => { const done = pending.get(e.data?.id); if (done) { pending.delete(e.data.id); done(e.data); } };
      // A failed worker answers every waiting request; the next request may start a new one.
      w.onerror = (e) => { (e as Event).preventDefault?.(); stopWorker(); };
      worker = w;
      return w;
    } catch { return null; }
  };
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (!pending.size) stopWorker(); }, WORKER_IDLE_MS);
  };

  /** In-page build, no shrinking: when no worker starts or it cannot decode this picture. */
  const onPage = (res: { bytes?: Uint8Array; base64?: string }, mime: string): Blob => {
    if (res.bytes) return new Blob([res.bytes as Uint8Array<ArrayBuffer>], { type: mime });
    const bin = atob(res.base64 ?? '');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return new Blob([out], { type: mime });
  };

  const inWorker = (res: { bytes?: Uint8Array; base64?: string }, mime: string, passthrough: boolean): Promise<Blob> => {
    const w = getWorker();
    if (!w) return Promise.resolve(onPage(res, mime));
    const id = nextId++;
    return new Promise<Blob>((resolve) => {
      pending.set(id, (r) => { armIdle(); resolve(r.ok ? r.blob : onPage(res, mime)); });
      const req: ThumbRequest = { id, mime, passthrough };
      if (res.bytes) {
        // Transfer a copy: the bridge's buffer may be shared, and `res` is still needed for
        // the fallback.
        const copy = res.bytes.slice().buffer;
        req.bytes = copy;
        w.postMessage(req, [copy]);
      } else {
        req.base64 = res.base64 ?? '';
        w.postMessage(req);
      }
    });
  };

  /** The slot is handed straight to the next waiter, so never more than MAX_CONCURRENT run. */
  const turn = async <T,>(job: () => Promise<T>): Promise<T> => {
    if (active >= MAX_CONCURRENT) await new Promise<void>((go) => waiting.push(go));
    else active++;
    try { return await job(); } finally { const next = waiting.shift(); if (next) next(); else active--; }
  };

  const touch = (key: string): string | undefined => {
    const u = urls.get(key);
    if (u) { urls.delete(key); urls.set(key, u); } // most recently used goes last
    return u;
  };
  const remember = (key: string, url: string) => {
    urls.set(key, url);
    while (urls.size > CACHE_LIMIT) {
      const [oldest, u] = urls.entries().next().value as [string, string];
      urls.delete(oldest);
      URL.revokeObjectURL(u);
    }
  };

  /** A blob: URL for the preview, or null when it cannot be shown. `version` (mtime) lets a
   *  repeat skip the read; `signal` says the card went away. */
  function load(path: string, ext: string, mime: string, version: string | number = '', signal?: AbortSignal): Promise<string | null> {
    const known = version !== '' && version != null;
    const key = known ? `${path}\u0000v${version}` : `${path}\u0000?`;
    if (known) { const hit = touch(key); if (hit) return Promise.resolve(hit); }
    let e = inflight.get(key);
    const fresh = !e;
    if (!e) { e = { wanted: 0, promise: Promise.resolve<string | null>(null) }; inflight.set(key, e); }
    // Count this card BEFORE the job can start: a free slot runs it synchronously, and it
    // skips when nobody is waiting.
    const entry = e;
    entry.wanted++;
    if (signal) {
      if (signal.aborted) entry.wanted--;
      else signal.addEventListener('abort', () => { entry.wanted--; }, { once: true });
    }
    if (fresh) {
      const read = deps.readBinary;
      entry.promise = !read ? Promise.resolve(null) : turn(async () => {
        if (entry.wanted <= 0) return null; // every asking card is gone: skip the read
        try {
          const res = await read(path, { raw: true });
          if (!res?.ok || (!res.bytes && typeof res.base64 !== 'string')) return null;
          // Without a caller version, the file's own stamp says whether a preview is current.
          const stampKey = typeof res.mtimeMs === 'number' ? `${path}\u0000s${res.mtimeMs}:${res.size ?? ''}` : null;
          const reuse = stampKey ? touch(stampKey) : undefined;
          if (reuse) return reuse;
          const url = URL.createObjectURL(await inWorker(res, mime, PASSTHROUGH.has(ext)));
          remember(known ? key : (stampKey ?? key), url);
          return url;
        } catch { return null; }
      }).finally(() => { if (inflight.get(key) === entry) inflight.delete(key); });
    }
    return entry.promise;
  }

  return { load, stats: () => ({ cached: urls.size, inflight: inflight.size, active, waiting: waiting.length, worker: !!worker }) };
}

let shared: ReturnType<typeof createThumbLoader> | null = null;
/** The window's one loader, so every card shares the queue and cache. */
export function thumbLoader(): ReturnType<typeof createThumbLoader> {
  if (!shared) {
    const art = window.claude?.artifacts;
    shared = createThumbLoader({
      readBinary: typeof art?.readBinary === 'function' ? (p, o) => art.readBinary(p, o) : null,
      spawn: typeof Worker === 'undefined' ? null : () => new ThumbWorker(),
    });
  }
  return shared;
}
