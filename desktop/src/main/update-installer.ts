// update-installer.ts — In-app download-and-launch lifecycle for YouCoded updates.
// URL validation, download, cache cleanup/lookup and per-platform installer launch.
// Shared types: desktop/src/shared/update-install-types.ts

import fs from 'fs';
import path from 'path';
import https from 'https';
import { randomUUID } from 'crypto';
import { spawn as nodeSpawn, type SpawnOptions } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { findAdminProgram, PKEXEC } from './admin-program';
import type { UpdateInstallProgressEvent, UpdateInstallErrorCode, UpdateDownloadResult, UpdateProgressEvent, UpdateLaunchResult, UpdateCachedDownload } from '../shared/update-install-types';

// The only hosts release assets may download from. GitHub redirects to either CDN host; if GitHub moves
// again, downloads fail 'url-rejected'.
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
  // httpStatus lets the install brake tell a removed signed file (404) from an outage.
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

// ─── Download engine ─────────────────────────────────────────────────────────

// A progress event is sent only when one of these is crossed (plus the final 100%).
const PROGRESS_THROTTLE_MS = 250;
const PROGRESS_PERCENT_STEP = 5;
const MAX_REDIRECTS = 5;

// A silent connection fires neither 'end' nor 'error', and would block all later updates.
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
    // Or the download runs on behind a failed job (a full disk). Last: the request's error then finds no job.
    try { job.req?.destroy(); } catch { /* benign: a request that cannot be torn down is already dead; the job is rejected by the caller */ }
  }

  // Restart the silence countdown; on expiry fail as network-failed so "Try again" applies.
  function armStallTimer(job: ActiveJob) {
    if (job.stallTimer) clearTimeout(job.stallTimer);
    job.stallTimer = setTimeout(() => {
      if (active?.jobId !== job.jobId) return;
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
      // A different URL while one is running: 'busy', not 'url-rejected'.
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
    cleanupActive(job, true);
    job.deferred.reject(new UpdateInstallError('network-failed', 'cancelled'));
  }

  function getActiveJobId(): string | null {
    return active?.jobId ?? null;
  }

  /** For a reopened popup (closing it does not cancel). -1 = size unknown. */
  function getActiveProgress(): { jobId: string; percent: number } | null {
    if (!active) return null;
    const percent = active.bytesTotal > 0 ? Math.floor((active.bytesReceived / active.bytesTotal) * 100) : -1;
    return { jobId: active.jobId, percent };
  }

  return { startDownload, cancelDownload, getActiveJobId, getActiveProgress };
}

// ─── Stale-download cleanup + cache lookup ──────────────────────────────────

const STALE_DOWNLOAD_AGE_MS = 24 * 3600 * 1000;

/** Auto-update bookkeeping, never swept by age: `pending.json` can wait days for a restart. */
export const RESERVED_CACHE_FILES: ReadonlySet<string> = new Set(['pending.json', 'attempt.json']);

/**
 * Removes .partial files and downloads older than 24h, except `keep` (a finished download can wait days
 * for the next quit) and the reserved files.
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
 * Matches the version as a bounded token in electron-builder.yml's artifact names (`1.2.3` not `1.2.30`).
 * The version needs `-`/`_` before it, not a dot: tests/installer-artifact-names pins the config.
 */
function buildVersionRegex(expectedVersion: string): RegExp {
  const escaped = expectedVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // (?!-tag.N) stops 1.3.0 matching a leftover 1.3.0-beta.77; '-arm64'/'-x64' still pass.
  return new RegExp(`(?:^|[_-])${escaped}(?=[_.\\-]|$)(?!-[A-Za-z][\\w]*\\.\\d)`);
}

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

// ─── Platform-specific launcher ─────────────────────────────────────────────

// macOS `open -W` stays alive until the DMG is ejected, so only a non-zero exit within this window
// counts as a bad DMG.
const QUICK_EXIT_WINDOW_MS = 2000;

// Long because a person is at the password dialog.
const PRIVILEGED_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

interface NativePackageSpec {
  suffix: string;
  /** The package manager's name and its own flags; the file is added last. */
  command: readonly [string, ...string[]];
  /** What the person would type instead, if we cannot ask for a password. */
  manual: (filePath: string) => string;
}

/** Each command takes the FILE: install the verified build, not a repository's. */
const NATIVE_PACKAGE_SPECS: readonly NativePackageSpec[] = [
  {
    suffix: '.pacman',
    command: ['pacman', '-U', '--noconfirm'],
    manual: (f) => `sudo pacman -U ${shellQuote(f)}`,
  },
  {
    suffix: '.deb',
    // apt-get, not dpkg: it pulls any missing dependency instead of leaving the
    // package half-configured.
    command: ['apt-get', 'install', '-y'],
    manual: (f) => `sudo apt-get install -y ${shellQuote(f)}`,
  },
  {
    suffix: '.rpm',
    command: ['rpm', '-U', '--replacepkgs'],
    manual: (f) => `sudo rpm -U --replacepkgs ${shellQuote(f)}`,
  },
];

/**
 * Run as administrator. The download sits in the person's own folder, where it could be swapped while the
 * password box is open, so this copies it into a folder only the administrator can write, checks the copy
 * against the signed fingerprint, and installs THAT copy. Fixed text: everything else arrives as an argument.
 *   $1 where to make the folder  $2 downloaded file  $3 its sha256  $4… package manager and flags
 */
export const ROOT_INSTALL_SCRIPT = `
PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH
base=$1 src=$2 sum=$3; shift 3
dir=$(mktemp -d "$base/youcoded-update.XXXXXX") || exit 1
trap 'rm -rf "$dir"' EXIT
pkg="$dir/\${src##*/}"
cp -- "$src" "$pkg" || exit 1
got=$(sha256sum < "$pkg") || exit 1
if [ "\${got%% *}" != "$sum" ]; then echo "The downloaded update changed after it was checked, so nothing was installed." >&2; exit 65; fi
chmod 755 "$dir" && chmod 644 "$pkg" || exit 1
"$@" "$pkg"
`;
/** The script's own exit status for a copy that does not match. */
const CHANGED_AFTER_CHECK = 65;
// Not /tmp: that is often held in memory, and the package is large.
const ROOT_STAGING_BASE = '/var/tmp';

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
  findAdminProgram?: (candidates: readonly string[]) => Promise<string | null>;
}

