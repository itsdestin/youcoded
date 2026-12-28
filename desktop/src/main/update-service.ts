// update-service.ts — the app's own update: release check, beta channel, download, verified launch.
//
// One lazily built service (it needs Electron's app paths) for main/ipc/update.ts and the status poller.
import fs from 'fs';
import { hostOs } from './headless/host-bridge';
import os from 'os';
import path from 'path';
import https from 'https';
import { spawn } from 'child_process';
import { app, BrowserWindow, shell } from 'electron';
import { safeOpenExternal } from './safe-open';
import { createUpdateInstaller, findCachedDownload, makeLaunchInstaller, UpdateInstallError, isAllowedUpdateHost, deriveDownloadFilename, cleanupStaleDownloads, RESERVED_CACHE_FILES } from './update-installer';
import type { UpdateProgressEvent, UpdateInstallErrorCode, UpdateBetaChannelState, UpdateAutoInstallState, UpdateDownloadResult, UpdateCachedDownloadResult, UpdateLaunchResult } from '../shared/update-install-types';
import { verifyDownloadedUpdate, compareVersions, hashFileSha256 } from './update-manifest-verify';
import { computeInstallFacts, macBundleOf, type InstallFacts } from './update-install-facts';
import { isValidStagedName, stagedPathFor, stageAppImage, stageMacApp, removeStagedByName, removeStaleGoFiles, sweepStaging, runCommand, runWithTimeout, parseDesignatedRequirement, type StagedPathContext } from './update-staging';
import { runExitPlan, readAttempt, macGoPaths, macHelperArgv, macRootStartArgs, type ExitPlan } from './update-exit';
import { internalAppQuit } from './internal-quit';
import { relaunchApp } from './linux-relaunch';
import { readReleaseStatus, selectRelease, type UpdateStatus } from './update-release-status';
import { linuxInstallKind, primeLinuxInstallKind } from './linux-install-kind';
import { UpdateSettings } from './update-settings';
import { UPDATE_SIGNING_PUBLIC_KEY_PEM } from './update-signing-key';
import { NativeHome } from './native-home';
import { isTestCopy } from './test-copy';
import { createUpdateLog } from './update-log';

/** Is this a real installed copy that may update itself? Electron's own answer, plus ONE other case: the windowless super-host (superhost-main.ts sets the flag), which runs the
 *  app's extracted AppImage as plain Node under a stand-in `app` that says "not packaged". WHY a flag read here and not the stand-in's isPackaged: flipping that would change
 *  secret storage, asset paths and more for the whole headless backend; this is only the question "may this copy replace itself", asked only in this file. */
const updatesPackaged = (): boolean => (app.isPackaged && !isTestCopy()) || process.env.YOUCODED_SUPERHOST_UPDATES === '1';

