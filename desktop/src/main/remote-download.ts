// Remote-access download: an HTTP GET so the browser's download manager does the work (saved, resumable). It sends
// no credential, so the link's random token authorizes; it expires and dies with an unpair.
import fs from 'fs';
import http from 'http';
import path from 'path';
import { randomBytes } from 'crypto';
import { canonicalize } from '../shared/artifacts/canonicalize';
import { isSensitivePath } from './artifacts/read-binary-access';
import { authorizeBytesRead, judgeRecordLocation } from './artifacts/read-service';
import { readSidecarShared } from './artifacts/artifact-store';
import { authorizeArtifactRead } from './artifacts/write-authorization';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from './phone-read-deny';

type FileHandle = fs.promises.FileHandle;

/** Sliding: renewed by every GET and again when a transfer ends. */
export const DOWNLOAD_TOKEN_TTL_MS = 5 * 60_000;
/** Per socket: two tabs are two budgets. */
export const MAX_LIVE_STREAMS_PER_SOCKET = 2;
/** Links per device, so a loop of mints cannot grow the map without bound; the oldest goes first. */
export const MAX_TOKENS_PER_DEVICE = 16;
/** A phone that switches networks mid-download would otherwise hold a slot until TCP gives up (~15 min). */
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

const TOKEN_BYTES = 32;
const ROUTE_PREFIX = '/download/';
// base64url of 32 bytes is 43 characters, no padding; an optional file name after it.
const ROUTE = /^\/download\/([A-Za-z0-9_-]{43})(?:\/[^/]*)?$/;

interface DownloadToken {
  /** Minted for the Android app's own page, so the phone deny list does not apply. */
  owner: boolean;
  token: string;
  deviceId: string;
  socketId: string;
  realPath: string;
  name: string;
  dev: bigint;
  ino: bigint;
  expiresAt: number;
}

export interface MintRequest {
  absolutePath?: unknown;
  projectRoot?: unknown;
  artifactId?: unknown;
  /** Folders of open chats, set by the host; never taken from the phone. */
  chatRoots?: readonly string[];
  /** The Android app's own page, set by the host: the files are its own. */
  owner?: boolean;
}

/**
 * Refusal codes, worded by the phone (download-file.ts), which must not guess: sensitive, kept-on-computer
 * (phone-read-deny.ts), outside-roots, not-a-file, not-allowed, busy, orphan, no path; else an I/O error's text.
 */
export type MintResult =
  | { ok: true; url: string; name: string; sizeBytes: number }
  | { ok: false; error: string };

export interface RemoteDownloadsOptions {
  /** A device the computer removed keeps nothing: the GET checks the record, not only the mint. */
  isDeviceRevoked: (deviceId: string) => boolean;
  /** Injectable clock, for the expiry tests. */
  now?: () => number;
  /** Open with O_NOFOLLOW where it exists (default). Tests force it off to prove the identity compare alone. */
  noFollow?: boolean;
  idleTimeoutMs?: number;
  /** The mint-time stat of the OPENED handle, injectable so a test can present an inode of 0. */
  statForMint?: (fh: FileHandle) => Promise<fs.BigIntStats>;
  /** The GET-time open, injectable so a test can hold it open while the phone hangs up. */
  openForServe?: (realPath: string, flags: number) => Promise<FileHandle>;
  /** Test seam between authorization and the identity pin, where a folder swap would land. */
  beforePinForTest?: (realPath: string) => Promise<void>;
  /** Test seam right after the mint-time open, where a swap BACK would land. */
  afterOpenForTest?: (realPath: string) => Promise<void>;
}

/** The path an open handle really refers to (Linux only, else null). */
async function openedPathOf(fh: FileHandle): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  return fs.promises.readlink(`/proc/self/fd/${fh.fd}`).catch(() => null);
}

