// Small picture previews for file cards: one shared queue, one shared cache, one background worker.
//
// WHY (2026-12-21, owner report: the session files pane freezes when it holds many pictures): each card used to read the
// whole picture as base64 (encoded on the app's engine thread), decode it with a character loop on the page's thread, and
// let the browser draw a full-size screenshot into a tiny card, every visible card at the same moment, again on every
// reopen. Now:
//   - the computer's windows get the raw bytes (no base64 on either side); a phone still gets base64 (JSON bridge) and the
//     worker decodes it;
//   - a worker shrinks the picture to a small WebP (image-thumb.worker.ts), so the page draws tens of KB, not megabytes;
//   - at most MAX_CONCURRENT pictures are read and shrunk at once, the rest wait their turn; a card that goes away before
//     its turn (the pane was closed) is skipped, not read;
//   - finished previews are kept. A card that knows the file's last-modified time is answered from the cache without
//     reading; a card that does not (chat tool cards, sent files) reads the bytes and reuses the preview only when the
//     file's own modified time and size still match, so a file overwritten at the same name always shows its new picture.
// The cards look the same: see the worker for the preview's size, orientation, transparency and animation rules.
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
      // A worker that fails (blocked script, crash) answers every waiting request as failed; the next request may start a new one.
      w.onerror = (e) => { (e as Event).preventDefault?.(); stopWorker(); };
      worker = w;
      return w;
    } catch { return null; }
  };
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (!pending.size) stopWorker(); }, WORKER_IDLE_MS);
  };

  /** The in-page build: no shrinking. Used when no worker can start (very old WebView, tests) or the worker could not
   *  decode this picture (a format or API it lacks), so the card still shows the picture as it did before. */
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
        // Copy, then transfer the copy: the bridge's buffer may be shared, and a transfer would detach it. (Kept: `res`
        // still holds the original for the in-page fallback.)
        const copy = res.bytes.slice().buffer;
        req.bytes = copy;
        w.postMessage(req, [copy]);
      } else {
        req.base64 = res.base64 ?? '';
        w.postMessage(req);
      }
    });
  };

  /** Wait for a free slot. The slot is handed straight to the next waiter on release, so never more than MAX_CONCURRENT run. */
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

  /** A blob: URL for the preview of this picture, or null when it cannot be shown (refused, too large, missing, broken).
   *  `version` (the file's last-modified time, when the caller knows it) lets a repeat answer without reading. `signal`:
   *  the card went away; if every card waiting for this picture has, it is not read. */
  function load(path: string, ext: string, mime: string, version: string | number = '', signal?: AbortSignal): Promise<string | null> {
    const known = version !== '' && version != null;
    const key = known ? `${path}\u0000v${version}` : `${path}\u0000?`;
    if (known) { const hit = touch(key); if (hit) return Promise.resolve(hit); }
    let e = inflight.get(key);
    const fresh = !e;
    if (!e) { e = { wanted: 0, promise: Promise.resolve<string | null>(null) }; inflight.set(key, e); }
    // Count this card BEFORE the job can start: a free slot runs the job synchronously, and it skips when nobody is waiting.
    const entry = e;
    entry.wanted++;
    if (signal) {
      if (signal.aborted) entry.wanted--;
      else signal.addEventListener('abort', () => { entry.wanted--; }, { once: true });
    }
    if (fresh) {
      const read = deps.readBinary;
      entry.promise = !read ? Promise.resolve(null) : turn(async () => {
        if (entry.wanted <= 0) return null; // every card that asked has gone (pane closed): skip the read
        try {
          const res = await read(path, { raw: true });
          if (!res?.ok || (!res.bytes && typeof res.base64 !== 'string')) return null;
          // Without a caller version, the file's own stamp says whether the preview already made is still this file.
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
/** The window's one loader: every card (Files grid, chat tool cards, sent files, session drawer) shares queue and cache. */
export function thumbLoader(): ReturnType<typeof createThumbLoader> {
  if (!shared) {
    const art = (window as any).claude?.artifacts;
    shared = createThumbLoader({
      readBinary: typeof art?.readBinary === 'function' ? (p, o) => art.readBinary(p, o) : null,
      spawn: typeof Worker === 'undefined' ? null : () => new ThumbWorker(),
    });
  }
  return shared;
}
