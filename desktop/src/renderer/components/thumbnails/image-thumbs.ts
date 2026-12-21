// Small picture previews for file cards: one shared queue, one shared cache, one background worker.
//
// WHY (2026-12-21, owner report: the session files pane freezes when it holds many pictures): each card used to read the
// whole picture as base64 (encoded on the app's engine thread), decode it with a character loop on the page's thread, and
// let the browser draw a full-size screenshot into a tiny card, every visible card at the same moment, again on every
// reopen. Now:
//   - the computer's windows get the raw bytes (no base64 on either side); a phone still gets base64 (JSON bridge) and the
//     worker decodes it;
//   - a worker shrinks the picture to a small WebP (image-thumb.worker.ts), so the page draws ~50 KB, not megabytes;
//   - at most MAX_CONCURRENT pictures are read and shrunk at once, the rest wait their turn;
//   - finished previews are kept (keyed by path + last-modified), so reopening the pane or another card of the same file
//     shows them at once. A changed file gets a new key and a fresh preview.
// The cards look the same: the preview is made at PREVIEW_MAX_EDGE (about twice the largest card), so it stays sharp.
import ThumbWorker from './image-thumb.worker?worker';
import type { ThumbReply, ThumbRequest } from './image-thumb.worker';

/** Longest edge of a preview, px: the largest card (Files grid) is ~220 px wide, x2 for high-density screens. */
const PREVIEW_MAX_EDGE = 480;
/** Pictures read and shrunk at the same time. */
export const MAX_CONCURRENT = 3;
/** Previews kept; the oldest is let go (and its blob URL revoked) past this. ~50 KB each. */
export const CACHE_LIMIT = 300;
/** A worker with nothing to do for this long is stopped (memory back); the next preview starts a new one. */
const WORKER_IDLE_MS = 60_000;

type Port = Pick<Worker, 'onmessage' | 'onerror' | 'postMessage' | 'terminate'>;
type ReadBinary = (path: string, opts?: { raw?: boolean }) => Promise<{ ok?: boolean; bytes?: Uint8Array; base64?: string } | null | undefined>;

export interface ThumbDeps {
  readBinary: ReadBinary | null;
  spawn: (() => Port) | null;
}

/** svg cannot be decoded in a worker; gif would lose its motion. Both are built as they are (still off the page's thread). */
const PASSTHROUGH = new Set(['svg', 'gif']);

export function createThumbLoader(deps: ThumbDeps) {
  const cache = new Map<string, Promise<string | null>>();
  const urls = new Map<string, string>();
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

  /** The old in-page build, kept only for when no worker can start (very old WebView, tests): no shrinking. */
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
    return new Promise<Blob>((resolve, reject) => {
      pending.set(id, (r) => { armIdle(); if (r.ok) resolve(r.blob); else reject(new Error(r.error)); });
      const req: ThumbRequest = { id, mime, max: PREVIEW_MAX_EDGE, passthrough };
      if (res.bytes) {
        // Copy, then transfer the copy: the bridge's buffer may be shared, and a transfer would detach it.
        const copy = res.bytes.slice().buffer;
        req.bytes = copy;
        w.postMessage(req, [copy]);
      } else {
        req.base64 = res.base64 ?? '';
        w.postMessage(req);
      }
    });
  };

  const turn = async <T,>(job: () => Promise<T>): Promise<T> => {
    if (active >= MAX_CONCURRENT) await new Promise<void>((go) => waiting.push(go));
    active++;
    try { return await job(); } finally { active--; waiting.shift()?.(); }
  };

  const remember = (key: string, url: string) => {
    urls.set(key, url);
    while (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value as string;
      cache.delete(oldest);
      const u = urls.get(oldest);
      if (u) { URL.revokeObjectURL(u); urls.delete(oldest); }
    }
  };

  /** A blob: URL for the preview of this picture, or null when it cannot be shown (refused, too large, missing, broken). */
  function load(path: string, ext: string, mime: string, version: string | number = ''): Promise<string | null> {
    const key = `${path}\u0000${version}`;
    const hit = cache.get(key);
    if (hit) { cache.delete(key); cache.set(key, hit); return hit; } // most recently used goes last
    const read = deps.readBinary;
    const p = !read ? Promise.resolve(null) : turn(async () => {
      try {
        const res = await read(path, { raw: true });
        if (!res?.ok || (!res.bytes && typeof res.base64 !== 'string')) return null;
        const blob = await inWorker(res, mime, PASSTHROUGH.has(ext));
        const url = URL.createObjectURL(blob);
        remember(key, url);
        return url;
      } catch { return null; }
    });
    cache.set(key, p);
    // A failure is not kept: the next look tries again (the file may have appeared, or a phone reconnected).
    p.then((u) => { if (u === null && cache.get(key) === p) cache.delete(key); });
    return p;
  }

  return { load, stats: () => ({ cached: cache.size, active, waiting: waiting.length, worker: !!worker }) };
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