function createUpdateService() {
  // --- Release check ---
  // The cached status carries the signed manifest + signature URLs and the FULL tag (`v1.3.0`) the
  // manifest's version must equal.
  let cachedUpdateStatus: UpdateStatus | null = null;
  // The work that follows the latest successful check (cleanup, background download). Exposed as
  // afterCheckDone() so a caller — and a test — can wait on the thing itself instead of sleeping.
  let afterCheck: Promise<void> = Promise.resolve();
  let lastReleaseCheck = 0;
  const RELEASE_CHECK_INTERVAL = 30 * 60 * 1000; // 30 minutes
  // A failed check never stamps lastReleaseCheck, so poll-driven checks are spaced by this; beta toggle
  // and restart call fetchLatestRelease directly.
  const RELEASE_RETRY_INTERVAL = 2 * 60 * 1000; // 2 minutes
  let lastPollAttempt = 0;

  // A second NativeHome is safe: mutateJson serialises through a file lock.
  const updateSettings = new UpdateSettings(new NativeHome());
  const updateLog = createUpdateLog();
  const channelName = (listing: boolean) => (listing ? 'beta' : 'stable');
  function checkFailed(listing: boolean, reason: string): void {
    updateLog.check('WARN', 'release check failed', { current: app.getVersion(), channel: channelName(listing), reason });
  }

  /** The listing to ask for, and how to read it, for this install's channel. */
  function releaseEndpoint(): { url: string; listing: boolean } {
    // Stable installs use /releases/latest (no pre-releases); only beta pays for the listing. 100 (the max)
    // because installer-less `ios-source-*` releases can push the newest desktop beta off a short page.
    return updateSettings.resolve(app.getVersion())
      ? { url: 'https://api.github.com/repos/itsdestin/youcoded/releases?per_page=100', listing: true }
      : { url: 'https://api.github.com/repos/itsdestin/youcoded/releases/latest', listing: false };
  }

  function fetchLatestRelease(): Promise<void> {
    if (isTestCopy()) return Promise.resolve();
    const { url, listing } = releaseEndpoint();
    return new Promise((resolve) => {
      const req = https.get(url, {
        headers: { 'User-Agent': 'YouCoded', 'Accept': 'application/vnd.github.v3+json' },
        timeout: 10000,
      }, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          // Follow redirect (GitHub sometimes redirects)
          const rReq = https.get(res.headers.location!, { headers: { 'User-Agent': 'YouCoded', 'Accept': 'application/vnd.github.v3+json' }, timeout: 10000 }, (rRes) => {
            // A mid-stream error must still settle the promise.
            rRes.on('error', () => { resolve(); });
            let body = '';
            rRes.on('data', (chunk: Buffer) => { body += chunk.toString(); });
            rRes.on('end', () => { void primeLinuxInstallKind().finally(() => { if (parseReleaseResponse(body, listing, rRes.statusCode)) afterCheck = onCheckSucceeded().catch(() => {}); resolve(); }); });
          });
          rReq.on('error', (e: NodeJS.ErrnoException) => { checkFailed(listing, e.code ?? 'no answer'); resolve(); });
          // The timeout option alone neither resolves nor closes.
          rReq.on('timeout', () => { rReq.destroy(); checkFailed(listing, 'timed out'); resolve(); });
          return;
        }
        let body = '';
        res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        // Prime first so linuxInstallKind() does not block on spawnSync.
        res.on('end', () => { void primeLinuxInstallKind().finally(() => { if (parseReleaseResponse(body, listing, res.statusCode)) afterCheck = onCheckSucceeded().catch(() => {}); resolve(); }); });
      });
      req.on('error', (e: NodeJS.ErrnoException) => { checkFailed(listing, e.code ?? 'no answer'); resolve(); });
      req.on('timeout', () => { req.destroy(); checkFailed(listing, 'timed out'); resolve(); });
    });
  }

  function currentOnlyStatus(): UpdateStatus {
    return { current: app.getVersion(), latest: app.getVersion(), update_available: false, download_url: null, manifest_url: null, signature_url: null, tag: null };
  }

  /** Returns true when the body was a real release (a successful check), false for a rate-limit reply or garbage. */
  function parseReleaseResponse(body: string, listing: boolean, httpStatus?: number): boolean {
    try {
      const parsed: unknown = JSON.parse(body);
      // On the beta channel the body is an array of releases.
      const release = listing
        ? selectRelease(parsed, { includePrereleases: true, platform: process.platform, arch: process.arch, linuxKind: linuxInstallKind(), translated: app.runningUnderARM64Translation })
        : (parsed as Parameters<typeof readReleaseStatus>[0]);
      const next = readReleaseStatus(release, app.getVersion(), process.platform, process.arch, linuxInstallKind(), app.runningUnderARM64Translation);
      if (next) {
        cachedUpdateStatus = next;
        updateLog.check('INFO', 'release check', { current: app.getVersion(), channel: channelName(listing), latest: next.latest, available: next.update_available });
      } else {
        checkFailed(listing, `HTTP ${httpStatus}`);
        if (!cachedUpdateStatus) cachedUpdateStatus = currentOnlyStatus();
      }
      // Stamped even for a rate-limit reply, so status polls do not re-ask.
      lastReleaseCheck = Date.now();
      return !!next;
    } catch {
      // Parse failed — keep previous cache or set current version only
      checkFailed(listing, `HTTP ${httpStatus}`);
      if (!cachedUpdateStatus) cachedUpdateStatus = currentOnlyStatus();
      return false;
    }
  }

  function getUpdateStatus() {
    // Only Apple updates an iPhone app; GitHub releases hold nothing for it.
    if (hostOs() === 'ios') return currentOnlyStatus();
    // A test copy is never offered the real app's installer, which would install over the real app.
    if (isTestCopy()) return currentOnlyStatus();
    // Return cached value, kick off background refresh if stale
    const now = Date.now();
    if (now - lastReleaseCheck > RELEASE_CHECK_INTERVAL && now - lastPollAttempt > RELEASE_RETRY_INTERVAL) {
      lastPollAttempt = now;
      fetchLatestRelease().catch(() => {});
    }
    // Same shape before the first check as after a failed one, or the status push re-sends for nothing.
    const status = cachedUpdateStatus || currentOnlyStatus();

    // Dev only (unpackaged): YOUCODED_DEV_FAKE_UPDATE=1 fakes a release one patch ahead.
    if (!updatesPackaged() && process.env.YOUCODED_DEV_FAKE_UPDATE === '1') {
      const currentVersion = app.getVersion();
      const parts = currentVersion.split('.').map(n => parseInt(n, 10));
      const maj = parts[0] || 0;
      const min = parts[1] || 0;
      const patch = parts[2] || 0;
      return withInstallFields({
        current: currentVersion,
        latest: `${maj}.${min}.${patch + 1}`,
        update_available: true,
        download_url: 'https://github.com/itsdestin/youcoded/releases/latest',
      } as UpdateStatus);
    }

    return withInstallFields(status);
  }

  function betaChannelState(): UpdateBetaChannelState {
    // Only Apple updates an iPhone app, so hide the beta row there.
    if (hostOs() === 'ios') return { betaChannel: null, effective: false, unsupported: true };
    const saved = updateSettings.read().betaChannel;
    return { betaChannel: saved, effective: updateSettings.resolve(app.getVersion()) };
  }

  // -------------------------------------------------------------------------
  // In-app update installer — download + launch the platform installer.
  // -------------------------------------------------------------------------
  const updateCacheDir = path.join(app.getPath('userData'), 'update-cache');

  const installer = createUpdateInstaller({
    cacheDir: updateCacheDir,
    onProgress: (ev: UpdateProgressEvent) => {
      // Every window; renderers filter by jobId (a prior job's last tick can arrive late).
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('update:progress', ev);
      }
    },
  });

  let launchActive = false;
  let quitScheduled = false;
  function scheduleQuit() {
    if (quitScheduled) return;
    quitScheduled = true;
    // Keep launch ownership during the grace period too: a new launch cannot race quit.
    // Internal quit: must never be mistaken for a plain quit that installs a downloaded update.
    setTimeout(() => internalAppQuit(() => app.quit()), 500);
  }

  const launchInstaller = makeLaunchInstaller({
    onInstallProgress: (event) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('update:install-progress', event);
      }
    },
    onLateInstallResult: (result) => {
      // A timeout is not termination: hold the guard until real close, and still restart on success.
      if (result.success && result.quitPending) scheduleQuit();
      else launchActive = false;
    },
    // safeOpenExternal: the address comes from update metadata, so web addresses only.
    shellOpenExternal: async (url: string) => { await safeOpenExternal(url); },
    appRelaunch: () => relaunchApp(), // not app.relaunch(): on Linux that blocks password prompts (linux-relaunch.ts)
    fallbackDownloadUrl: () => cachedUpdateStatus?.download_url ?? '',
    // production reads process.env.APPIMAGE (Linux only); tests pass an override.
  });

  // Dev only (never packaged): download/launch use a bundled dummy installer.
  const devFakeUpdate = !updatesPackaged() && process.env.YOUCODED_DEV_FAKE_UPDATE === '1';

  // Small HTTPS fetch (manifest, signature): host re-checked on each redirect, byte-capped.
  function fetchUrlToBuffer(url: string, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const step = (current: string, depth: number) => {
        if (!isAllowedUpdateHost(current)) { reject(new UpdateInstallError('url-rejected', `host not allowed: ${current}`)); return; }
        if (depth > 5) { reject(new UpdateInstallError('network-failed', 'too many redirects')); return; }
        const req = https.get(current, { headers: { 'User-Agent': 'YouCoded' }, timeout: 10000 }, (res) => {
          const code = res.statusCode ?? 0;
          if ((code === 301 || code === 302 || code === 307 || code === 308) && res.headers.location) {
            res.resume();
            step(new URL(res.headers.location, current).toString(), depth + 1);
            return;
          }
          // Status on the error: a 404 on the final hop means pulled; 403/500 does not.
          if (code !== 200) { res.resume(); reject(new UpdateInstallError('network-failed', `status ${code}`, code)); return; }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (c: Buffer) => {
            total += c.length;
            if (total > maxBytes) { req.destroy(); reject(new UpdateInstallError('verify-failed', 'metadata too large')); return; }
            chunks.push(c);
          });
          res.on('end', () => resolve(Buffer.concat(chunks)));
          res.on('error', (e: Error) => reject(new UpdateInstallError('network-failed', e.message)));
        });
        req.on('error', (e: Error) => reject(new UpdateInstallError('network-failed', e.message)));
        req.on('timeout', () => { req.destroy(); reject(new UpdateInstallError('network-failed', 'timeout')); });
      };
      step(url, 0);
    });
  }

  // Verifies against the signed manifest of `target`'s OWN release, never whatever is newest now. No signed
  // manifest = refused. `transient` = the signed file could not be fetched, so keep the download.
  interface VerifyTarget { tag: string | null | undefined; manifestUrl: string | null | undefined; signatureUrl: string | null | undefined }
  interface SignedBytes { manifestBytes: Buffer; signatureBytes: Buffer }
  /** `pulled` = either file answered 404 on its final hop (the brake); else just "could not fetch". */
  async function fetchSigned(target: VerifyTarget): Promise<({ ok: true } & SignedBytes) | { ok: false; pulled: boolean }> {
    const [m, g] = await Promise.allSettled([
      fetchUrlToBuffer(target.manifestUrl!, 1024 * 1024),
      fetchUrlToBuffer(target.signatureUrl!, 8 * 1024),
    ]);
    if (m.status === 'fulfilled' && g.status === 'fulfilled') return { ok: true, manifestBytes: m.value, signatureBytes: g.value };
    const is404 = (r: PromiseSettledResult<Buffer>) => r.status === 'rejected' && (r.reason as { httpStatus?: number } | null)?.httpStatus === 404;
    console.error('[update] could not fetch the signed release file:', m.status === 'rejected' ? m.reason : (g as PromiseRejectedResult).reason);
    return { ok: false, pulled: is404(m) || is404(g) };
  }
  // Highest version ever run, so a signed but older release is never an "update". Additive protection.
  const highestVersionPath = path.join(updateCacheDir, 'highest-installed.json');
  async function readHighestInstalled(): Promise<string | null> {
    try {
      const v = JSON.parse(await fs.promises.readFile(highestVersionPath, 'utf8'))?.version;
      return typeof v === 'string' && v ? v : null;
    } catch { return null; }
  }
  async function recordHighestInstalled(): Promise<void> {
    try {
      const running = app.getVersion();
      // Only a packaged final release raises the bar; a dev or beta number would block real updates.
      if (!updatesPackaged() || /-/.test(running)) return;
      const stored = await readHighestInstalled();
      if (stored && compareVersions(stored, running) >= 0) return;
      await fs.promises.mkdir(updateCacheDir, { recursive: true });
      const tmp = `${highestVersionPath}.${process.pid}.tmp`; // the dev instance shares this folder's parent
      await fs.promises.writeFile(tmp, JSON.stringify({ version: running }));
      await fs.promises.rename(tmp, highestVersionPath);
    } catch { /* best effort: protection is additive */ }
  }
  async function verifyAgainstRelease(filePath: string, target: VerifyTarget, opts: { signed?: { ok: true } & SignedBytes; fileName?: string } = {}): Promise<{ code: UpdateInstallErrorCode | null; transient?: boolean; sha256?: string; pulled?: boolean }> {
    const { manifestUrl, signatureUrl, tag } = target;
    if (!manifestUrl || !signatureUrl || !tag) {
      console.error('[update] refusing: this release has no signed manifest to verify against');
      return { code: 'signature-invalid' };
    }
    // The quit-time re-hash reuses the brake's bytes, and a staged copy's name differs from the asset's.
    const signed = opts.signed ?? await fetchSigned(target);
    if (!signed.ok) return { code: 'unconfirmed', transient: true, pulled: signed.pulled }; // a transient fetch failure is retriable
    const { manifestBytes, signatureBytes } = signed;
    const fileName = opts.fileName ?? path.basename(filePath);
    try {
      const manifest = await verifyDownloadedUpdate({
        filePath,
        fileName,
        manifestBytes,
        signatureBytes,
        tag,
        currentVersion: app.getVersion(),
        publicKeyPem: UPDATE_SIGNING_PUBLIC_KEY_PEM,
        highestInstalledVersion: await readHighestInstalled(),
      });
      const entry = manifest?.assets?.find((a: { name: string }) => a.name === fileName);
      return { code: null, sha256: entry?.sha256 };
    } catch (err) {
      if (err instanceof UpdateInstallError) return { code: err.code };
      console.error('[update] verification error:', err);
      return { code: 'verify-failed' };
    }
  }
  async function verifyBeforeLaunch(filePath: string): Promise<{ code: UpdateInstallErrorCode | null; transient?: boolean; sha256?: string }> {
    const status = cachedUpdateStatus;
    const result = await verifyAgainstRelease(filePath, { tag: status?.tag, manifestUrl: status?.manifest_url, signatureUrl: status?.signature_url });
    return { code: result.code, transient: result.transient, sha256: result.sha256 };
  }

  // --- "Install updates automatically" ---
  // Unsupported (row hidden) for headless (Android) and unpackaged builds: nothing to install.
  const autoInstallSupported = !process.env.YOUCODED_HEADLESS_PORT
    && (updatesPackaged() || process.env.YOUCODED_DEV_FAKE_UPDATE === '1');
  // Cached: check and quit paths never read config.json synchronously. Default on, matching "absent".
  let autoInstallCache = true;
  // A counter: a read that started before a save must not overwrite it; later re-reads still apply.
  let autoInstallWrites = 0;
  let autoInstallLoad: Promise<void> | null = null;
  /** Read the file once, off the main thread, and apply it unless a save landed meanwhile. */
  async function readAutoInstallInto(): Promise<void> {
    const startedAt = autoInstallWrites;
    const saved = await updateSettings.readAsync(); // rejects on a failed read: callers keep the last value
    if (startedAt === autoInstallWrites) autoInstallCache = saved.autoInstall;
  }
  /** Read the saved value once. */
  function loadAutoInstall(): Promise<void> {
    if (!autoInstallLoad) autoInstallLoad = readAutoInstallInto().catch(() => {});
    return autoInstallLoad;
  }
  /** Re-read: dev and installed app share config.json. Never call on the quit path. */
  function refreshAutoInstall(): Promise<void> {
    return autoInstallSupported ? readAutoInstallInto().catch(() => {}) : Promise.resolve();
  }
  /** Sync, memory-only: what background downloads and the quit path consult. */
  function autoInstallEnabled(): boolean { return autoInstallSupported && autoInstallCache; }
  /** Switch-on downloads now: the startup deferral and an earlier Cancel do not apply. */
  function onAutoInstallEnabled(): void { void runBackground('switch-on'); }
  async function getAutoInstall(): Promise<UpdateAutoInstallState> {
    if (!autoInstallSupported) return { supported: false };
    await loadAutoInstall();
    return { supported: true, enabled: autoInstallCache };
  }
  // Chained so two quick flips finish in order.
  let autoInstallQueue: Promise<unknown> = Promise.resolve();
  function setAutoInstall(enabled: boolean): Promise<UpdateAutoInstallState> {
    if (!autoInstallSupported) return Promise.resolve({ supported: false });
    const run = autoInstallQueue.then(async (): Promise<UpdateAutoInstallState> => {
      // Write before touching the cache, so a rejected save leaves them agreeing.
      await updateSettings.setAutoInstall(enabled);
      autoInstallWrites++;
      autoInstallCache = enabled;
      if (enabled) onAutoInstallEnabled();
      return { supported: true, enabled };
    });
    autoInstallQueue = run.catch(() => {}); // a failed save must not wedge later ones
    return run;
  }

  async function setBetaChannel(enabled: boolean): Promise<UpdateBetaChannelState> {
    // Bump first: a running download was for the other channel and must discard itself.
    channelGen++;
    await updateSettings.setBetaChannel(enabled);
    // Clear pending, record AND files: it could install a beta after betas were turned off.
    const stale = pending;
    await setPending(null);
    if (stale) await removePendingFiles(stale);
    // Re-check now, or the 30-minute cache makes the toggle look dead.
    lastReleaseCheck = 0;
    await fetchLatestRelease();
    return betaChannelState();
  }

  /** "Update now". Shares a background run's promise. */
  function download(): Promise<UpdateDownloadResult> {
    return ensureDownloaded('popup');
  }

  function cancel(jobId: string | null) {
    // Do not restart it behind their back; the next successful check lifts this.
    suppressed = true;
    // The running job wins over the given id, which may be stale or null.
    installer.cancelDownload(installer.getActiveProgress?.()?.jobId ?? jobId ?? '');
    return { success: true };
  }

  async function launch(payload: { jobId: string; filePath: string }, scheduleTheQuit = true) {
    // Acquire before the first await: windows can overlap.
    if (launchActive) return { success: false as const, error: 'busy' as const };
    launchActive = true;
    try {
      const version = pending?.version ?? cachedUpdateStatus?.latest;
      const result = await launchVerified(payload, scheduleTheQuit);
      if (result.success) updateLog.note('install started', { version, restarting: result.quitPending });
      else updateLog.warn('install did not start', { version, code: result.error });
      if (!(result.success ? result.quitPending : result.error === 'install-timeout')) launchActive = false;
      return result;
    } catch (error) {
      launchActive = false;
      throw error;
    }
  }

  // `scheduleTheQuit` false = Restart to update quits through its own path.
  /** A shutdown took over, so nothing will quit for us: release, or every later Restart answers "busy". */
  function releaseLaunch(): void { launchActive = false; }

  async function launchVerified(payload: { jobId: string; filePath: string }, scheduleTheQuit = true) {
    if (devFakeUpdate) {
      // Never actually launch anything in dev — just surface the cached file in
      // the OS file manager.
      shell.showItemInFolder(payload.filePath);
      // fallback 'browser' closes the popup; no quit, which would kill the dev session.
      return { success: true as const, quitPending: false as const, fallback: 'browser' as const };
    }
    // Never run an unverified installer. A failed file is deleted so Retry re-downloads.
    const { code: verifyError, transient, sha256 } = await verifyBeforeLaunch(payload.filePath);
    if (verifyError) {
      // A network blip must not delete a good download.
      if (!transient && (verifyError === 'verify-failed' || verifyError === 'older-than-installed')) { try { await fs.promises.unlink(payload.filePath); } catch { /* ignore */ } }
      return { success: false as const, error: verifyError };
    }
    const result = await launchInstaller({ jobId: payload.jobId, filePath: payload.filePath, sha256 });
    // The administrator's copy did not match: drop the file, as a failed check above does, so Retry re-downloads.
    if (!result.success && result.error === 'verify-failed') await fs.promises.rm(payload.filePath, { force: true }).catch(() => {}); // benign: the next launch re-checks it
    if (result.success && result.quitPending && scheduleTheQuit) {
      scheduleQuit();
    }
    return result;
  }

  // ===========================================================================
  // One download owner, staging, status
  // ===========================================================================

  /** What waits for a restart. No stored paths: rebuilt from cacheDir + assetName. */
  interface Pending {
    version: string; tag: string; manifestUrl: string; signatureUrl: string; assetName: string;
    /** Name (never a path) of the staged copy: a hidden AppImage beside the running one, or a Mac app. */
    stagedName?: string;
  }
  const pendingJsonPath = path.join(updateCacheDir, 'pending.json');
  const FIRST_BACKGROUND_DELAY_MS = 60_000; // never compete with startup and session restore
  let pending: Pending | null = null;
  /** The pending file existed the last time we looked (set async; the status getter never touches disk). */
  let pendingFileOk = false;
  let facts: InstallFacts | null = null;
  let inFlight: Promise<UpdateDownloadResult> | null = null;
  let suppressed = false;          // Cancel: no background downloads until the next successful check
  let backgroundArmed = false;     // false until 60 s after the first window is ready
  let armTimer: ReturnType<typeof setTimeout> | null = null;
  let sweptOnce = false;
  let checkedOnce = false;         // a release check has succeeded: the sweep now knows what "latest" is
  let channelGen = 0;              // bumped by setBetaChannel; a job started under another number is discarded
  let inFlightKey = '';            // channel number + tag of the running job
  let backoff: { tag: string; count: number; until: number } | null = null; // repeated background download failures
  let brakedTag: string | null = null; // an unsigned/forged release is not retried until the next check
  const statusListeners = new Set<() => void>();

  /** So the status bar learns of `pending` changes at once, not on the next 10 s tick. */
  function onStatusChange(listener: () => void): () => void {
    statusListeners.add(listener);
    return () => { statusListeners.delete(listener); };
  }
  function notifyStatusChanged() {
    for (const l of statusListeners) { try { l(); } catch { /* a listener must not break the update path */ } }
  }

  function withInstallFields(status: UpdateStatus): UpdateStatus {
    return {
      ...status,
      // Cached: this runs on every status poll and must never touch disk.
      downloaded: !!pending && pendingFileOk && pending.version === status.latest,
      needs_password: !!facts?.needsPassword,
      install_refused: !!facts?.installRefused,
      // Present only when true.
      ...(facts?.managedByOtherPackage ? { managed_by_other_package: true } : {}),
      // Everything except the switch, which the renderer ANDs in live.
      installs_on_quit: quitInstallPossible(),
    };
  }

  function pendingFilePath(p: Pending): string { return path.join(updateCacheDir, p.assetName); }

  /** Where this machine's staged copies live; also the context the path builder needs. */
  function stagingContext(): StagedPathContext {
    return {
      platform: process.platform,
      runningAppImage: process.env.APPIMAGE,
      runningBundle: process.platform === 'darwin' ? macBundleOf(process.execPath) : undefined,
      tmpDir: os.tmpdir(),
    };
  }
  function stagedPathOf(p: Pending): string | null {
    return p.stagedName ? stagedPathFor(p.stagedName, stagingContext()) : null;
  }

  function validAssetName(name: unknown): name is string {
    if (typeof name !== 'string' || name.includes('..') || !/^[A-Za-z0-9._+-]+$/.test(name)) return false;
    try { return deriveDownloadFilename(`https://github.com/itsdestin/youcoded/releases/download/x/${name}`, process.platform) === name; }
    catch { return false; }
  }
  /** Rebuild a Pending from untrusted JSON, keeping ONLY the known fields (a `filePath` in the file is dropped). */
  function readPendingJson(raw: unknown): Pending | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);
    const version = str(r.version), tag = str(r.tag), manifestUrl = str(r.manifestUrl), signatureUrl = str(r.signatureUrl);
    if (!version || !/^[0-9A-Za-z.+-]+$/.test(version) || !tag) return null;
    if (!manifestUrl || !signatureUrl || !isAllowedUpdateHost(manifestUrl) || !isAllowedUpdateHost(signatureUrl)) return null;
    if (!validAssetName(r.assetName)) return null;
    const out: Pending = { version, tag, manifestUrl, signatureUrl, assetName: r.assetName };
    if (r.stagedName !== undefined) {
      if (!isValidStagedName(r.stagedName)) return null;
      out.stagedName = r.stagedName;
    }
    return out;
  }

  async function fileExists(p: string): Promise<boolean> {
    // file (installer, AppImage) or folder (a staged Mac app is a bundle directory)
    try { const st = await fs.promises.stat(p); return st.isFile() || st.isDirectory(); } catch { return false; }
  }

  /** Record (or clear) what is waiting: memory, pending.json, and a status push. */
  async function setPending(next: Pending | null): Promise<void> {
    const prev = pending;
    pending = next;
    pendingFileOk = !!next;
    try {
      if (next) {
        await fs.promises.mkdir(updateCacheDir, { recursive: true });
        // tmp + rename against half files; per-process name as dev and installed app share the parent
        const tmp = `${pendingJsonPath}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify(next));
        await fs.promises.rename(tmp, pendingJsonPath);
      } else {
        await fs.promises.rm(pendingJsonPath, { force: true });
      }
    } catch (e) {
      console.warn('[update] could not save pending.json:', e);
    }
    if (JSON.stringify(prev) !== JSON.stringify(next)) notifyStatusChanged();
  }

  /** Startup: read pending.json back, trusting nothing in it beyond the validated names. */
  async function loadPending(): Promise<void> {
    let raw: unknown;
    try { raw = JSON.parse(await fs.promises.readFile(pendingJsonPath, 'utf8')); } catch { return; }
    const p = readPendingJson(raw);
    if (!p || compareVersions(p.version, app.getVersion()) <= 0) return; // already installed, or garbage
    if (!(await fileExists(pendingFilePath(p)))) return;
    if (p.stagedName) {
      const staged = stagedPathOf(p);
      if (!staged || !(await fileExists(staged))) return; // staging lost: the next run re-verifies and re-stages the file
    }
    pending = p;
    pendingFileOk = false; // not "downloaded" until verifyLoadedPending re-checks the file
    notifyStatusChanged();
  }

  /** After a check: is what we hold still there, and still ahead of the running version? */
  async function revalidatePending(): Promise<void> {
    if (!pending) return;
    const stillNewer = compareVersions(pending.version, app.getVersion()) > 0;
    const ok = stillNewer && await fileExists(pendingFilePath(pending));
    if (!ok) { await setPending(null); return; }
    // (does not set pendingFileOk: only a fresh verify does — see verifyLoadedPending)
  }

  /** A startup pending file may have changed on disk: re-verify (after the 60 s deferral) before "downloaded". */
  async function verifyLoadedPending(): Promise<void> {
    const p = pending;
    if (!p || pendingFileOk || devFakeUpdate) return;
    const res = await verifyAgainstRelease(pendingFilePath(p), p);
    if (pending !== p) return; // replaced while we checked
    if (res.code === null) { pendingFileOk = true; notifyStatusChanged(); return; }
    if (res.transient) return; // could not reach the signed file: stay "not downloaded", try again later
    await setPending(null);
    await removePendingFiles(p);
  }

  /** Delete a pending download's installer and its staged copy. */
  async function removePendingFiles(p: Pending): Promise<void> {
    await fs.promises.rm(pendingFilePath(p), { force: true }).catch(() => {});
    if (p.stagedName) await removeStagedByName(p.stagedName, stagingContext()).catch(() => {});
  }

  let initDone: Promise<void> = Promise.resolve();
  function startInit(): void {
    initDone = (async () => {
      try { await primeLinuxInstallKind(); } catch { /* falls back to 'unknown' */ }
      try {
        facts = await computeInstallFacts({
          platform: process.platform, isPackaged: updatesPackaged(), execPath: process.execPath, env: process.env,
          linuxKind: linuxInstallKind(),
          canWrite: (p) => fs.promises.access(p, fs.constants.W_OK).then(() => true, () => false),
          // A real create-and-remove: permission bits lie on some mounts.
          probeFolderWritable: async (dir) => {
            const probe = path.join(dir, `.youcoded-write-probe-${process.pid}`);
            try { await fs.promises.writeFile(probe, ''); await fs.promises.rm(probe, { force: true }); return true; } catch { return false; }
          },
        });
      } catch (e) { console.warn('[update] could not work out install facts:', e); }
      // Before any helper starts: a dead one's go file must not count as this quit's.
      // Not in a test copy: these folders can hold the real app's waiting update.
      if (!isTestCopy()) await removeStaleGoFiles(stagingContext()).catch(() => {});
      if (autoInstallSupported) void loadAutoInstall();
      await loadPending().catch(() => {});
      await processAttempt().catch(() => {});
      await recordHighestInstalled(); // every launch counts as an install of this version
      notifyStatusChanged(); // `needs_password` / `install_refused` just became known
    })();
  }

  // ---- Download: the one owner ----

  function latestTarget() {
    const status = cachedUpdateStatus;
    if (!status || !status.update_available || !status.download_url) {
      throw new UpdateInstallError('url-rejected', 'no download URL available');
    }
    return { version: status.latest, tag: status.tag, manifestUrl: status.manifest_url, signatureUrl: status.signature_url, url: status.download_url };
  }

  /** Dev-only: the bundled dummy installer, standing in for a real download (never verified or staged). */
  async function fakeDownload(): Promise<UpdateDownloadResult> {
    // Copied into the cache so launch exercises the real file moves.
    const ext = process.platform === 'win32' ? '.exe'
             : process.platform === 'darwin' ? '.dmg'
             : '.AppImage';
    // getAppPath() is desktop/ in every dev build layout, unlike __dirname.
    const srcPath = path.join(app.getAppPath(), 'dev-assets', `fake-installer${ext}`);
    await fs.promises.mkdir(updateCacheDir, { recursive: true });
    const assetName = `YouCoded-fake-dev${ext}`;
    const dstPath = path.join(updateCacheDir, assetName);
    await fs.promises.copyFile(srcPath, dstPath);
    const bytesTotal = (await fs.promises.stat(dstPath)).size;
    const jobId = `dev-${Date.now()}`;
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('update:progress', { jobId, bytesReceived: bytesTotal, bytesTotal, percent: 100 });
    }
    // In memory only: it has no signed file, so it must never be written where a real start would read it back.
    pending = { version: getUpdateStatus().latest, tag: `v${getUpdateStatus().latest}`, manifestUrl: '', signatureUrl: '', assetName };
    pendingFileOk = true;
    notifyStatusChanged();
    return { jobId, filePath: dstPath, bytesTotal };
  }

  /** Stage a freshly verified file for the exit step. Never throws: a copy that cannot be staged is
   *  still a verified download, and Restart falls back to the interactive installer. */
  async function stageVerified(filePath: string, version: string, sha256: string | undefined): Promise<string | undefined> {
    try {
      if (facts?.installRefused) return undefined;
      if (process.platform === 'linux' && process.env.APPIMAGE && filePath.endsWith('.AppImage') && sha256) {
        return await stageAppImage({ filePath, runningAppImage: process.env.APPIMAGE, version, expectedSha256: sha256, hashFile: hashFileSha256 });
      }
      if (process.platform === 'darwin' && filePath.endsWith('.dmg')) {
        return await stageMacApp({ dmgPath: filePath, version, runningBundle: macBundleOf(process.execPath), needsPassword: !!facts?.needsPassword, run: runCommand });
      }
    } catch (e) {
      console.warn('[update] could not stage the verified update:', e);
    }
    return undefined;
  }

  /** Make this the pending release; the older file goes only now, after the newer verified. */
  async function adopt(next: Pending): Promise<void> {
    const old = pending;
    await setPending(next);
    // Same asset = the very file we just adopted: never delete it.
    if (old && old.assetName !== next.assetName) await fs.promises.rm(pendingFilePath(old), { force: true }).catch(() => {});
    if (old?.stagedName && old.stagedName !== next.stagedName) await removeStagedByName(old.stagedName, stagingContext()).catch(() => {});
  }

  async function downloadAndVerify(): Promise<UpdateDownloadResult> {
    // The sweep deletes every `.partial`, so wait for it.
    if (sweepRunning) await sweepRunning;
    await initDone;
    const gen = channelGen;
    if (devFakeUpdate) return fakeDownload();
    // An unpackaged build has nothing to install; do not download for a dev checkout.
    if (!updatesPackaged()) throw new UpdateInstallError('unsupported-platform', 'updates are not downloaded by an unpackaged build');
    // Also refuse here: the UI hides "Update now" only once `facts` is known.
    if (facts?.managedByOtherPackage) throw new UpdateInstallError('unsupported-platform', 'this copy of YouCoded is managed by another package (for example the AUR); update it with your package manager');
    const target = latestTarget();
    if (!target.tag || !target.manifestUrl || !target.signatureUrl) {
      brakedTag = target.tag ?? target.version;
      throw new UpdateInstallError('signature-invalid', 'this release has no signed file'); // the brake: not retried until the next check
    }
    const base = { version: target.version, tag: target.tag, manifestUrl: target.manifestUrl, signatureUrl: target.signatureUrl };

    // (1) Already have it, verified and staged.
    if (pending && pendingFileOk && pending.version === target.version && pending.tag === target.tag) {
      const filePath = pendingFilePath(pending);
      if (await fileExists(filePath)) {
        return { jobId: 'cached', filePath, bytesTotal: (await fs.promises.stat(filePath)).size };
      }
    }

    // (2) A file for this version is already on disk — verify it rather than download it again.
    let filePath: string | null = null;
    const cached = await findCachedDownload(updateCacheDir, target.version, process.platform);
    let jobId = 'cached';
    let verified: Awaited<ReturnType<typeof verifyAgainstRelease>> | null = null;
    if (cached) {
      const res = await verifyAgainstRelease(cached.filePath, target);
      if (res.code === null) { filePath = cached.filePath; verified = res; }
      else if (res.transient) throw new UpdateInstallError('unconfirmed', 'could not fetch the signed release file'); // keep the file; retry at the next check
      else await fs.promises.rm(cached.filePath, { force: true }).catch(() => {});
    }

    // (3) Download it, then (4) verify against THIS release's own signed file.
    if (!filePath) {
      const dl = await installer.startDownload(target.url);
      jobId = dl.jobId;
      const res = await verifyAgainstRelease(dl.filePath, target);
      if (res.code !== null) {
        // A file that fails its check is never kept; a failed fetch of the signed file is not that.
        if (!res.transient) await fs.promises.rm(dl.filePath, { force: true }).catch(() => {});
        if (res.code === 'signature-invalid') brakedTag = target.tag;
        throw new UpdateInstallError(res.code);
      }
      filePath = dl.filePath;
      verified = res;
    }

    // (5) Stage right after verify, record, tell the windows.
    const assetName = path.basename(filePath);
    // A file already staged for this very asset (loaded from pending.json) is reused, not copied again.
    const held = pending && pending.tag === target.tag && pending.assetName === assetName ? pending.stagedName : undefined;
    const heldPath = held ? stagedPathFor(held, stagingContext()) : null;
    const stagedName = held && heldPath && await fileExists(heldPath) ? held : await stageVerified(filePath, target.version, verified?.sha256);
    if (gen !== channelGen) {
      // The channel changed while this ran: what we fetched was picked for the other channel.
      await removePendingFiles({ ...base, assetName, ...(stagedName ? { stagedName } : {}) });
      throw new UpdateInstallError('network-failed', 'the update channel changed during the download');
    }
    await adopt({ ...base, assetName, ...(stagedName ? { stagedName } : {}) });
    return { jobId, filePath, bytesTotal: (await fs.promises.stat(filePath)).size };
  }

  /** Which release a job is for. A job for another tag (or another channel) is not "the same job". */
  function currentKey(): string {
    const st = devFakeUpdate ? getUpdateStatus() : cachedUpdateStatus;
    return `${channelGen}:${st?.tag ?? st?.latest ?? ''}`;
  }

  /** So a popup showing "Downloading…" lands in its error state instead of waiting forever. */
  function broadcastFailure(err: unknown) {
    const error: UpdateInstallErrorCode = err instanceof UpdateInstallError ? err.code : 'network-failed';
    const ev: UpdateProgressEvent = { jobId: installer.getActiveProgress?.()?.jobId ?? 'failed', bytesReceived: 0, bytesTotal: 0, percent: -1, failed: true, error };
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('update:progress', ev);
    }
  }

  /** The one download function. Callers for the same release share a promise; a newer release waits for
   *  the running job; no caller gets a file that stopped being latest. */
  function ensureDownloaded(reason: 'popup' | 'background' | 'switch-on'): Promise<UpdateDownloadResult> {
    const key = currentKey();
    const fresh = (run: Promise<UpdateDownloadResult>, startedFor: string) =>
      run.then((r) => (currentKey() === startedFor ? r : ensureDownloaded(reason)));
    if (inFlight && inFlightKey === key) return fresh(inFlight, key);
    if (inFlight) return inFlight.then(() => undefined, () => undefined).then(() => ensureDownloaded(reason));
    const run = downloadAndVerify();
    inFlight = run;
    inFlightKey = key;
    const clear = () => { if (inFlight === run) inFlight = null; void sweepIfDue(); };
    run.then(clear, clear);
    const version = cachedUpdateStatus?.latest;
    run.then((r) => { if (r.jobId !== 'cached') updateLog.note('download ready', { version }); }, () => {}); // benign: the next line reports the failure
    run.catch((e) => { updateLog.warn('download failed', { version, code: e instanceof UpdateInstallError ? e.code : 'network-failed' }); broadcastFailure(e); });
    return fresh(run, key);
  }

  /** The background trigger: after each successful check, on switch-on. Resolves quietly when the rules say no. */
  async function runBackground(reason: 'check' | 'switch-on'): Promise<void> {
    try {
      await initDone;
      if (!autoInstallEnabled()) return;                       // switch off => nothing downloads
      if (!devFakeUpdate && !updatesPackaged()) return;           // nothing to install
      if (reason !== 'switch-on' && (!backgroundArmed || suppressed)) return;
      if (facts?.noBackgroundDownload) return;                 // read-only AppImage folder: nowhere to stage
      const status = devFakeUpdate ? getUpdateStatus() : cachedUpdateStatus;
      if (!status?.update_available) return;
      if (pending && pendingFileOk && pending.version === status.latest) return;
      if (!devFakeUpdate && brakedTag && brakedTag === status.tag) return;
      if (reason === 'switch-on') suppressed = false;
      // Back off repeating failures (~180 MB each). The person's own actions are never held back.
      if (reason === 'check' && backoff && backoff.tag === (status.tag ?? status.latest) && Date.now() < backoff.until) return;
      await ensureDownloaded('background');
      backoff = null;
    } catch (e) {
      console.warn('[update] background download did not finish:', e instanceof Error ? e.message : e);
      const st = devFakeUpdate ? getUpdateStatus() : cachedUpdateStatus;
      const tag = st?.tag ?? st?.latest ?? '';
      // While backed off, this is the same job reported twice: do not double the wait.
      if (backoff && backoff.tag === tag && Date.now() < backoff.until) return;
      const count = (backoff && backoff.tag === tag ? backoff.count : 0) + 1;
      // 1 h, 2 h, 4 h … capped at 24 h
      backoff = { tag, count, until: Date.now() + Math.min(24 * 3_600_000, 3_600_000 * 2 ** (count - 1)) };
    }
  }

  /** The first window is up: start the 60 s clock for the first background run. */
  function onFirstWindowReady(): void {
    if (armTimer || backgroundArmed) return;
    armTimer = setTimeout(() => {
      backgroundArmed = true; armTimer = null;
      // tracked in afterCheck too, so a caller can wait for the first background run to end
      afterCheck = Promise.all([verifyLoadedPending().catch(() => {}), runBackground('check')]).then(() => undefined);
    }, FIRST_BACKGROUND_DELAY_MS);
    armTimer.unref?.();
  }

  /** First sweep: after a successful check (only then is "latest" known), never during a download. */
  let sweepRunning: Promise<void> | null = null;
  function sweepIfDue(): Promise<void> {
    if (sweptOnce || !checkedOnce || inFlight) return Promise.resolve();
    sweptOnce = true;
    const run = sweepNow();
    sweepRunning = run;
    return run.finally(() => { if (sweepRunning === run) sweepRunning = null; });
  }
  async function sweepNow(): Promise<void> {
    const keep = new Set<string>(RESERVED_CACHE_FILES);
    if (pending) keep.add(pending.assetName);
    try { if (cachedUpdateStatus?.download_url) keep.add(deriveDownloadFilename(cachedUpdateStatus.download_url, process.platform)); } catch { /* not an installer url */ }
    await cleanupStaleDownloads(updateCacheDir, keep).catch(() => {});
    if (!isTestCopy()) await sweepStaging(stagingContext(), new Set(pending?.stagedName ? [pending.stagedName] : [])).catch(() => {});
  }

  /** Everything that follows a SUCCESSFUL release check. */
  async function onCheckSucceeded(): Promise<void> {
    suppressed = false;       // a Cancel lasts until the next check
    brakedTag = null;         // so does "this release has no signed file"
    await refreshAutoInstall(); // the dev instance and the installed app share config.json
    await initDone;
    await revalidatePending();
    checkedOnce = true;
    if (backgroundArmed) await verifyLoadedPending().catch(() => {});
    await sweepIfDue();
    await runBackground('check');
  }

  /** Popup open: a finished file, a job still running, or nothing. */
  async function getCachedDownload(version: string): Promise<UpdateCachedDownloadResult | null> {
    if (inFlight) {
      const progress = installer.getActiveProgress?.();
      return { downloading: { percent: progress?.percent ?? -1, jobId: progress?.jobId ?? null } };
    }
    await initDone;
    if (pending && pendingFileOk && pending.version === version) {
      const filePath = pendingFilePath(pending);
      if (await fileExists(filePath)) {
        refreshBrake(); // the popup is showing Ready: have a fresh "not pulled" answer waiting for the click or the quit
        return { filePath, version };
      }
    }
    return findCachedDownload(updateCacheDir, version, process.platform);
  }

  // ===========================================================================
  // Installing: attempt record, brake, prepare, restart pieces
  // ===========================================================================

  const attemptPath = path.join(updateCacheDir, 'attempt.json');
  /** The last install attempt, as of this launch: how many times THIS version failed to install. */
  let attempt: { version: string; failures: number } | null = null;
  const BRAKE_TTL_MS = 10 * 60_000;     // how long a "not pulled" answer is good
  const BRAKE_FETCH_CAP_MS = 5_000;     // one fetch never waits longer than this
  const QUIT_BRAKE_WAIT_MS = 3_000;     // a quit waits at most this for the brake
  const MAX_FAILED_ATTEMPTS = 2;        // after two, quits stop installing that version (Restart still tries)
  type BrakeResult = 'ok' | 'pulled' | 'unconfirmed';
  let brakeCache: { key: string; at: number; signed: { ok: true } & SignedBytes } | null = null;
  let brakeFlight: { key: string; promise: Promise<BrakeResult> } | null = null;
  let preparedPlan: ExitPlan | null = null;
  const hashedOk = new Map<string, number>(); // path+size+mtime+release → when it last matched its signed hash
  /** Staged name for which a root Mac helper is already waiting (so a second Restart does not ask again). */
  let rootHelperFor: string | null = null;
  let userHelperFor: string | null = null;

  function failuresFor(version: string): number { return attempt?.version === version ? attempt.failures : 0; }

  /** Startup: did the last install attempt work? Running version >= attempted => yes (clean up). Else count a failure. */
  async function processAttempt(): Promise<void> {
    const a = await readAttempt(attemptPath);
    if (!a) return;
    if (compareVersions(app.getVersion(), a.version) >= 0) {
      await fs.promises.rm(attemptPath, { force: true }).catch(() => {});
      const left = await findCachedDownload(updateCacheDir, a.version, process.platform);
      if (left) await fs.promises.rm(left.filePath, { force: true }).catch(() => {});
      return;
    }
    // `seen`: count a failure once, on the first launch after the attempt.
    const failures = a.seen ? a.failures : a.failures + 1;
    if (!a.seen) {
      console.warn(`[update] install of ${a.version} did not complete (failure ${failures})`);
      updateLog.warn('last install did not complete', { version: a.version, current: app.getVersion(), failures });
      await fs.promises.writeFile(attemptPath, JSON.stringify({ version: a.version, at: a.at, failures, seen: true })).catch(() => {});
    }
    attempt = { version: a.version, failures };
  }

  /** Which instant exit step this machine uses for the pending update, or null when none fits. */
  function exitInstallKind(p: Pending): 'win' | 'appimage' | 'mac-user' | 'mac-root' | null {
    if (!facts || facts.installRefused || !updatesPackaged()) return null;
    if (process.platform === 'win32') return facts.needsPassword ? null : 'win'; // per-machine = interactive installer
    if (process.platform === 'darwin') return p.stagedName ? (facts.needsPassword ? 'mac-root' : 'mac-user') : null;
    if (process.platform === 'linux') return process.env.APPIMAGE && p.stagedName ? 'appimage' : null;
    return null;
  }

  /** Sync and memory-only (the quit path never reads a file): may a person's plain quit install the update? */
  function quitInstallEligible(): boolean { return autoInstallEnabled() && quitInstallPossible(); }
  /** quitInstallEligible without the switch: staged, not refused, under the failure limit, latest. */
  function quitInstallPossible(): boolean {
    if (devFakeUpdate) return false;
    const p = pending;
    if (!p || !pendingFileOk || cachedUpdateStatus?.latest !== p.version) return false;
    if (failuresFor(p.version) >= MAX_FAILED_ATTEMPTS) return false;
    const kind = exitInstallKind(p);
    return kind === 'win' || kind === 'appimage' || kind === 'mac-user'; // a password is only ever asked for by Restart
  }

  function brakeKey(p: Pending): string { return [p.tag, p.manifestUrl, p.signatureUrl, p.assetName].join('|'); }

  /** The brake: is the pending release's signed file still published? Cached 10 min. */
  function runBrake(p: Pending): Promise<BrakeResult> {
    const key = brakeKey(p);
    if (brakeCache && brakeCache.key === key && Date.now() - brakeCache.at <= BRAKE_TTL_MS) return Promise.resolve('ok');
    if (brakeFlight && brakeFlight.key === key) return brakeFlight.promise;
    const promise = (async (): Promise<BrakeResult> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const capped = new Promise<{ ok: false; pulled: false }>((resolve) => { timer = setTimeout(() => resolve({ ok: false, pulled: false }), BRAKE_FETCH_CAP_MS); });
      const got = await Promise.race([fetchSigned(p), capped]).finally(() => { if (timer) clearTimeout(timer); });
      if (got.ok) { brakeCache = { key, at: Date.now(), signed: got }; return 'ok'; }
      if (got.pulled) {
        // 404 on the final hop: the release was pulled. Delete what we hold; never install it.
        brakeCache = null;
        if (pending === p) await setPending(null);
        await removePendingFiles(p);
        return 'pulled';
      }
      return 'unconfirmed'; // 403 / 500 / timeout / offline: no install this time, keep the file
    })();
    const entry = { key, promise };
    brakeFlight = entry;
    void promise.then(() => {}, () => {}).then(() => { if (brakeFlight === entry) brakeFlight = null; });
    return promise;
  }

  /** Background refresh of the brake answer. */
  function refreshBrake(): void {
    const p = pending;
    if (!p || !pendingFileOk || devFakeUpdate || !updatesPackaged()) return;
    void runBrake(p).catch(() => {});
  }

  /** Re-hash the EXACT file the exit step will use against the brake's signed file. */
  async function rehash(p: Pending, target: string): Promise<boolean> {
    const signed = brakeCache && brakeCache.key === brakeKey(p) ? brakeCache.signed : null;
    if (!signed) return false;
    // Remembered (same path, size, mtime, signed answer): re-hashing 150-180 MB inside the 6 s teardown
    // window runs out of time.
    const st = await fs.promises.stat(target).catch(() => null);
    const tag = st ? `${brakeKey(p)}|${target}|${st.size}|${st.mtimeMs}` : '';
    const seen = tag ? hashedOk.get(tag) : undefined;
    if (seen !== undefined && Date.now() - seen <= BRAKE_TTL_MS) return true;
    const res = await verifyAgainstRelease(target, p, { signed, fileName: p.assetName });
    if (res.code === null) { if (tag) hashedOk.set(tag, Date.now()); return true; }
    if (!res.transient && pending === p) { await setPending(null); await removePendingFiles(p); } // a file that fails its check is never kept
    return false;
  }

  function startMacUserHelper(p: Pending): void {
    const staged = stagedPathOf(p)!;
    if (userHelperFor === p.stagedName) return;
    userHelperFor = p.stagedName ?? null;
    // Detached + unref: it outlives us, waits for our pid to go, then looks for the go file.
    const child = spawn('/bin/sh', macHelperArgv({ pid: process.pid, oldBundle: macBundleOf(process.execPath), staged, mode: 'user', uid: process.getuid?.() ?? 0 }), { detached: true, stdio: 'ignore' });
    child.on('error', (e) => console.warn('[update] could not start the swap helper:', e));
    child.unref();
  }

  async function buildPlan(p: Pending, kind: NonNullable<ReturnType<typeof exitInstallKind>>, startHelper = true): Promise<ExitPlan | null> {
    if (kind === 'win') {
      const installer = pendingFilePath(p);
      return await rehash(p, installer) ? { kind: 'win-nsis', version: p.version, installer } : null;
    }
    const staged = stagedPathOf(p);
    if (!staged || !(await fileExists(staged))) return null;
    if (kind === 'appimage') {
      const target = process.env.APPIMAGE;
      return target && await rehash(p, staged) ? { kind: 'appimage', version: p.version, staged, target } : null;
    }
    // Mac: the signed disk image is re-hashed (the staged bundle was signature-checked when it was staged).
    if (!(await rehash(p, pendingFilePath(p)))) return null;
    if (kind === 'mac-root' && rootHelperFor !== p.stagedName) return null; // the password box was never answered
    if (kind === 'mac-user' && startHelper) startMacUserHelper(p);
    return { kind: 'mac-go', version: p.version, goFile: macGoPaths(staged).goFile };
  }

  /**
   * runShutdown's prepare step (in parallel with teardown): brake + re-hash, leaving a ready-to-spawn plan in
   * memory — or nothing. The quit waits at most 3 s for the brake; no answer => no install this quit.
   */
  async function prepareExit(action: 'install' | 'install-relaunch', systemShutdown: () => boolean = () => false): Promise<void> {
    // Teardown waits at most 6 s, so give up at 5 s rather than race it.
    let cap: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      prepareExitNow(action, systemShutdown),
      new Promise<void>((resolve) => { cap = setTimeout(resolve, PREPARE_CAP_MS); }),
    ]).finally(() => { if (cap) clearTimeout(cap); });
  }
  const PREPARE_CAP_MS = 5_000;
  async function prepareExitNow(action: 'install' | 'install-relaunch', systemShutdown: () => boolean): Promise<void> {
    preparedPlan = null;
    const p = pending;
    // Vetoed here AND at the exit hook: an installer racing OS shutdown can half-write the app.
    if (!p || !pendingFileOk || devFakeUpdate || systemShutdown()) return;
    if (action === 'install' && !quitInstallEligible()) return;
    const kind = exitInstallKind(p);
    if (!kind) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const verdict = await Promise.race([
      runBrake(p),
      new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), QUIT_BRAKE_WAIT_MS); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    if (verdict !== 'ok' || pending !== p) return;
    const plan = await buildPlan(p, kind);
    if (plan && pending === p && !systemShutdown()) preparedPlan = plan;
  }

  /** The exit hook (will-quit AND the watchdog's exit): instant, synchronous, nothing awaited. */
  function runExitInstall(relaunch: boolean, appRelaunch: () => void, systemShutdown = false): void {
    const plan = preparedPlan;
    preparedPlan = null;
    if (systemShutdown) return; // the OS is shutting down: install nothing and reopen nothing
    // Restart with no plan still relaunches: better the old version than vanishing.
    if (!plan) { if (relaunch) appRelaunch(); return; }
    updateLog.note('installing on quit', { version: plan.version });
    runExitPlan(plan, relaunch, { attemptPath, failures: failuresFor(plan.version), relaunch: appRelaunch, warn: (m, d) => console.warn('[update]', m, d) });
  }

  /**
   * Before Restart quits: prepareExit's checks with nothing started, so a failure shows in the popup instead of
   * silently reopening the old version. Also warms the brake and hash memory.
   */
  async function confirmInstallReady(): Promise<void> {
    const p = pending;
    if (!p || !pendingFileOk) throw new UpdateInstallError('spawn-failed', 'the downloaded update is no longer there');
    const kind = exitInstallKind(p);
    if (!kind) return; // the interactive installer verifies for itself
    const verdict = await runBrake(p);
    if (verdict === 'pulled') throw new UpdateInstallError('signature-invalid', 'this release was withdrawn');
    if (verdict !== 'ok') throw new UpdateInstallError('unconfirmed', 'could not confirm this release is still current');
    if (!(await buildPlan(p, kind, false))) throw new UpdateInstallError('spawn-failed', 'the update could not be prepared for installing');
  }

  // ---- Restart to update: the pieces update-restart.ts calls ----

  type RestartKind =
    | { kind: 'none' }                               // the release was pulled / superseded: the popup refreshes
    | { kind: 'interactive' }                        // today's installer path (Windows per-machine, refused, nothing staged)
    | { kind: 'linux-package' }                      // pkexec, then relaunch
    | { kind: 'exit-install'; macPassword: boolean }; // quit, install at exit, reopen

  /** The staged copy exists and the installer it came from still matches its signed hash; re-stages when it is gone. */
  async function ensureStaged(p: Pending): Promise<boolean> {
    const signed = brakeCache && brakeCache.key === brakeKey(p) ? brakeCache.signed : null;
    if (!signed) return false;
    const file = pendingFilePath(p);
    const res = await verifyAgainstRelease(file, p, { signed, fileName: p.assetName });
    if (res.code !== null) {
      if (!res.transient && pending === p) { await setPending(null); await removePendingFiles(p); }
      return false;
    }
    const staged = stagedPathOf(p);
    if (staged && await fileExists(staged)) return true;
    const name = await stageVerified(file, p.version, res.sha256);
    if (!name || pending !== p) return false;
    await setPending({ ...p, stagedName: name });
    return true;
  }

  async function planRestart(): Promise<RestartKind> {
    await initDone;
    const p = pending;
    if (devFakeUpdate || !p || !pendingFileOk || !updatesPackaged()) return { kind: 'interactive' };
    // Fresh check so an older release is not installed. Slow or failed does not block (the brake does).
    lastReleaseCheck = 0;
    await Promise.race([fetchLatestRelease(), new Promise<void>((r) => { const t = setTimeout(r, 4_000); t.unref?.(); })]);
    if (cachedUpdateStatus && cachedUpdateStatus.latest !== p.version && compareVersions(cachedUpdateStatus.latest, p.version) > 0) {
      notifyStatusChanged();
      return { kind: 'none' };
    }
    if (pending !== p) return { kind: 'none' };
    const verdict = await runBrake(p);
    if (verdict === 'pulled') return { kind: 'none' };
    if (verdict === 'unconfirmed') throw new UpdateInstallError('unconfirmed', 'could not confirm this release is still current');
    if (facts?.installRefused) return { kind: 'interactive' };
    if (process.platform === 'linux' && facts?.needsPassword) return { kind: 'linux-package' };
    const exitKind = exitInstallKind(p);
    if (!exitKind) return { kind: 'interactive' };
    // The disk image / installer must still match its signed hash before a password is asked for.
    if (exitKind === 'win') { if (!(await rehash(p, pendingFilePath(p)))) return { kind: 'none' }; }
    // A password Mac stages in $TMPDIR, which the system clears: re-stage now, or use the disk image, before
    // asking for a password.
    else if (!(await ensureStaged(p))) return { kind: 'interactive' };
    // (the AppImage's staged copy is hashed here too, so the quit-time prepare finds it already checked)
    if (exitKind === 'appimage' && !(await rehash(p, stagedPathOf(p)!))) return { kind: 'interactive' };
    return { kind: 'exit-install', macPassword: exitKind === 'mac-root' };
  }

  /** The one Mac password box: starts the root helper (waits for our exit + the go file). */
  async function startMacRootHelper(): Promise<'started' | 'cancelled' | 'failed'> {
    const p = pending;
    if (!p || !p.stagedName) return 'failed';
    if (rootHelperFor === p.stagedName) return 'started'; // a held Restart already did this
    const staged = stagedPathOf(p)!;
    const bundle = macBundleOf(process.execPath);
    // Full path: what this prints is the rule the administrator's helper accepts the new app by.
    const req = await runCommand('/usr/bin/codesign', ['-d', '-r-', bundle]);
    const requirement = parseDesignatedRequirement(req.stdout + '\n' + req.stderr);
    if (!requirement) return 'failed';
    // Ten minutes: this waits on a person typing a password.
    const res = await runWithTimeout('/usr/bin/osascript', macRootStartArgs({ pid: process.pid, oldBundle: bundle, staged, mode: 'root', requirement, uid: process.getuid?.() ?? 0 }), 10 * 60_000);
    if (res.code === 0) { rootHelperFor = p.stagedName; return 'started'; }
    return /-128|cancel/i.test(res.stderr) ? 'cancelled' : 'failed';
  }

  /** Password cancelled or failed: open the disk image as today (the app keeps running). */
  async function openDiskImage(): Promise<void> {
    const p = pending;
    if (p) await runCommand('open', [pendingFilePath(p)]).catch(() => {});
  }

  /** The interactive installer. Never schedules the quit. */
  async function launchInteractive(): Promise<UpdateLaunchResult> {
    const dl = await ensureDownloaded('popup');
    return launch({ jobId: dl.jobId, filePath: dl.filePath }, false);
  }


  startInit();

  return { getUpdateStatus, fetchLatestRelease, betaChannelState, setBetaChannel, getAutoInstall, setAutoInstall, refreshAutoInstall, autoInstallEnabled, download, cancel, launch, getCachedDownload, onFirstWindowReady, onStatusChange, fetchUrlToBuffer, afterCheckDone: () => afterCheck,
    forTests: { rehash: (target: string) => (pending ? rehash(pending, target) : Promise.resolve(false)) },
    quitInstallEligible, prepareExit, confirmInstallReady, releaseLaunch, runExitInstall, refreshBrake, planRestart, startMacRootHelper, openDiskImage, launchInteractive };
}

export type UpdateService = ReturnType<typeof createUpdateService>;
let service: UpdateService | null = null;
/** The service if something already built it (the quit path must not construct one just to ask). */
export function peekUpdateService(): UpdateService | null { return service; }
/** The one update service, built on first use. */
export function getUpdateService(): UpdateService {
  if (!service) service = createUpdateService();
  return service;
}
