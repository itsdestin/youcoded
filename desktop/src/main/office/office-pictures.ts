// Insert → Picture. bridge.js asks office://<token>/asc/copy-to-media/<handle> or .../download-to-media/<url> and
// expects the bare name in <temp>/media. The frame never learns a path: main reads only files its own dialog returned,
// via a per-document handle.
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { log } from '../logger';
import type { OfficeSession } from './office-sessions';
import { nonPublicReason } from './public-address';

export const PICTURE_MAX_BYTES = 25 * 1024 * 1024;
/** The editor waits synchronously (frozen), so cap it. */
const PICTURE_DOWNLOAD_TIMEOUT_MS = 20_000;

// Only what Chromium can draw (the dialog also offers tif).
const EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'ico']);
const TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};

const HANDLE = /^yc-picked\/([0-9a-f]{32})\/[^/\\]+$/;
const grants = new WeakMap<OfficeSession, Map<string, string>>();

/** Returns handles in the same order. */
export function grantPicked(s: OfficeSession, paths: string[]): string[] {
  let mine = grants.get(s);
  if (!mine) grants.set(s, (mine = new Map()));
  return paths.map((p) => {
    const handle = `yc-picked/${randomBytes(16).toString('hex')}/${path.basename(p)}`;
    mine.set(handle, p);
    return handle;
  });
}

const mediaDir = (s: OfficeSession) => path.join(s.temp, 'media');

// Random name: reusing the source's could overwrite a picture already in the document.
async function store(s: OfficeSession, ext: string, data: Buffer): Promise<string> {
  await fsp.mkdir(mediaDir(s), { recursive: true });
  const name = `picture-${randomBytes(8).toString('hex')}.${ext}`;
  // 'wx' never replaces.
  await fsp.writeFile(path.join(mediaDir(s), name), data, { flag: 'wx' });
  return name;
}

const extOf = (name: string) => path.extname(name).slice(1).toLowerCase();