/** Lone UTF-16 surrogates (possible in a Windows file name) make encodeURIComponent throw. */
function wellFormed(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

/** RFC 5987 value: encodeURIComponent leaves ' ( ) * alone, which that syntax does not allow. */
function rfc5987(name: string): string {
  return encodeURIComponent(wellFormed(name)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** ASCII-only, quote-safe, control-free: what fits inside `filename="…"`. */
function asciiFallback(name: string): string {
  const cleaned = name.replace(/["\\\u0000-\u001f\u007f-\uffff]/g, '_');
  return cleaned || 'download';
}

function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  // Multiple ranges, or anything malformed: serve the whole file (RFC 9110 lets
  // a server ignore Range), never a wrong slice.
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  let start: number;
  let end: number;
  if (a === '') {
    // Suffix: the last N bytes.
    const n = Number(b);
    if (n === 0) return 'unsatisfiable';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    // An invalid Range is ignored, not refused (RFC 9110 §14.2).
    if (b !== '' && Number(b) < start) return null;
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

export class RemoteDownloads {
  private readonly tokens = new Map<string, DownloadToken>();
  private readonly live = new Map<string, number>();
  private readonly now: () => number;
  private readonly noFollow: boolean;
  private readonly idleTimeoutMs: number;
  private readonly statForMint: (fh: FileHandle) => Promise<fs.BigIntStats>;
  private readonly openForServe: (realPath: string, flags: number) => Promise<FileHandle>;
  private readonly beforePinForTest?: (realPath: string) => Promise<void>;
  private readonly afterOpenForTest?: (realPath: string) => Promise<void>;
  private readonly isDeviceRevoked: (deviceId: string) => boolean;
  /** Streams open right now, per token — the link cap never drops one of these. */
  private readonly liveByToken = new Map<string, number>();
  /** Responses streaming right now, per device — removing a device ends them. */
  private readonly liveResponses = new Map<string, Set<http.ServerResponse>>();

  constructor(opts: RemoteDownloadsOptions) {
    this.isDeviceRevoked = opts.isDeviceRevoked;
    this.now = opts.now ?? Date.now;
    this.noFollow = opts.noFollow ?? true;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.statForMint = opts.statForMint ?? ((fh) => fh.stat({ bigint: true }));
    this.openForServe = opts.openForServe ?? ((p, flags) => fs.promises.open(p, flags));
    this.beforePinForTest = opts.beforePinForTest;
    this.afterOpenForTest = opts.afterOpenForTest;
  }

  /** O_NONBLOCK: a pipe opened without it waits on a shared libuv thread. Both optional flags are undefined
   *  on Windows. */
  private openFlags(): number {
    return fs.constants.O_RDONLY
      | (fs.constants.O_NONBLOCK ?? 0)
      | (this.noFollow ? (fs.constants.O_NOFOLLOW ?? 0) : 0);
  }

  /** Order: real path; sensitive refused; then bytes-read authorization, or a sidecar record's artifact-read
   *  authorization. No size gate: Download is for what the phone will not preview. */
  async mint(req: MintRequest, who: { deviceId: string; socketId: string }): Promise<MintResult> {
    this.sweepExpired();
    const { absolutePath } = req;
    if (typeof absolutePath !== 'string' || absolutePath.length === 0) return { ok: false, error: 'no path' };
    if (this.liveStreams(who.socketId) >= MAX_LIVE_STREAMS_PER_SOCKET) return { ok: false, error: 'busy' };
    let realPath: string;
    try {
      realPath = await fs.promises.realpath(absolutePath);
    } catch (e: any) {
      return { ok: false, error: e?.code === 'ENOENT' ? 'orphan' : String(e?.message ?? e) };
    }
    if (isSensitivePath(canonicalize(realPath, null))) return { ok: false, error: 'sensitive' };
    if (!req.owner && await isPhoneDeniedFile(absolutePath, realPath)) return { ok: false, error: KEPT_ON_COMPUTER };

    const bytes = await authorizeBytesRead(realPath, req.chatRoots);
    let allowed = bytes.ok;
    if (!allowed && typeof req.projectRoot === 'string' && typeof req.artifactId === 'string') {
      allowed = await this.authorizedAsArtifact(req.projectRoot, req.artifactId, realPath);
    }
    if (!allowed) {
      // Only the roots verdict is "outside"; a vanished file or an I/O error keeps its own cause.
      if (!bytes.ok && bytes.error !== 'not-allowed') return { ok: false, error: bytes.error };
      return { ok: false, error: 'outside-roots' };
    }

    // Pin the identity through an OPEN handle, not stat(), then confirm the path still leads there.
    await this.beforePinForTest?.(realPath);
    let fh: FileHandle;
    try {
      fh = await fs.promises.open(realPath, this.openFlags());
    } catch (e: any) {
      if (e?.code === 'ENOENT') return { ok: false, error: 'orphan' };
      if (e?.code === 'ELOOP') return { ok: false, error: 'not-allowed' };
      return { ok: false, error: String(e?.message ?? e) };
    }
    let st: fs.BigIntStats;
    try {
      await this.afterOpenForTest?.(realPath);
      st = await this.statForMint(fh);
      if (!st.isFile()) return { ok: false, error: 'not-a-file' };
      // Only a file with a real identity can be pinned to its inode.
      if (st.ino === 0n) return { ok: false, error: 'not-allowed' };
      const opened = await openedPathOf(fh);
      if (opened !== null && opened !== realPath) return { ok: false, error: 'not-allowed' };
      const again = await fs.promises.realpath(realPath).catch(() => null);
      if (again !== realPath) return { ok: false, error: 'not-allowed' };
    } finally {
      await fh.close().catch(() => { /* already closed */ });
    }

    // Drop this device's oldest links (Map order), never a streaming one: its resume would 404 for good.
    const mine = [...this.tokens.values()].filter((t) => t.deviceId === who.deviceId);
    const excess = mine.length - (MAX_TOKENS_PER_DEVICE - 1);
    if (excess > 0) {
      const idleLinks = mine.filter((t) => !this.liveByToken.has(t.token));
      if (idleLinks.length < excess) return { ok: false, error: 'busy' };
      for (const old of idleLinks.slice(0, excess)) this.tokens.delete(old.token);
    }

    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    const name = path.basename(realPath);
    this.tokens.set(token, {
      owner: req.owner === true, token, deviceId: who.deviceId, socketId: who.socketId, realPath, name,
      dev: st.dev, ino: st.ino, expiresAt: this.now() + DOWNLOAD_TOKEN_TTL_MS,
    });
    // The name is in the URL for Android's download manager, which names the file before seeing headers.
    return { ok: true, url: `${ROUTE_PREFIX}${token}/${encodeURIComponent(wellFormed(name))}`, name, sizeBytes: Number(st.size) };
  }

  /** A sidecar record, authorized as artifacts:get does; it must resolve to the same real file. */
  private async authorizedAsArtifact(projectRoot: string, artifactId: string, realPath: string): Promise<boolean> {
    const sidecar = await readSidecarShared(projectRoot).catch(() => null);
    if (!sidecar || 'corrupted' in sidecar) return false;
    const artifact = sidecar.artifacts.find((a) => a.id === artifactId);
    if (!artifact) return false;
    // A `../` record's relative location would otherwise resolve against the app's own folder.
    const judged = await judgeRecordLocation(projectRoot, artifact).catch(() => null);
    if (judged && !judged.ok) return false;
    const fullPath = judged?.ok ? judged.realPath
      : artifact.kind === 'internal' ? path.join(projectRoot, artifact.path) : artifact.absolutePath;
    if (!fullPath) return false;
    const auth = await authorizeArtifactRead(projectRoot, fullPath, artifact.kind === 'internal').catch(() => null);
    return !!auth && auth.ok && auth.realPath === realPath;
  }

  /** On unpair: drops its links AND ends its streaming downloads at once. */
  revokeDevice(deviceId: string): void {
    for (const [token, entry] of this.tokens) if (entry.deviceId === deviceId) this.tokens.delete(token);
    for (const res of [...(this.liveResponses.get(deviceId) ?? [])]) res.destroy();
  }

  /** Every device at once — what a password change means. */
  revokeAll(): void {
    this.tokens.clear();
    for (const set of [...this.liveResponses.values()]) for (const res of [...set]) res.destroy();
  }

  /** Streams open right now for one socket — the budget MAX_LIVE_STREAMS_PER_SOCKET counts. */
  liveStreams(socketId: string): number {
    return this.live.get(socketId) ?? 0;
  }

  /** True = owned here, malformed paths included (404). Must run BEFORE the static handler and Vite proxy, or a
   *  dead link gets index.html with a 200. */
  handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname !== '/download' && !pathname.startsWith(ROUTE_PREFIX)) return false;
    const m = ROUTE.exec(pathname);
    if (!m) { this.notFound(res); return true; }
    void this.serve(m[1], req, res).catch(() => {
      // The download manager retries the same URL.
      if (!res.headersSent) res.writeHead(500, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
      res.end();
    });
    return true;
  }

  private notFound(res: http.ServerResponse): void {
    // Empty on purpose: unknown, expired and revoked look the same.
    res.writeHead(404, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
    res.end();
  }

  private async serve(token: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') { this.notFound(res); return; }
    const entry = this.tokens.get(token);
    if (!entry || entry.expiresAt <= this.now() || this.isDeviceRevoked(entry.deviceId)) {
      if (entry) this.tokens.delete(token);
      this.notFound(res);
      return;
    }
    // Streams are capped per minting socket. 503, not 429: Android's download manager treats 429 as permanent.
    const socketId = entry.socketId;
    const inUse = this.live.get(socketId) ?? 0;
    if (inUse >= MAX_LIVE_STREAMS_PER_SOCKET) {
      res.writeHead(503, { 'Content-Length': '0', 'Cache-Control': 'no-store', 'Retry-After': '5' });
      res.end();
      return;
    }

    // Reserve the slot and attach the close listener BEFORE the first await: else a burst beats the cap and a
    // hang-up leaks the slot and handle.
    this.live.set(socketId, inUse + 1);
    this.liveByToken.set(token, (this.liveByToken.get(token) ?? 0) + 1);
    const deviceId = entry.deviceId;
    const deviceResponses = this.liveResponses.get(deviceId) ?? new Set<http.ServerResponse>();
    deviceResponses.add(res);
    this.liveResponses.set(deviceId, deviceResponses);
    let fh: FileHandle | null = null;
    let stream: fs.ReadStream | null = null;
    let closed = false;
    const dropHandle = () => {
      const h = fh;
      fh = null;
      if (h) void h.close().catch(() => { /* already closed */ });
    };
    // Own idle timer: the socket timeout is shared with keep-alive and pipelined requests.
    const idle = setTimeout(() => res.destroy(), this.idleTimeoutMs);
    idle.unref?.();
    const progressed = () => { idle.refresh(); };
    res.on('drain', progressed);
    // Only a request that served the file renews its link.
    let served = false;
    res.on('close', () => {
      closed = true;
      clearTimeout(idle);
      const n = (this.live.get(socketId) ?? 1) - 1;
      if (n <= 0) this.live.delete(socketId); else this.live.set(socketId, n);
      const t = (this.liveByToken.get(token) ?? 1) - 1;
      if (t <= 0) this.liveByToken.delete(token); else this.liveByToken.set(token, t);
      deviceResponses.delete(res);
      if (deviceResponses.size === 0 && this.liveResponses.get(deviceId) === deviceResponses) this.liveResponses.delete(deviceId);
      // Renewed at the end too, so a long download that drops can resume.
      const current = this.tokens.get(token);
      if (served && current) current.expiresAt = this.now() + DOWNLOAD_TOKEN_TTL_MS;
      if (stream) stream.destroy(); else dropHandle();
    });

    try {
      fh = await this.openForServe(entry.realPath, this.openFlags());
    } catch {
      // Every open failure gets the same answer.
      if (!closed) this.notFound(res);
      return;
    }
    if (closed) { dropHandle(); return; }
    let st: fs.BigIntStats;
    let realNow: string | null;
    let opened: string | null;
    try {
      st = await fh.stat({ bigint: true });
      realNow = await fs.promises.realpath(entry.realPath).catch(() => null);
      opened = await openedPathOf(fh);
    } catch {
      dropHandle();
      if (!closed) this.notFound(res);
      return;
    }
    if (closed) { dropHandle(); return; }
    // Same identity, same resolved path, still not denied. The dev/ino compare is the guard against a swapped
    // file or folder; O_NOFOLLOW covers only the last path component and does not exist on Windows.
    if (st.dev !== entry.dev || st.ino !== entry.ino || !st.isFile()
        || realNow !== entry.realPath || (opened !== null && opened !== entry.realPath)
        || isSensitivePath(canonicalize(realNow, null))
        || (!entry.owner && await isPhoneDeniedFile(realNow))) {
      this.tokens.delete(token);     // a link that can never succeed again
      dropHandle();
      this.notFound(res);
      return;
    }

    const size = Number(st.size);
    const mtimeMs = Number(st.mtimeMs);
    const etag = `"${st.dev}-${st.ino}-${size}-${Math.floor(mtimeMs)}"`;
    const lastModified = new Date(mtimeMs).toUTCString();

    // Android resumes with If-Match; a file edited in place would otherwise be stitched onto the old half.
    const ifMatch = typeof req.headers['if-match'] === 'string' ? req.headers['if-match'].trim() : undefined;
    if (ifMatch !== undefined && ifMatch !== '*' && !ifMatch.split(',').map((t) => t.trim()).includes(etag)) {
      dropHandle();
      res.writeHead(412, { 'Content-Length': '0', 'Cache-Control': 'no-store', 'ETag': etag });
      res.end();
      return;
    }
    // If-Range: only the ETag counts (dates have one-second resolution); a mismatch sends from byte 0.
    const ifRange = typeof req.headers['if-range'] === 'string' ? req.headers['if-range'].trim() : undefined;
    const rangeAllowed = !ifRange || ifRange === etag;
    const range = rangeAllowed ? parseRange(typeof req.headers.range === 'string' ? req.headers.range : undefined, size) : null;
    if (range === 'unsatisfiable') {
      dropHandle();
      res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Content-Length': '0', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' });
      res.end();
      return;
    }

    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const expected = size === 0 ? 0 : end - start + 1;
    const headers: http.OutgoingHttpHeaders = {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${asciiFallback(entry.name)}"; filename*=UTF-8''${rfc5987(entry.name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'bytes',
      'ETag': etag,
      'Last-Modified': lastModified,
      'Content-Length': String(expected),
    };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(range ? 206 : 200, headers);
    // Sliding expiry: GET only.
    if (req.method === 'GET') {
      served = true;
      entry.expiresAt = this.now() + DOWNLOAD_TOKEN_TTL_MS;
    }

    if (req.method === 'HEAD' || expected === 0) {
      dropHandle();
      res.end();
      return;
    }

    // The stream owns the handle now. A file cut short ends the CONNECTION, or the client would wait on it.
    const s = fh.createReadStream({ start, end, autoClose: true });
    stream = s;
    fh = null;
    let sent = 0;
    s.on('data', (chunk: string | Buffer) => { sent += chunk.length; progressed(); });
    s.on('error', () => { res.destroy(); });
    s.on('end', () => { if (sent === expected) res.end(); else res.destroy(); });
    s.pipe(res, { end: false });
  }

  private sweepExpired(): void {
    const now = this.now();
    for (const [token, entry] of this.tokens) if (entry.expiresAt <= now) this.tokens.delete(token);
  }
}