export interface LaunchInstallerInput {
  jobId: string;
  filePath: string;
  /** The signed fingerprint the file was just checked against. A Linux package is not installed without it. */
  sha256?: string;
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

  // The slot stays held after timeout and quitPending: never run two package commands.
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
        // Notify first: a confirmed restart, not an external installer handoff.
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

  /** Installs a .pacman/.deb/.rpm with pkexec (the desktop's password dialog, no terminal). With no polkit
   *  agent, hand back the command to type. */
  async function installNativePackage(
    spec: NativePackageSpec,
    input: LaunchInstallerInput,
  ): Promise<UpdateLaunchResult> {
    const { filePath } = input;
    const manualCommand = spec.manual(filePath);
    const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
    const pkexec = deps.pkexecPath ?? PKEXEC;
    const find = deps.findAdminProgram ?? findAdminProgram;
    const [name, ...flags] = spec.command;
    const shell = await find(['/usr/bin/sh', '/bin/sh']);
    const manager = await find([`/usr/bin/${name}`, `/bin/${name}`]);
    if (!exists(pkexec) || !shell || !manager) {
      return { success: true, quitPending: false, fallback: 'manual', command: manualCommand, filePath };
    }
    if (!input.sha256) return { success: false, error: 'verify-failed' };

    const args = [shell, '-c', ROOT_INSTALL_SCRIPT, 'sh', ROOT_STAGING_BASE, filePath, input.sha256, manager, ...flags];
    return runToCompletion(pkexec, args, input.jobId, manualCommand);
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
        // Bounded by bytes and cut on a UTF-8 boundary, for noisy package scripts.
        const bytes = Buffer.from(output + text);
        let start = Math.max(0, bytes.length - 8192);
        while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
        output = bytes.subarray(start).toString('utf8');
        dirty = true;
        flushTimer ??= setTimeout(flush, PROGRESS_THROTTLE_MS);
      };
      // Parser state per pipe, as escapes and characters span chunks; never buffer an unfinished OSC.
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
          // Keep a spawn error in the result, but send no 'installing' progress for it.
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
          // A changed file gets no command: typing it would install what was just refused.
          : status === CHANGED_AFTER_CHECK ? { success: false, error: 'verify-failed' }
          : { success: false, error: status === 126 ? 'install-cancelled' : 'install-failed', command, ...(output ? { output } : {}) };
        if (status === 0) { emit('restarting'); deps.appRelaunch(); }
        if (timedOut) {
          if (!result.success) busy = false;
          deps.onLateInstallResult?.(result);
          // The timeout already resolved; only real completion makes a retry or manual command safe.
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
      // 'close', not 'exit': output can arrive after exit.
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

  /** Spawns detached; with `requireQuickExitOk` (macOS) an early non-zero exit means a broken DMG. */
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
