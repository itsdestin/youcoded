// update-installer.ts — In-app download-and-launch lifecycle for YouCoded updates.
// Spec: docs/archive/specs/2026-04-22-in-app-update-installer-design.md
// Shared types: desktop/src/shared/update-install-types.ts
//
// Responsibilities (added incrementally across tasks):
//   Task 2: URL validation + filename derivation (this file currently)
//   Task 3: startDownload / cancelDownload / progress throttling
//   Task 4: cleanupStaleDownloads
//   Task 5: launchInstaller (platform branches)
//   Task 6: getCachedDownload

import fs from 'fs';
import path from 'path';
import https from 'https';
import { randomUUID } from 'crypto';
import { spawn as nodeSpawn, type SpawnOptions } from 'child_process';
import { StringDecoder } from 'string_decoder';
import type { UpdateInstallProgressEvent, UpdateInstallErrorCode, UpdateDownloadResult, UpdateProgressEvent, UpdateLaunchResult, UpdateCachedDownload } from '../shared/update-install-types';

// Domains we'll accept release-asset downloads from. GitHub Releases redirects
// the download URL from github.com to a CDN host; both need to be allowed. A
// malicious metadata response that tried to point us elsewhere (an
// attacker-controlled CDN) would be rejected here.
// 2026-09-10: GitHub moved release-asset downloads to
// release-assets.githubusercontent.com, which was NOT on this list — so the
// in-app Update button had been failing 'url-rejected' for everyone. Added
// alongside the older objects.githubusercontent.com (still used for some assets).
const ALLOWED_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

/** Whether a URL is HTTPS and on the GitHub release-download allowlist. Used by
 *  the manifest/signature fetch too, which shares the same trust boundary but
 *  not the installer-extension check. */
export function isAllowedUpdateHost(urlString: string): boolean {
  try {
    const u = new URL(urlString);
    return u.protocol === 'https:' && ALLOWED_HOSTS.has(u.host);
  } catch {
    return false;
  }
}

// Whitelist of extensions we know how to launch. Prevents path-traversal payloads
// that smuggle arbitrary file types into userData/update-cache/.
const ALLOWED_EXTENSIONS_BY_PLATFORM: Record<string, readonly string[]> = {
  win32:  ['.exe'],
  darwin: ['.dmg'],
  // Every format electron-builder cuts for Linux — the picker hands over the one
  // that matches how this copy was installed (linux-install-kind.ts).
  linux:  ['.AppImage', '.deb', '.rpm', '.pacman'],
};

export class UpdateInstallError extends Error {
  // WHY httpStatus (#183 T2): the install-time brake must tell "the signed file is gone" (404 on the
  // final hop) from a rate limit or an outage; the message text alone is not something to parse.
  constructor(public readonly code: UpdateInstallErrorCode, detail?: string, public readonly httpStatus?: number) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'UpdateInstallError';
  }
}

/**
 * Throws UpdateInstallError('url-rejected') if `url` is not HTTPS or its host
 * is outside the GitHub allowlist. Returns the parsed URL on success.
 */