/** null = refused (404). */
export async function copyToMedia(s: OfficeSession, requested: string): Promise<string | null> {
  const granted = HANDLE.test(requested) ? grants.get(s)?.get(requested) : undefined;
  if (granted) {
    const ext = extOf(granted);
    if (!EXTS.has(ext)) return refuse('copy-to-media', 'not a picture');
    const info = await fsp.stat(granted).catch(() => null);
    if (!info?.isFile()) return refuse('copy-to-media', 'chosen file is gone');
    if (info.size > PICTURE_MAX_BYTES) return refuse('copy-to-media', 'over the size cap');
    const data = await fsp.readFile(granted);
    // The file can grow after the stat.
    if (data.length > PICTURE_MAX_BYTES) return refuse('copy-to-media', 'over the size cap');
    return store(s, ext, data);
  }
  // A media/ name already in the document is its own answer; one plain name only.
  const own = requested.replace(/^media\//, '');
  if (own && !/[/\\]/.test(own) && own !== '.' && own !== '..') {
    const info = await fsp.stat(path.join(mediaDir(s), own)).catch(() => null);
    if (info?.isFile()) return own;
  }
  return refuse('copy-to-media', 'not a chosen file nor this document\'s picture');
}

/** Never follows a redirect unasked. */
export type PictureRequest = (url: string, opts: { signal: AbortSignal; allowRedirect(to: string): Promise<boolean> }) => Promise<Response>;
export type ResolveHost = (host: string) => Promise<string[]>;

const MAX_REDIRECTS = 5;

const isWeb = (u: string) => {
  try {
    const p = new URL(u).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
};

/** null when allowed: http(s) and EVERY resolved address public. */
async function refusalFor(url: string, resolve: ResolveHost, signal: AbortSignal): Promise<string | null> {
  if (!isWeb(url)) return 'not an http(s) address';
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  // A lookup can hang past the cap.
  const addrs = isIP(host) ? [host] : await untilAborted(resolve(host), signal).catch((e: unknown) => {
    if (signal.aborted) throw e;
    return [] as string[];
  });
  if (!addrs.length) return 'host did not resolve';
  for (const a of addrs) {
    const why = nonPublicReason(a);
    if (why) return `not a public address (${why})`;
  }
  return null;
}

function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(new Error('aborted')); return; }
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/** Not fully proof against DNS rebinding: Electron resolves again to connect. */
export async function downloadToMedia(
  s: OfficeSession,
  url: string,
  deps: { request: PictureRequest; resolve: ResolveHost; timeoutMs?: number },
): Promise<string | null> {
  const ctl = new AbortController();
  // One timer over the whole download, so a trickling server cannot freeze the editor.
  const timer = setTimeout(() => ctl.abort(), deps.timeoutMs ?? PICTURE_DOWNLOAD_TIMEOUT_MS);
  try {
    const first = await refusalFor(url, deps.resolve, ctl.signal);
    if (first) return refuse('download-to-media', first);
    let hops = 0;
    let refusedHop: string | null = null;
    const res = await deps.request(url, {
      signal: ctl.signal,
      // A public page may redirect into the local network.
      allowRedirect: async (to) => {
        if (++hops > MAX_REDIRECTS) refusedHop = 'too many redirects';
        else refusedHop = await refusalFor(to, deps.resolve, ctl.signal).then((why) => (why ? `redirect: ${why}` : null));
        return refusedHop === null;
      },
    }).catch((e: unknown) => {
      if (refusedHop) return refusedHop;
      throw e;
    });
    if (typeof res === 'string') return refuse('download-to-media', res);
    if (!res.ok) return refuse('download-to-media', `status ${res.status}`);
    const ext = TYPES[(res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()];
    if (!ext) return refuse('download-to-media', 'not a picture');
    if (Number(res.headers.get('content-length') ?? 0) > PICTURE_MAX_BYTES) return refuse('download-to-media', 'over the size cap');
    const data = await readCapped(res, ctl);
    if (!data) return refuse('download-to-media', 'over the size cap');
    return await store(s, ext, data);
  } catch {
    // A network error message can carry the address.
    return refuse('download-to-media', ctl.signal.aborted ? 'timed out' : 'request failed');
  } finally {
    clearTimeout(timer);
    // Abort, or a refused answer's unread body keeps piling up in memory.
    ctl.abort();
  }
}

interface NetRequest {
  on(event: 'redirect', cb: (status: number, method: string, to: string) => void): unknown;
  on(event: 'response', cb: (res: { statusCode: number; headers: Record<string, string | string[]>; on(e: string, cb: (x?: unknown) => void): unknown }) => void): unknown;
  on(event: 'error', cb: (e: Error) => void): unknown;
  abort(): void;
  end(): void;
}

/**
 * Over net.request, not net.fetch (which cannot report a redirect target). followRedirect() is only synchronous and
 * the check needs DNS, so each hop is a new request. No cookies.
 */
export function pictureRequestVia(request: (opts: Record<string, unknown>) => NetRequest): PictureRequest {
  const hop = (url: string, signal: AbortSignal) => new Promise<{ redirect: string } | { response: Response }>((resolve, reject) => {
    // An already-aborted signal never fires again.
    if (signal.aborted) { reject(new Error('aborted')); return; }
    const req = request({ url, method: 'GET', redirect: 'manual', useSessionCookies: false, credentials: 'omit' });
    const abort = () => { try { req.abort(); } catch { /* already done */ } };
    let bodyCtl: ReadableStreamDefaultController<Uint8Array> | null = null;
    // The signal is shared by every hop.
    const onAbort = () => { abort(); failBody(); reject(new Error('aborted')); };
    const detach = () => signal.removeEventListener('abort', onAbort);
    const failBody = () => { try { bodyCtl?.error(new Error('aborted')); } catch { /* already closed */ } bodyCtl = null; detach(); };
    req.on('redirect', (_status, _method, to) => { abort(); detach(); resolve({ redirect: to }); });
    req.on('response', (res) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          bodyCtl = c;
          res.on('data', (d) => bodyCtl?.enqueue(new Uint8Array(d as Buffer)));
          res.on('end', () => { bodyCtl?.close(); bodyCtl = null; detach(); });
          res.on('error', () => failBody());
          // After abort() Electron emits 'aborted', never 'end' or 'error'.
          res.on('aborted', () => failBody());
        },
        cancel: () => { abort(); detach(); },
      });
      resolve({ response: new Response(body, { status: res.statusCode, headers }) });
    });
    req.on('error', (e) => { detach(); reject(e); });
    signal.addEventListener('abort', onAbort, { once: true });
    req.end();
  });
  return async (url, { signal, allowRedirect }) => {
    for (let cur = url; ;) {
      const r = await hop(cur, signal);
      if ('response' in r) return r.response;
      if (!(await allowRedirect(r.redirect))) throw new Error('redirect refused');
      if (signal.aborted) throw new Error('aborted'); // the cap fired during that check
      cur = r.redirect;
    }
  };
}

/** Drag-and-drop: the add-on POSTs the file's bytes (never a path). null = refused. */
export async function uploadToMedia(s: OfficeSession, req: Request): Promise<string | null> {
  if (req.method !== 'POST') return refuse('upload', 'not a POST');
  const ext = TYPES[(req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()];
  if (!ext) return refuse('upload', 'not a picture');
  const data = await readCapped(req, new AbortController());
  if (!data) return refuse('upload', 'over the size cap');
  return store(s, ext, data);
}

// A declared size can be absent or false.
async function readCapped(res: Response | Request, ctl: AbortController): Promise<Buffer | null> {
  if (!res.body) {
    const all = Buffer.from(await res.arrayBuffer());
    return all.length > PICTURE_MAX_BYTES ? null : all;
  }
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > PICTURE_MAX_BYTES) {
      ctl.abort();
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  return Buffer.concat(parts);
}

// No address or path in the log: it can be private.
function refuse(route: string, why: string): null {
  log('WARN', 'Office', `${route} refused: ${why}`);
  return null;
}