export function validateDownloadUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UpdateInstallError('url-rejected', `malformed url: ${url}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new UpdateInstallError('url-rejected', `non-https: ${parsed.protocol}`);
  }
  if (!ALLOWED_HOSTS.has(parsed.host)) {
    throw new UpdateInstallError('url-rejected', `host not allowed: ${parsed.host}`);
  }
  return parsed;
}

/**
 * Extracts a safe basename from the URL path (strips query/hash), rejects any
 * path-traversal payload, and enforces a per-platform extension whitelist.
 */
export function deriveDownloadFilename(url: string, platform: NodeJS.Platform): string {
  const parsed = validateDownloadUrl(url);
  // URL pathname is always absolute (leading '/'); last segment after '/' is the filename.
  const rawName = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
  if (!rawName || rawName.includes('..') || rawName.includes('\\')) {
    throw new UpdateInstallError('url-rejected', `unsafe filename: ${rawName}`);
  }
  const allowed = ALLOWED_EXTENSIONS_BY_PLATFORM[platform] ?? [];
  const match = allowed.find(ext => rawName.endsWith(ext));
  if (!match) {
    throw new UpdateInstallError('url-rejected', `extension not allowed for ${platform}: ${rawName}`);
  }
  return rawName;
}

// ─── Task 3: Download engine ─────────────────────────────────────────────────

// Throttle limits: emit a progress event only when at least one of these
// boundaries is crossed. Keeps IPC traffic reasonable for a ~150 MB download
// (roughly 20 events) without losing the final 100% tick.
const PROGRESS_THROTTLE_MS = 250;
const PROGRESS_PERCENT_STEP = 5;
const MAX_REDIRECTS = 5;

// WHY: a connection that goes silent (wifi drop, VPN switch, sleep/resume) never fires 'end' or
// 'error', so without a deadline the download would hang forever and block all later updates.
const DEFAULT_STALL_TIMEOUT_MS = 60_000;

type HttpsGet = (url: string, cb: (res: any) => void) => any;

export interface UpdateInstallerOptions {
  cacheDir: string;
  // Indirection so tests can inject a scripted response without a real HTTPS server.
  httpsGet?: HttpsGet;
  platform?: NodeJS.Platform;
  // Fired as bytes arrive; already throttled — consumers do not need to debounce.
  onProgress: (ev: UpdateProgressEvent) => void;
  /** Fail the download if no data arrives for this long. Tests shorten it. */
  stallTimeoutMs?: number;
}

interface ActiveJob {
  jobId: string;
  url: string;
  filePath: string;
  partialPath: string;
  bytesReceived: number;
  bytesTotal: number;
  lastEmitTime: number;
  lastEmitPercent: number;
  stallTimer?: ReturnType<typeof setTimeout>; // fires when no bytes arrive for too long
  req: any; // the underlying request handle (destroyed on cancel)
  writeStream: fs.WriteStream;
  deferred: { resolve: (r: UpdateDownloadResult) => void; reject: (e: Error) => void };
}

/**
 * Factory that creates an isolated download engine instance.
 * Enforces a single-job invariant: a second startDownload with the same URL
 * while one is in flight returns a promise that resolves/rejects together
 * with the original (same jobId, same filePath).
 */
export function createUpdateInstaller(options: UpdateInstallerOptions) {
  const { cacheDir, platform = process.platform, onProgress } = options;
  // Allow injecting a fake httpsGet for tests; production uses the real one.
  const httpsGet: HttpsGet = options.httpsGet ?? (https.get.bind(https) as HttpsGet);
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  let active: ActiveJob | null = null;

  // Emit a progress event only when a time or percent threshold has been crossed.
  // Pass force=true for the final 100% tick so it always fires.
  function emitProgress(job: ActiveJob, force = false) {
    const now = Date.now();
    const percent = job.bytesTotal > 0
      ? Math.floor((job.bytesReceived / job.bytesTotal) * 100)
      : -1;
    const timeOk = now - job.lastEmitTime >= PROGRESS_THROTTLE_MS;
    const percentOk = percent !== -1 && percent - job.lastEmitPercent >= PROGRESS_PERCENT_STEP;
    if (!force && !timeOk && !percentOk) return;
    job.lastEmitTime = now;
    if (percent !== -1) job.lastEmitPercent = percent;
    onProgress({
      jobId: job.jobId,
      bytesReceived: job.bytesReceived,
      bytesTotal: job.bytesTotal,
      percent,
    });
  }

  // Tear down a job: close the write stream, optionally delete the .partial,
  // and clear the active slot.
  function cleanupActive(job: ActiveJob, unlinkPartial: boolean) {
    if (job.stallTimer) { clearTimeout(job.stallTimer); job.stallTimer = undefined; }
    try { job.writeStream.destroy(); } catch { /* ignore */ }
    if (unlinkPartial) {
      try { fs.unlinkSync(job.partialPath); } catch { /* ignore */ }
      // WHY a second delete on 'close': the write stream opens its file in the
      // background. A download that fails straight away gets here BEFORE that
      // open has happened, so the delete above finds nothing and the open then
      // creates an empty .partial that nobody removes until the next sweep.
      // Skipped when a newer download already owns the same path.
      job.writeStream.once('close', () => {
        if (active?.partialPath === job.partialPath) return;
        // Non-blocking, and an error here only means the file is already gone.
        fs.unlink(job.partialPath, () => {});
      });
    }
    if (active?.jobId === job.jobId) active = null;
  }

  // WHY: (re)start the silence countdown; any progress resets it. If it ever runs out, give up
  // with the normal network-failed error so the existing "Try again" flow takes over.
  function armStallTimer(job: ActiveJob) {
    if (job.stallTimer) clearTimeout(job.stallTimer);
    job.stallTimer = setTimeout(() => {
      if (active?.jobId !== job.jobId) return;
      try { job.req?.destroy(); } catch { /* benign: a request that cannot be torn down is already dead; the job is rejected below */ }
      cleanupActive(job, true);
      job.deferred.reject(new UpdateInstallError('network-failed', 'download stalled: no data received'));
    }, stallTimeoutMs);
  }

  // Follows up to MAX_REDIRECTS hops, re-validating each URL.
  // captureReq is called synchronously with each new request so the active job
  // always holds the current req handle for cancellation.
  function followRequest(
    url: string,
    redirectCount: number,
    onResponse: (err: Error | null, res: any) => void,
    captureReq: (req: any) => void,
  ) {
    if (redirectCount > MAX_REDIRECTS) {
      onResponse(new Error('too many redirects'), null);
      return;
    }
    let parsed: URL;
    try {
      parsed = validateDownloadUrl(url); // each hop is independently re-validated
    } catch (e) {
      onResponse(e as Error, null);
      return;
    }
    const req = httpsGet(parsed.toString(), (res: any) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers?.location) {
        res.resume?.(); // drain the redirect body so the socket can be reused
        followRequest(new URL(res.headers.location, parsed).toString(), redirectCount + 1, onResponse, captureReq);
        return;
      }
      if (res.statusCode && res.statusCode >= 400) {
        onResponse(new Error(`http ${res.statusCode}`), null);
        return;
      }
      onResponse(null, res);
    });
    req.on?.('error', (err: Error) => onResponse(err, null));
    captureReq(req);
  }

  function startDownload(rawUrl: string): Promise<UpdateDownloadResult> {
    // Single-job invariant: coalesce to the existing promise if the URL matches.
    if (active && active.url === rawUrl) {
      return new Promise<UpdateDownloadResult>((resolve, reject) => {
        const prior = active!.deferred;
        // Chain both callers onto the same outcome without losing either.
        active!.deferred = {
          resolve: (r) => { prior.resolve(r); resolve(r); },
          reject: (e) => { prior.reject(e); reject(e); },
        };
      });
    }
    if (active) {
      // Different URL while another download is running — reject fast with 'busy'.
      // (Not 'url-rejected': this is an internal concurrency issue, not a URL-validation
      // failure. The IPC layer should cancel before issuing a new startDownload.)
      return Promise.reject(new UpdateInstallError('busy', 'another download is already active'));
    }

    // Validate URL and derive filename BEFORE opening any file or socket.
    // This keeps the tmp directory clean on rejection.
    let filename: string;
    try {
      validateDownloadUrl(rawUrl);
      filename = deriveDownloadFilename(rawUrl, platform);
    } catch (e) {
      return Promise.reject(e);
    }

    if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
    const filePath = path.join(cacheDir, filename);
    const partialPath = filePath + '.partial';
    // Remove any .partial left from a previous crashed attempt so we start fresh.
    try { fs.unlinkSync(partialPath); } catch { /* ignore */ }

    return new Promise<UpdateDownloadResult>((resolve, reject) => {
      const writeStream = fs.createWriteStream(partialPath);
      const job: ActiveJob = {
        jobId: randomUUID(),
        url: rawUrl,
        filePath,
        partialPath,
        bytesReceived: 0,
        bytesTotal: 0,
        lastEmitTime: 0,
        // Start lastEmitPercent below zero so the very first tick qualifies.
        lastEmitPercent: -PROGRESS_PERCENT_STEP,
        req: null,
        writeStream,
        deferred: { resolve, reject },
      };
      active = job;
      armStallTimer(job);

      writeStream.on('error', (err) => {
        // ENOSPC → disk-full; anything else → network-failed (conservative).
        const code = (err as NodeJS.ErrnoException).code === 'ENOSPC' ? 'disk-full' : 'network-failed';
        cleanupActive(job, true);
        job.deferred.reject(new UpdateInstallError(code, err.message));
      });

      followRequest(rawUrl, 0, (err, res) => {
        if (active?.jobId !== job.jobId) return; // already stalled/cancelled
        if (res) armStallTimer(job); // got headers (or a redirect target answered): restart the clock
        if (err || !res) {
          cleanupActive(job, true);
          // Preserve UpdateInstallError codes (e.g. url-rejected from a redirect
          // hop) rather than flattening everything to network-failed.
          const wrapped = err instanceof UpdateInstallError
            ? err
            : new UpdateInstallError('network-failed', err?.message ?? 'no response');
          job.deferred.reject(wrapped);
          return;
        }
        const contentLength = Number(res.headers?.['content-length'] ?? 0);
        job.bytesTotal = Number.isFinite(contentLength) ? contentLength : 0;

        res.on('data', (chunk: Buffer) => {
          job.bytesReceived += chunk.length;
          armStallTimer(job);
          writeStream.write(chunk);
          emitProgress(job);
        });

        res.on('end', () => {
          if (job.stallTimer) { clearTimeout(job.stallTimer); job.stallTimer = undefined; }
          writeStream.end(() => {
            // Guard: if cancelDownload fired while we were flushing, the .partial
            // has already been deleted and the deferred already rejected.
            // Don't double-reject or attempt rename of a missing file.
            if (active?.jobId !== job.jobId) return;
            try {
              fs.renameSync(partialPath, filePath);
            } catch (renameErr) {
              cleanupActive(job, true);
              job.deferred.reject(new UpdateInstallError('network-failed', `rename failed: ${(renameErr as Error).message}`));
              return;
            }
            // Always fire a final 100% progress tick regardless of throttle state.
            emitProgress(job, true);
            const result: UpdateDownloadResult = {
              jobId: job.jobId,
              filePath,
              bytesTotal: job.bytesTotal || job.bytesReceived,
            };
            if (active?.jobId === job.jobId) active = null;
            job.deferred.resolve(result);
          });
        });

        res.on('error', (streamErr: Error) => {
          cleanupActive(job, true);
          job.deferred.reject(new UpdateInstallError('network-failed', streamErr.message));
        });
      }, (req) => { job.req = req; });
    });
  }

  function cancelDownload(jobId: string): void {
    if (!active || active.jobId !== jobId) return;
    const job = active;
    try { job.req?.destroy(); } catch { /* ignore */ }
    cleanupActive(job, true);
    job.deferred.reject(new UpdateInstallError('network-failed', 'cancelled'));
  }

  function getActiveJobId(): string | null {
    return active?.jobId ?? null;
  }

  /** WHY (#183 T2): closing the popup no longer cancels, so a reopened popup asks what the running job
   *  has reached. -1 = size unknown, the same sentinel the progress events use. */
  function getActiveProgress(): { jobId: string; percent: number } | null {
    if (!active) return null;
    const percent = active.bytesTotal > 0 ? Math.floor((active.bytesReceived / active.bytesTotal) * 100) : -1;
    return { jobId: active.jobId, percent };
  }

  return { startDownload, cancelDownload, getActiveJobId, getActiveProgress };
}

// ─── Task 4: Stale-download cleanup + cache lookup ──────────────────────────

const STALE_DOWNLOAD_AGE_MS = 24 * 3600 * 1000;

/** Files in the cache that are not installers: the auto-update bookkeeping. WHY never swept by age:
 *  `pending.json` can be days old while its download is still the one waiting for a restart. */
export const RESERVED_CACHE_FILES: ReadonlySet<string> = new Set(['pending.json', 'attempt.json']);

/**
 * Swept after the first successful release check (moved off startup, #183 T2). Removes abandoned
 * .partial files unconditionally and any non-partial download older than 24h (likely already
 * installed) — EXCEPT names in `keep` (the pending download and the current latest's file) and the
 * reserved bookkeeping files. WHY keep: with background downloads, a finished download can sit for
 * days waiting for the next quit; the age rule used to delete it out from under the install.
 * Async (performance rule 1). A missing folder is simply nothing to sweep.
 */
export async function cleanupStaleDownloads(cacheDir: string, keep: ReadonlySet<string> = new Set()): Promise<void> {
  let entries: string[];
  try { entries = await fs.promises.readdir(cacheDir); } catch { return; }
  const now = Date.now();
  for (const entry of entries) {
    const entryPath = path.join(cacheDir, entry);
    try {
      if (entry.endsWith('.partial')) {
        await fs.promises.unlink(entryPath);
        continue;
      }
      if (keep.has(entry) || RESERVED_CACHE_FILES.has(entry)) continue;
      const stat = await fs.promises.stat(entryPath);
      if (!stat.isFile()) continue;
      if (now - stat.mtimeMs > STALE_DOWNLOAD_AGE_MS) await fs.promises.unlink(entryPath);
    } catch {
      // Best-effort cleanup; a stuck file must not stop the rest of the sweep.
    }
  }
}

/**
 * Looks for an already-downloaded installer matching `expectedVersion` for the
 * current platform. Used when the user reopens the update popup and a prior
 * download completed — skips the re-download.
 *
 * Heuristic: the downloaded filename (set by electron-builder release naming)
 * always contains the version string, flanked by `-` or `_` separators.
 * We require the version to appear as a BOUNDED token (not a raw substring),
 * so `1.2.3` does not accidentally match `YouCoded-Setup-1.2.30.exe`, and `2.0`
 * does not match `1.2.0.exe`.
 *
 * Covers the release names set in electron-builder.yml (nsis/dmg artifactName):
 *   Windows: YouCoded-Installer-{version}.exe
 *   macOS:   YouCoded-Installer-{version}-{arm64|x64}.dmg
 *   Linux:   YouCoded-{version}.AppImage | youcoded_{version}_amd64.deb
 *
 * WHY the Windows/macOS names carry a dash before the version: releases up to
 * 1.3.0-beta.76 used electron-builder's default "YouCoded Setup 1.2.4.exe", which
 * GitHub publishes as "YouCoded.Setup.1.2.4.exe" — a DOT before the version, so
 * this regex never matched a real Windows download and every reopen of the
 * update popup downloaded the installer again. tests/installer-artifact-names
 * pins the dash in the config.
 */
function buildVersionRegex(expectedVersion: string): RegExp {
  const escaped = expectedVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Must be preceded by `-` or `_` (or string start) and followed by `.`, `-`,
  // `_`, or end-of-string. Prevents `1.2.3` matching `1.2.30` or `2.0` matching
  // `1.2.0`.
  // WHY the extra (?!-tag.N) guard: without it, looking for 1.3.0 also matched a
  // leftover 'YouCoded-Installer-1.3.0-beta.77.exe' (a pre-release of that version),
  // which is not in the signed manifest and got treated as the cached download.
  // '-arm64'/'-x64' still pass because they are not followed by '.<digit>'.
  return new RegExp(`(?:^|[_-])${escaped}(?=[_.\\-]|$)(?!-[A-Za-z][\\w]*\\.\\d)`);
}

// WHY async (#183 T2): it now runs on the background download path and on every popup open.
export async function findCachedDownload(
  cacheDir: string,
  expectedVersion: string,
  platform: NodeJS.Platform,
): Promise<UpdateCachedDownload | null> {
  let entries: string[];
  try { entries = await fs.promises.readdir(cacheDir); } catch { return null; }
  const allowed = ALLOWED_EXTENSIONS_BY_PLATFORM[platform] ?? [];
  const versionRe = buildVersionRegex(expectedVersion);
  for (const entry of entries) {
    if (entry.endsWith('.partial')) continue;
    if (!allowed.some(ext => entry.endsWith(ext))) continue;
    if (!versionRe.test(entry)) continue;
    const filePath = path.join(cacheDir, entry);
    try {
      if ((await fs.promises.stat(filePath)).isFile()) return { filePath, version: expectedVersion };
    } catch { /* ignore */ }
  }
  return null;
}

// ─── Task 5: Platform-specific launcher ─────────────────────────────────────

// Quick-exit window: on macOS we spawn `open -W`, which stays alive until the
// mounted DMG is ejected — for a healthy DMG that could be an hour. We only
// listen for a FAST failure: if the child exits non-zero within this window
// we treat it as a bad DMG; beyond it, we assume success and return quitPending.
const QUICK_EXIT_WINDOW_MS = 2000;

// A package install is seconds of work, but the password dialog in front of it
// is a person. Ten minutes is "they walked away", not "it hung".
const PRIVILEGED_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

interface NativePackageSpec {
  suffix: string;
  /** Arguments to pkexec — the package manager and its own flags. */
  args: (filePath: string) => string[];
  /** What the person would type instead, if we cannot ask for a password. */
  manual: (filePath: string) => string;
}

/** WHY each command takes the FILE, not a package name: this installs the exact
 *  build the app just downloaded and verified against the signed manifest, not
 *  whatever a distro repository happens to carry. */
const NATIVE_PACKAGE_SPECS: readonly NativePackageSpec[] = [
  {
    suffix: '.pacman',
    args: (f) => ['pacman', '-U', '--noconfirm', f],
    manual: (f) => `sudo pacman -U ${shellQuote(f)}`,
  },
  {
    suffix: '.deb',
    // apt-get, not dpkg: it pulls any missing dependency instead of leaving the
    // package half-configured.
    args: (f) => ['apt-get', 'install', '-y', f],
    manual: (f) => `sudo apt-get install -y ${shellQuote(f)}`,
  },
  {
    suffix: '.rpm',
    args: (f) => ['rpm', '-U', '--replacepkgs', f],
    manual: (f) => `sudo rpm -U --replacepkgs ${shellQuote(f)}`,
  },
];

/** Single-quote a path for display in a copyable shell command. */
function shellQuote(p: string): string {
  return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

export interface LaunchInstallerDeps {
  platform?: NodeJS.Platform;
  // Injected for testability. Production wires in node child_process spawn + Electron shell/app.
  spawn?: (cmd: string, args: string[], opts: SpawnOptions) => any;
  shellOpenExternal: (url: string) => Promise<void>;
  appRelaunch: () => void;
  // Lazily read so the module doesn't care where the URL lives (main caches it).
  fallbackDownloadUrl: () => string;
  // Override for Linux AppImage detection — prod reads process.env.APPIMAGE.
  envAppImage?: string;
  // Linux package installs: where pkexec lives, and how to test for it.
  onInstallProgress?: (event: UpdateInstallProgressEvent) => void;
  // A timeout returns unknown while the child lives. Notify the owner when it eventually closes.
  onLateInstallResult?: (result: UpdateLaunchResult) => void;
  pkexecPath?: string;
  exists?: (p: string) => boolean;
}

export interface LaunchInstallerInput {
  jobId: string;
  filePath: string;
}

/**
 * Factory that returns a `launch(input)` function bound to the injected deps.
 * The returned function spawns the right installer binary per platform and returns
 * an UpdateLaunchResult. It does NOT call app.quit() directly — callers schedule
 * that after a short delay when quitPending is true.
 */
export function makeLaunchInstaller(deps: LaunchInstallerDeps) {
  const platform = deps.platform ?? process.platform;
  const spawnFn = deps.spawn ?? (nodeSpawn as any);
  let busy = false;

  // WHY keep the slot through timeout and quitPending: neither means the package manager
  // is safely retryable. A second window/job must never run a parallel package command.
  async function guardedLaunch(input: LaunchInstallerInput): Promise<UpdateLaunchResult> {
    if (busy) return { success: false, error: 'busy' };
    busy = true;
    try {
      const result = await launch(input);
      if (!(result.success ? result.quitPending : result.error === 'install-timeout')) busy = false;
      return result;
    } catch (error) {
      busy = false;
      throw error;
    }
  }

  async function launch(input: LaunchInstallerInput): Promise<UpdateLaunchResult> {
    // Guard: make sure the file wasn't cleaned up between download and launch.
    if (!fs.existsSync(input.filePath)) {
      return { success: false, error: 'file-missing' };
    }

    if (platform === 'win32') {
      // Windows NSIS installer: detach immediately and let NSIS own its lifetime.
      return spawnDetached(input.filePath, [], false);
    }

    if (platform === 'darwin') {
      // macOS DMG: `open -W` mounts the DMG and opens the install window.
      // It stays running until the user ejects — we only watch for fast failure.
      return spawnDetached('open', ['-W', input.filePath], true, 'dmg-corrupt');
    }

    if (platform === 'linux') {
      const pkg = nativePackageSpec(input.filePath);
      if (pkg) return await installNativePackage(pkg, input);

      if (input.filePath.endsWith('.AppImage')) {
        // AppImage self-replace: overwrite the currently-running AppImage, then relaunch.
        // If APPIMAGE is not set (e.g. running from source), fall back to browser.
        const running = deps.envAppImage ?? process.env.APPIMAGE;
        if (!running || !fs.existsSync(running)) {
          await deps.shellOpenExternal(deps.fallbackDownloadUrl());
          return { success: true, quitPending: false, fallback: 'browser' };
        }
        try {
          // Ensure the new AppImage is executable before replacing.
          fs.chmodSync(input.filePath, 0o755);
          try {
            // Atomic rename — fastest path, works when src/dst are on the same filesystem.
            fs.renameSync(input.filePath, running);
          } catch (e: any) {
            if (e.code === 'EXDEV') {
              // Cross-device rename (tmpfs download dir → ext4 app dir). Copy then unlink.
              // Guard the copy for ENOSPC so the renderer shows the correct disk-full copy
              // instead of a generic spawn-failed.
              try {
                fs.copyFileSync(input.filePath, running);
                fs.unlinkSync(input.filePath);
              } catch (copyErr: any) {
                if (copyErr.code === 'ENOSPC') return { success: false, error: 'disk-full' };
                if (copyErr.code === 'EACCES' || copyErr.code === 'EPERM' || copyErr.code === 'EROFS') {
                  return { success: false, error: 'appimage-not-writable' };
                }
                return { success: false, error: 'spawn-failed' };
              }
            } else if (e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS') {
              // AppImage path is root-owned (EACCES/EPERM) or on a read-only FS (EROFS) —
              // user needs sudo or a different location.
              return { success: false, error: 'appimage-not-writable' };
            } else if (e.code === 'ENOSPC') {
              return { success: false, error: 'disk-full' };
            } else {
              return { success: false, error: 'spawn-failed' };
            }
          }
        } catch {
          return { success: false, error: 'spawn-failed' };
        }
        // WHY notify before relaunch: this is a confirmed Linux restart, not an
        // external installer handoff like Windows/macOS.
        deps.onInstallProgress?.({ jobId: input.jobId, phase: 'restarting', output: '' });
        deps.appRelaunch();
        return { success: true, quitPending: true };
      }
    }

    return { success: false, error: 'unsupported-platform' };
  }

  /** The package manager that applies each Linux package, and the command a
   *  person would run by hand if we cannot ask for a password ourselves. */
  function nativePackageSpec(filePath: string): NativePackageSpec | null {
    for (const spec of NATIVE_PACKAGE_SPECS) {
      if (filePath.endsWith(spec.suffix)) return spec;
    }
    return null;
  }

  /**
   * Install a .pacman / .deb / .rpm over the running install.
   *
   * WHY pkexec and not sudo: replacing files under /opt needs root, and pkexec
   * raises the desktop's own password dialog (the one KDE and GNOME already use
   * for system updates) instead of needing a terminal. With no polkit agent
   * running there is nothing to type a password into, so we hand back the exact
   * command rather than failing — the download is already on disk either way.
   */
  async function installNativePackage(
    spec: NativePackageSpec,
    input: LaunchInstallerInput,
  ): Promise<UpdateLaunchResult> {
    const { filePath } = input;
    const manualCommand = spec.manual(filePath);
    const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
    const pkexec = deps.pkexecPath ?? '/usr/bin/pkexec';
    if (!exists(pkexec)) {
      return { success: true, quitPending: false, fallback: 'manual', command: manualCommand, filePath };
    }

    return runToCompletion(pkexec, spec.args(filePath), input.jobId, manualCommand);
  }

  function runToCompletion(cmd: string, args: string[], jobId: string, command: string): Promise<UpdateLaunchResult> {
    return new Promise((resolve) => {
      let output = '';
      let dirty = false;
      let finished = false;
      let timedOut = false;
      let flushTimer: NodeJS.Timeout | undefined;
      let timeout: NodeJS.Timeout | undefined;
      const emit = (phase: Exclude<UpdateInstallProgressEvent['phase'], 'failed'>) => deps.onInstallProgress?.({ jobId, phase, output });
      const flush = () => {
        if (flushTimer) clearTimeout(flushTimer);
        flushTimer = undefined;
        if (dirty) { dirty = false; emit('installing'); }
      };
      const append = (text: string) => {
        if (!text || finished) return;
        // WHY byte-bound and UTF-8 aligned: a noisy package script must not grow either
        // memory or IPC payloads, nor split the first character into replacement glyphs.
        const bytes = Buffer.from(output + text);
        let start = Math.max(0, bytes.length - 8192);
        while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
        output = bytes.subarray(start).toString('utf8');
        dirty = true;
        flushTimer ??= setTimeout(flush, PROGRESS_THROTTLE_MS);
      };
      // WHY state per pipe: escape sequences and UTF-8 characters can span chunks.
      // Only a tiny parser state is retained, never an unbounded unfinished OSC string.
      function reader() {
        const decoder = new StringDecoder('utf8');
        let state: 'text' | 'escape' | 'csi' | 'osc' | 'osc-escape' = 'text';
        const consume = (text: string) => {
          let clean = '';
          for (const char of text) {
            if (state === 'osc') { if (char === '\u0007' || char === '\u009c') state = 'text'; else if (char === '\u001b') state = 'osc-escape'; continue; }
            if (state === 'osc-escape') { state = char === '\\' ? 'text' : 'osc'; continue; }
            if (state === 'csi') { if (char >= '@' && char <= '~') state = 'text'; continue; }
            if (state === 'escape') { state = char === '[' ? 'csi' : char === ']' || char === 'P' || char === '^' || char === '_' ? 'osc' : char >= ' ' && char <= '/' ? 'escape' : 'text'; continue; }
            if (char === '\u001b') { state = 'escape'; continue; }
            if (char === '\u009b') { state = 'csi'; continue; }
            if (char === '\u009d' || char === '\u0090' || char === '\u009e' || char === '\u009f') { state = 'osc'; continue; }
            const code = char.codePointAt(0)!;
            if (char === '\n' || char === '\t' || char === '\r' || (code >= 32 && !(code >= 127 && code <= 159))) clean += char;
          }
          append(clean);
        };
        return { data: (chunk: Buffer) => consume(decoder.write(chunk)), end: () => consume(decoder.end()) };
      }
      const stdout = reader();
      const stderr = reader();
      const done = (status: number | null, error?: Error) => {
        if (finished) return;
        stdout.end(); stderr.end();
        flush();
        if (error && !output) {
          // A spawn diagnostic is not evidence that installation started. Preserve it
          // in the result, but never manufacture an installing progress event for it.
          stderr.data(Buffer.from(error.message));
          dirty = false;
          flush();
        }
        finished = true;
        child?.stdout?.removeListener('data', stdout.data);
        child?.stderr?.removeListener('data', stderr.data);
        if (timeout) clearTimeout(timeout);
        const result: UpdateLaunchResult = status === 0
          ? { success: true, quitPending: true }
          : { success: false, error: status === 126 ? 'install-cancelled' : 'install-failed', command, ...(output ? { output } : {}) };
        if (status === 0) { emit('restarting'); deps.appRelaunch(); }
        if (timedOut) {
          if (!result.success) busy = false;
          deps.onLateInstallResult?.(result);
          // WHY terminal push: the timeout already resolved the invoke. Only actual
          // child completion makes a retry/manual command safe and clears unknown UI.
          if (!result.success) deps.onInstallProgress?.({ jobId, phase: 'failed', output, error: result.error, command: result.command });
        } else resolve(result);
      };
      emit('authorizing');
      let child: any;
      try {
        child = spawnFn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        done(null, error as Error);
        return;
      }
      child.stdout?.on('data', stdout.data);
      child.stderr?.on('data', stderr.data);
      // WHY close, not exit: the final stderr/stdout data can arrive after exit.
      child.once('close', (code: number | null) => done(code));
      child.once('error', (error: Error) => {
        // A spawn failure has no live process. Other errors do not prove it stopped.
        if (!child.pid) done(null, error);
      });
      timeout = setTimeout(() => {
        flush();
        timedOut = true;
        // No manual command here: the child still owns the package-manager lock.
        resolve({ success: false, error: 'install-timeout', ...(output ? { output } : {}) });
      }, PRIVILEGED_INSTALL_TIMEOUT_MS);
    });
  }

  /**
   * Spawns `cmd` with `args` detached. When `requireQuickExitOk` is true (macOS
   * `open -W`), a 2-second window listens for an early non-zero exit that signals
   * a broken DMG. On Windows the child is unref'd immediately after spawn.
   *
   * A `settled` flag prevents double-resolve from overlapping error/exit/timer events.
   */
  function spawnDetached(
    cmd: string,
    args: string[],
    requireQuickExitOk: boolean,
    quickExitErrorCode: 'dmg-corrupt' | 'spawn-failed' = 'spawn-failed',
  ): Promise<UpdateLaunchResult> {
    return new Promise(resolve => {
      let settled = false;
      let child: any;
      // Hoisted so the `error` handler can clear the 2s quick-exit timer too —
      // otherwise the timer survives and keeps Node's event loop alive until it fires.
      let timer: NodeJS.Timeout | null = null;

      try {
        child = spawnFn(cmd, args, {
          detached: true,
          stdio: 'ignore',
          // Show NSIS's own window on Windows (windowsHide:true would suppress it).
          ...(platform === 'win32' ? { windowsHide: false } : {}),
        });
      } catch {
        // spawn() itself threw synchronously (e.g. ENOENT before the child started).
        resolve({ success: false, error: 'spawn-failed' });
        return;
      }

      // Async spawn error (e.g. ENOENT surfaced via the error event on Windows/Linux).
      child.on?.('error', () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({ success: false, error: 'spawn-failed' });
      });

      if (requireQuickExitOk) {
        // macOS: wait up to QUICK_EXIT_WINDOW_MS for an early non-zero exit.
        // If the timer fires first the DMG mounted fine; resolve success.
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.unref?.(); } catch { /* ignore */ }
          resolve({ success: true, quitPending: true });
        }, QUICK_EXIT_WINDOW_MS);

        child.on?.('exit', (code: number | null) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (code !== null && code !== 0) {
            resolve({ success: false, error: quickExitErrorCode });
          } else {
            // Exited 0 within the window (unusual but valid — DMG was already mounted).
            resolve({ success: true, quitPending: true });
          }
        });
      } else {
        // Windows / detach-immediately path: unref the child in the next tick so
        // Node doesn't wait for it to exit, then resolve success.
        setImmediate(() => {
          if (settled) return;
          settled = true;
          try { child.unref?.(); } catch { /* ignore */ }
          resolve({ success: true, quitPending: true });
        });
      }
    });
  }

  return guardedLaunch;
}
