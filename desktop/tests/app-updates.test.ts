// App updates, end to end through the real update service: the release check, the "install automatically"
// switch, background and popup downloads, and installing at quit or Restart. Only the edges are faked
// (Electron, the network, the installer engine, the platform helpers); every rule in update-service.ts runs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { LaunchInstallerDeps } from '../src/main/update-installer';
import type { UpdateLaunchResult } from '../src/shared/update-install-types';

const mocks = vi.hoisted(() => ({
  launch: vi.fn(), verify: vi.fn(), quit: vi.fn(), relaunch: vi.fn(), send: vi.fn(),
  deps: null as LaunchInstallerDeps | null, savedAutoInstall: true, packaged: true, readGate: null as Promise<void> | null, readValue: true, readFails: false,
  userData: '/unused', installer: {} as Record<string, unknown>, httpStatus: 200, setBeta: vi.fn(),
  release: null as null | Record<string, unknown>,
  log: vi.fn(),
  kind: 'deb' as string, reads: 0, cleanupGate: null as Promise<void> | null, cleanupCalls: 0, stageAppImage: vi.fn(), stageMacApp: vi.fn(), spawn: vi.fn(), httpHang: false,
}));
/** An UpdateInstallError from the same module instance the service under test loads (modules are reset between tests). */
const installError = async (code: string, message: string) => new ((await import('../src/main/update-installer')).UpdateInstallError)(code as never, message);
vi.mock('electron', () => ({
  app: { get isPackaged() { return mocks.packaged; }, getVersion: () => '1.0.0', getPath: () => mocks.userData, getAppPath: () => '/unused', quit: mocks.quit, relaunch: mocks.relaunch },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mocks.send } }] },
  shell: { openExternal: vi.fn() },
}));
vi.mock('../src/main/update-installer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/update-installer')>();
  return { ...actual, cleanupStaleDownloads: async (...a: Parameters<typeof actual.cleanupStaleDownloads>) => { mocks.cleanupCalls++; if (mocks.cleanupGate) await mocks.cleanupGate; return actual.cleanupStaleDownloads(...a); }, createUpdateInstaller: () => mocks.installer, makeLaunchInstaller: (deps: LaunchInstallerDeps) => { mocks.deps = deps; return mocks.launch; } };
});
vi.mock('../src/main/update-manifest-verify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/update-manifest-verify')>();
  return { ...actual, verifyDownloadedUpdate: mocks.verify };
});
vi.mock('../src/main/update-settings', () => ({ UpdateSettings: class {
  resolve() { return false; }
  async readAsync() {
    const gate = mocks.readGate;
    const value = mocks.savedAutoInstall;
    mocks.reads++;
    if (mocks.readFails) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    if (gate) await gate; // a test can hold the read open
    return { betaChannel: null, autoInstall: gate ? mocks.readValue : value };
  }
  read() { return { betaChannel: null, autoInstall: true }; }
  async setBetaChannel(v: unknown) { mocks.setBeta(v); }
  async setAutoInstall(v: unknown) { if (typeof v !== 'boolean') throw new TypeError('bad'); mocks.savedAutoInstall = v; }
} }));
vi.mock('../src/main/logger', () => ({ log: mocks.log }));
vi.mock('../src/main/native-home', () => ({ NativeHome: class {} }));
vi.mock('../src/main/linux-install-kind', () => ({ linuxInstallKind: () => mocks.kind, primeLinuxInstallKind: async () => {} }));
vi.mock('../src/main/update-staging', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/update-staging')>();
  return { ...actual, stageAppImage: mocks.stageAppImage, stageMacApp: mocks.stageMacApp };
});
vi.mock('../src/main/update-release-status', () => ({
  readReleaseStatus: () => mocks.release,
}));
vi.mock('child_process', async (importOriginal) => ({ ...(await importOriginal<typeof import('child_process')>()), spawn: mocks.spawn }));
vi.mock('https', () => ({ default: { get: (_url: string, _opts: unknown, callback: (response: unknown) => void) => {
  const request = new EventEmitter();
  if (mocks.httpHang) return request; // never answers: a network that went away
  const response = Object.assign(new EventEmitter(), { statusCode: mocks.httpStatus, resume: () => {} });
  queueMicrotask(() => { callback(response); response.emit('data', Buffer.from('{}')); response.emit('end'); });
  return request;
} } }));

describe('app updates', () => {
  const realPlatform = process.platform; const realExec = process.execPath;
  const setPlatform = (p: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: p, configurable: true });
  let userData: string; let cacheDir: string; let appsDir: string; let ext: string;
  let gate: Promise<void> | null;
  let started: ReturnType<typeof vi.fn>;
  const asset = (v = '2.0.0') => `YouCoded-${v}.${ext}`;
  const release = (v: string) => ({ manifest_url: 'https://github.com/manifest', signature_url: 'https://github.com/signature', tag: `v${v}`, latest: v, update_available: true, download_url: `https://github.com/itsdestin/youcoded/releases/download/v${v}/${asset(v)}` });
  const inCache = (name: string) => path.join(cacheDir, name);
  const pendingFile = () => inCache('pending.json');
  const attemptFile = () => inCache('attempt.json');
  const stagedApp = () => path.join(appsDir, '.YouCoded-update-2.0.0.app');
  const stagedImage = () => path.join(appsDir, '.YouCoded-update-2.0.0.AppImage');
  const hold = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return [p, open] as const; };

  /** Pretend to be this platform and install kind; the service's asset and release names follow. */
  function setup(platform: 'win32' | 'linux' | 'darwin', kind = 'deb') {
    setPlatform(platform);
    ext = { win32: 'exe', darwin: 'dmg', linux: kind === 'appimage' ? 'AppImage' : 'deb' }[platform];
    mocks.kind = kind; mocks.release = release('2.0.0');
    if (kind === 'appimage') {
      process.env.APPIMAGE = path.join(appsDir, 'YouCoded.AppImage'); fs.writeFileSync(process.env.APPIMAGE, 'old');
      mocks.verify.mockResolvedValue({ assets: [{ name: asset(), sha256: 'abc' }] }); // staging needs the signed hash
    }
    if (platform === 'darwin') {
      const bundle = path.join(appsDir, 'YouCoded.app'); fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
      Object.defineProperty(process, 'execPath', { value: path.join(bundle, 'Contents', 'MacOS', 'YouCoded'), configurable: true });
    }
  }

  beforeEach(() => {
    vi.resetModules(); vi.clearAllMocks();
    for (const m of [mocks.launch, mocks.verify, mocks.stageAppImage, mocks.stageMacApp, mocks.spawn]) m.mockReset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'app-updates-'));
    cacheDir = path.join(userData, 'update-cache'); appsDir = path.join(userData, 'apps'); fs.mkdirSync(appsDir);
    Object.assign(mocks, { userData, packaged: true, savedAutoInstall: true, readGate: null, readValue: true, readFails: false, httpStatus: 200, httpHang: false, cleanupGate: null, cleanupCalls: 0, reads: 0 });
    mocks.verify.mockResolvedValue({ assets: [] });
    mocks.spawn.mockImplementation(() => ({ on: vi.fn(), unref: vi.fn() }));
    gate = null;
    // A download engine that writes the file it is asked for, optionally held open by `gate`.
    started = vi.fn(async (url: string) => {
      if (gate) await gate;
      fs.mkdirSync(cacheDir, { recursive: true });
      const filePath = inCache(url.split('/').pop()!);
      fs.writeFileSync(filePath, 'installer');
      return { jobId: `job-${started.mock.calls.length}`, filePath, bytesTotal: 9 };
    });
    mocks.installer = { startDownload: started, cancelDownload: vi.fn(), getActiveProgress: () => ({ jobId: 'job-1', percent: 42 }) };
    mocks.stageAppImage.mockImplementation(async () => { fs.writeFileSync(stagedImage(), 'new'); return '.YouCoded-update-2.0.0.AppImage'; });
    mocks.stageMacApp.mockImplementation(async () => { fs.mkdirSync(stagedApp()); return '.YouCoded-update-2.0.0.app'; });
    setup('linux', 'deb');
  });
  afterEach(() => {
    vi.useRealTimers(); setPlatform(realPlatform);
    Object.defineProperty(process, 'execPath', { value: realExec, configurable: true });
    for (const k of ['APPIMAGE', 'ProgramFiles', 'YOUCODED_HEADLESS_PORT', 'YOUCODED_DEV_FAKE_UPDATE', 'YOUCODED_HOST_OS']) delete process.env[k];
    mocks.kind = 'deb';
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const load = async () => (await import('../src/main/update-service')).getUpdateService();
  type Service = Awaited<ReturnType<typeof load>>;
  /** Start the app again (the old service forgotten); `wipe` also empties the cache folder. */
  const reboot = (wipe = true) => {
    vi.resetModules();
    // WHY: a test's earlier half may have left the network broken, the switch off or the signed check failing
    Object.assign(mocks, { httpStatus: 200, httpHang: false, savedAutoInstall: true });
    mocks.verify.mockReset(); mocks.verify.mockResolvedValue({ assets: ext === 'AppImage' ? [{ name: asset(), sha256: 'abc' }] : [] });
    if (wipe) fs.rmSync(cacheDir, { recursive: true, force: true });
  };
  /** 60 s after the first window: the background clock has started. */
  const armed = async (s: Service) => { s.onFirstWindowReady(); await vi.advanceTimersByTimeAsync(60_000); };
  const check = async (s: Service) => { await s.fetchLatestRelease(); await s.afterCheckDone(); };
  /** Downloaded and ready: the 60 s clock, a check, the background download. */
  async function ready(s: Service) {
    await armed(s); await check(s);
    await vi.waitFor(() => expect(s.getUpdateStatus().downloaded).toBe(true));
  }
  const readyService = async (platform: 'win32' | 'linux' | 'darwin', kind?: string) => { setup(platform, kind); const s = await load(); await ready(s); return s; };
  const writePending = (extra: Record<string, unknown> = {}) => {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(pendingFile(), JSON.stringify({ version: '2.0.0', tag: 'v2.0.0', manifestUrl: 'https://github.com/manifest', signatureUrl: 'https://github.com/signature', assetName: asset(), ...extra }));
  };
  const writeOld = (name: string, hours = 72) => {
    fs.mkdirSync(cacheDir, { recursive: true });
    const t = Date.now() / 1000 - hours * 3600; fs.writeFileSync(inCache(name), 'x'); fs.utimesSync(inCache(name), t, t);
  };

  // "Get beta builds": an iPhone app is updated by Apple alone, so its backend says it has no channel and the row hides.
  it('reports no beta channel on an iPhone, and the saved setting everywhere else', async () => {
    process.env.YOUCODED_HOST_OS = 'ios';
    const phone = await load();
    expect(phone.betaChannelState()).toEqual({ betaChannel: null, effective: false, unsupported: true });
    reboot(false);
    process.env.YOUCODED_HOST_OS = 'android';
    const android = await load();
    expect(android.betaChannelState()).toEqual({ betaChannel: null, effective: false });
  });

  describe('launching the installer by hand', () => {
    const input = { jobId: 'one', filePath: '/unused/package.deb' };
    const service = async () => { const s = await load(); await s.fetchLatestRelease(); return s; };

    it('allows one install at a time, quits only after a good one, and lets go on a restart-takeover', async () => {
      const [verifying, verified] = hold();
      mocks.verify.mockImplementationOnce(() => verifying);
      mocks.launch.mockResolvedValue({ success: true, quitPending: true });
      const s = await service();
      const first = s.launch(input);
      await vi.waitFor(() => expect(mocks.verify).toHaveBeenCalledTimes(1));
      expect(await s.launch({ ...input, jobId: 'two' })).toMatchObject({ success: false, error: 'busy' });
      expect(mocks.verify).toHaveBeenCalledTimes(1);
      verified();
      expect(await first).toMatchObject({ success: true, quitPending: true });
      expect(await s.launch(input)).toMatchObject({ error: 'busy' }); // still owned through the quit grace period
      await vi.advanceTimersByTimeAsync(500);
      expect(mocks.quit).toHaveBeenCalledTimes(1);
      // The quit launch() schedules is marked internal, so it can never quit-install.
      expect((await import('../src/main/internal-quit')).takeInternalQuit()).toBe(true);
      s.releaseLaunch(); // a shutdown took over: later Restarts must not answer "busy"
      expect(await s.launch({ ...input, jobId: 'c' }, false)).toMatchObject({ success: true });
    });

    it('an install that timed out keeps the lock until the late answer: success quits, failure frees it', async () => {
      mocks.launch.mockResolvedValueOnce({ success: false, error: 'install-timeout' });
      const s = await service();
      expect(await s.launch(input)).toMatchObject({ error: 'install-timeout' });
      expect(await s.launch({ ...input, jobId: 'two' })).toMatchObject({ error: 'busy' });
      const event = { jobId: 'one', phase: 'restarting' as const, output: 'Done' };
      mocks.deps!.onInstallProgress!(event);
      expect(mocks.send).toHaveBeenCalledWith('update:install-progress', event);
      mocks.deps!.onLateInstallResult!({ success: true, quitPending: true });
      await vi.advanceTimersByTimeAsync(500);
      expect(mocks.quit).toHaveBeenCalledTimes(1);

      reboot(); mocks.quit.mockClear();
      const failure: UpdateLaunchResult = { success: false, error: 'install-failed', output: 'refused' };
      mocks.launch.mockReset(); mocks.launch.mockResolvedValueOnce({ success: false, error: 'install-timeout' }).mockResolvedValue(failure);
      const t = await service();
      await t.launch(input);
      mocks.deps!.onLateInstallResult!(failure);
      expect(await t.launch({ ...input, jobId: 'two' })).toEqual(failure);
      expect(await t.launch(input)).toEqual(failure); // a real failure frees the lock again, not just a late one
      expect(mocks.quit).not.toHaveBeenCalled();
    });
  });

  describe('launching after the signed-file check could not complete', () => {
    // Runs one launch of a real file with the signed-file fetch answering `status` (or the hash check failing) and says whether the file survived.
    async function run(status: number, hashMismatch = false) {
      if (hashMismatch) mocks.verify.mockRejectedValue(await installError('verify-failed', 'sha256 mismatch'));
      const file = inCache('package.deb');
      fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(file, 'x');
      const s = await load();
      await s.fetchLatestRelease();
      mocks.httpStatus = status;
      const result = await s.launch({ jobId: 'one', filePath: file });
      return { result, kept: fs.existsSync(file) };
    }

    it('keeps the downloaded installer when the signed file could not be fetched, but deletes it on a real hash mismatch', async () => {
      const transient = await run(500);
      expect(transient.result).toMatchObject({ success: false, error: 'unconfirmed' });
      expect(transient.kept).toBe(true); // a flaky network must not cost the person a finished download
      reboot();
      const mismatch = await run(200, true);
      expect(mismatch.result).toMatchObject({ success: false, error: 'verify-failed' });
      expect(mismatch.kept).toBe(false);
    });

    it('hands the installer the fingerprint the signed release names for this file', async () => {
      const sha256 = 'b'.repeat(64);
      mocks.verify.mockResolvedValue({ assets: [{ name: 'package.deb', sha256 }] });
      mocks.launch.mockResolvedValue({ success: true, quitPending: false });
      const { kept } = await run(200);
      expect(mocks.launch).toHaveBeenCalledWith(expect.objectContaining({ sha256 }));
      expect(kept).toBe(true);
    });

    it('deletes the file when the installer finds it changed after the check', async () => {
      mocks.launch.mockResolvedValue({ success: false, error: 'verify-failed' });
      const { result, kept } = await run(200);
      expect(result).toMatchObject({ success: false, error: 'verify-failed' });
      expect(kept).toBe(false);
    });
  });

  describe('log lines', () => {
    const lines = () => mocks.log.mock.calls.filter((c) => c[1] === 'update').map((c) => [c[2], c[3]]);

    it('writes what a release check was offered, once until it changes', async () => {
      mocks.release = { ...release('2.0.0'), current: '1.0.0' };
      const s = await load();
      await s.fetchLatestRelease();
      await s.fetchLatestRelease();
      expect(lines().filter(([m]) => m === 'release check')).toEqual([['release check', { current: '1.0.0', channel: 'stable', latest: '2.0.0', available: true }]]);
      mocks.release = { ...release('2.1.0'), current: '1.0.0' };
      await s.fetchLatestRelease();
      expect(lines().filter(([m]) => m === 'release check')).toHaveLength(2);
    });

    it('writes how an install ended, with codes and versions only', async () => {
      mocks.launch.mockResolvedValue({ success: false, error: 'install-failed', output: '/home/someone/secret folder' });
      const s = await load();
      await s.fetchLatestRelease();
      await s.launch({ jobId: 'one', filePath: '/home/someone/package.deb' });
      expect(lines()).toContainEqual(['install did not start', { version: '2.0.0', code: 'install-failed' }]);
      expect(JSON.stringify(mocks.log.mock.calls)).not.toContain('someone');
    });
  });

  describe('the "install updates automatically" switch', () => {
    it('answers on by default, reads at startup, applies saves in order, and re-reads only when asked', async () => {
      const s = await load();
      expect(s.autoInstallEnabled()).toBe(true); // before the first read lands: default on, with no file read
      await vi.waitFor(() => expect(mocks.reads).toBeGreaterThan(0)); // read at startup, not only when asked
      expect(await s.getAutoInstall()).toEqual({ supported: true, enabled: true });
      expect(await s.setAutoInstall(false)).toEqual({ supported: true, enabled: false });
      expect(mocks.savedAutoInstall).toBe(false);
      await expect(s.setAutoInstall('yes' as unknown as boolean)).rejects.toThrow(TypeError);
      expect(s.autoInstallEnabled()).toBe(false); // a refused save keeps the old answer
      await Promise.all([s.setAutoInstall(false), s.setAutoInstall(true)]);
      expect(mocks.savedAutoInstall).toBe(true);
      expect(s.autoInstallEnabled()).toBe(true);
      mocks.savedAutoInstall = false; // the other app edited the shared file
      expect(s.autoInstallEnabled()).toBe(true);
      await s.refreshAutoInstall();
      expect(s.autoInstallEnabled()).toBe(false);
      mocks.savedAutoInstall = true; mocks.readFails = true; // a locked or half-written file
      await s.refreshAutoInstall();
      expect(s.autoInstallEnabled()).toBe(false);
    });

    it('keeps a save made while the first read was still open', async () => {
      const [held, release1] = hold(); mocks.readGate = held; mocks.readValue = true; // the stale contents the held read returns
      const s = await load();
      const asked = s.getAutoInstall();
      await s.setAutoInstall(false);
      release1();
      expect(await asked).toEqual({ supported: true, enabled: false });
      expect(s.autoInstallEnabled()).toBe(false);
    });

    it('starts from the saved value and is unsupported on Android, unpackaged builds, and unfaked dev', async () => {
      mocks.savedAutoInstall = false;
      expect(await (await load()).getAutoInstall()).toEqual({ supported: true, enabled: false });
      reboot(); mocks.savedAutoInstall = true; process.env.YOUCODED_HEADLESS_PORT = '9000';
      const android = await load();
      expect(await android.getAutoInstall()).toEqual({ supported: false });
      expect(await android.setAutoInstall(false)).toEqual({ supported: false });
      expect(mocks.savedAutoInstall).toBe(true); // nothing was written
      expect(android.autoInstallEnabled()).toBe(false);
      reboot(); delete process.env.YOUCODED_HEADLESS_PORT; mocks.packaged = false;
      expect(await (await load()).getAutoInstall()).toEqual({ supported: false });
      reboot(); process.env.YOUCODED_DEV_FAKE_UPDATE = '1';
      expect(await (await load()).getAutoInstall()).toEqual({ supported: true, enabled: true });
    });
  });

  describe('downloading', () => {
    it('starts in the background only once the first window has been up 60 seconds, then reports the file', async () => {
      const s = await load();
      await check(s);
      expect(started).not.toHaveBeenCalled(); // first window not ready: the deferral holds
      s.onFirstWindowReady();
      await vi.advanceTimersByTimeAsync(59_000);
      await s.afterCheckDone(); // if the clock had fired early, its download would be finished by now
      expect(started).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await s.afterCheckDone();
      await vi.waitFor(() => expect(s.getUpdateStatus().downloaded).toBe(true));
      expect(started).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(inCache(asset()))).toBe(true);
      // A Linux package install needs the password; the popup is only told "installs on quit" when it will.
      expect(s.getUpdateStatus()).toMatchObject({ needs_password: true, install_refused: false, installs_on_quit: false });
      expect(await s.getCachedDownload('2.0.0')).toEqual({ filePath: inCache(asset()), version: '2.0.0' });
    });

    it('gives the popup and the background run one job, and a reopened popup sees it running', async () => {
      const [held, open] = hold(); gate = held;
      const s = await load();
      await armed(s);
      const checking = check(s);
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
      const fromPopup = s.download(); // "Update now" while the background job runs
      expect(await s.getCachedDownload('2.0.0')).toEqual({ downloading: { percent: 42, jobId: 'job-1' } });
      open();
      const [popup] = await Promise.all([fromPopup, checking]);
      expect(started).toHaveBeenCalledTimes(1); // never a second job, never 'busy'
      expect(popup.filePath).toBe(inCache(asset()));
    });

    it('obeys the switch and Cancel: off downloads nothing, Cancel waits for the next check, turning on overrides both', async () => {
      mocks.savedAutoInstall = false;
      const s = await load();
      await armed(s); await check(s);
      expect(started).not.toHaveBeenCalled();
      expect(s.getUpdateStatus().downloaded).toBe(false);
      s.cancel('some-older-job'); s.cancel(null); // stops whichever job runs, whatever id it is given
      expect(mocks.installer.cancelDownload).toHaveBeenNthCalledWith(1, 'job-1');
      expect(mocks.installer.cancelDownload).toHaveBeenNthCalledWith(2, 'job-1');
      await s.setAutoInstall(true); // no 60 s wait, no next check, Cancel does not matter
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));

      reboot(); started.mockClear();
      const t = await load();
      await check(t);
      t.cancel(null);
      await armed(t); await t.afterCheckDone();
      expect(started).not.toHaveBeenCalled();
      await check(t); // the next check lifts the Cancel
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
    });

    it('deletes a download that fails its signed-file check, but keeps one whose signed file was just unreachable', async () => {
      mocks.verify.mockRejectedValue(await installError('verify-failed', 'sha256 mismatch'));
      const s = await load();
      await s.fetchLatestRelease();
      await expect(s.download()).rejects.toMatchObject({ code: 'verify-failed' });
      expect(fs.existsSync(inCache(asset()))).toBe(false);
      expect(fs.existsSync(pendingFile())).toBe(false);
      expect(s.getUpdateStatus().downloaded).toBe(false);

      reboot(); mocks.httpStatus = 500;
      const t = await load();
      await t.fetchLatestRelease();
      await expect(t.download()).rejects.toMatchObject({ code: 'unconfirmed' });
      expect(fs.existsSync(inCache(asset()))).toBe(true); // the download itself may be fine
    });

    it('keeps an older download until the newer release verifies, and says downloaded only for the one it holds', async () => {
      const s = await load();
      await s.fetchLatestRelease();
      await s.download();
      const listener = vi.fn(); s.onStatusChange(listener);
      mocks.release = release('2.1.0');
      await s.fetchLatestRelease();
      expect(s.getUpdateStatus()).toMatchObject({ latest: '2.1.0', downloaded: false });
      mocks.verify.mockRejectedValueOnce(await installError('verify-failed', 'bad')); // the newer one fails: the older stays
      await s.afterCheckDone();
      await expect(s.download()).rejects.toMatchObject({ code: 'verify-failed' });
      expect(fs.existsSync(inCache(asset()))).toBe(true);
      await s.download(); // passes on the retry: now the older goes
      expect(fs.existsSync(inCache(asset('2.1.0')))).toBe(true);
      expect(fs.existsSync(inCache(asset()))).toBe(false);
      expect(s.getUpdateStatus()).toMatchObject({ latest: '2.1.0', downloaded: true });
      expect(listener).toHaveBeenCalled(); // every window hears the pending download change
    });

    it('starts the newer release after a running job and never hands back the older file', async () => {
      const [held, open] = hold(); gate = held;
      const s = await load();
      await s.fetchLatestRelease();
      const first = s.download();
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
      mocks.release = release('2.1.0');
      await s.fetchLatestRelease(); // 2.1.0 is announced mid-download
      const second = s.download();
      open();
      expect((await second).filePath).toBe(inCache(asset('2.1.0')));
      expect((await first).filePath).toBe(inCache(asset('2.1.0'))); // the first caller is moved on too
      expect(started.mock.calls.map((c) => c[0])).toEqual([release('2.0.0').download_url, release('2.1.0').download_url]);
    });

    it('re-adopting the same file keeps it, and a file on disk that fails its check is neither adopted nor staged', async () => {
      const first = await load();
      await first.fetchLatestRelease(); await first.download();
      reboot(false); // the app restarts: pending.json is loaded back, unverified
      const s = await load();
      await s.fetchLatestRelease();
      expect(s.getUpdateStatus().downloaded).toBe(false);
      await s.download(); // verifies the file already on disk and adopts it again
      expect(fs.existsSync(inCache(asset()))).toBe(true);
      expect(s.getUpdateStatus().downloaded).toBe(true);

      reboot(); setup('linux', 'appimage');
      fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(inCache(asset()), 'tampered');
      mocks.verify.mockRejectedValue(await installError('verify-failed', 'sha256 mismatch'));
      const t = await load();
      await t.fetchLatestRelease();
      await expect(t.download()).rejects.toMatchObject({ code: 'verify-failed' });
      expect(mocks.stageAppImage).not.toHaveBeenCalled();
      expect(t.getUpdateStatus().downloaded).toBe(false);
      expect(fs.existsSync(pendingFile())).toBe(false);
    });

    it('refuses to download for an unpackaged build or an install owned by another package, even straight after startup', async () => {
      mocks.packaged = false;
      const s = await load();
      await armed(s); await check(s);
      await expect(s.download()).rejects.toMatchObject({ code: 'unsupported-platform' });
      expect(started).not.toHaveBeenCalled();

      reboot(); mocks.packaged = true; mocks.kind = 'pacman-other'; // card #186: a click can land before startup finished
      const t = await load();
      await t.fetchLatestRelease();
      await expect(t.download()).rejects.toMatchObject({ code: 'unsupported-platform' });
      expect(started).not.toHaveBeenCalled();
      expect(t.getUpdateStatus()).toMatchObject({ managed_by_other_package: true });
      mocks.httpStatus = 404;
      await expect(t.fetchUrlToBuffer('https://github.com/manifest', 1024)).rejects.toMatchObject({ code: 'network-failed', httpStatus: 404 });

      reboot(); mocks.kind = 'deb'; mocks.release = { ...release('2.0.0'), manifest_url: null }; // a release with no signed file is refused outright
      const u = await load();
      await u.fetchLatestRelease();
      await expect(u.download()).rejects.toMatchObject({ code: 'signature-invalid' });
      expect(started).not.toHaveBeenCalled();
    });

    it('trusts nothing in pending.json: paths are ignored, an asset name leaving the folder is dropped', async () => {
      fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(inCache(asset()), 'x');
      writePending({ filePath: '/etc/passwd', path: '/etc/shadow' });
      const s = await load();
      await s.fetchLatestRelease();
      expect(await s.getCachedDownload('2.0.0')).toEqual({ filePath: inCache(asset()), version: '2.0.0' });

      reboot(); fs.writeFileSync(path.join(userData, 'outside.deb'), 'x');
      writePending({ assetName: '../outside.deb' });
      const t = await load();
      await t.fetchLatestRelease();
      expect(t.getUpdateStatus().downloaded).toBe(false);
      expect(await t.getCachedDownload('2.0.0')).toBeNull();
    });

    it('does not call a loaded pending download "downloaded" until re-checked after 60 seconds, and removes one that fails', async () => {
      fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(inCache(asset()), 'x'); writePending();
      const s = await load();
      await check(s);
      expect(s.getUpdateStatus().downloaded).toBe(false);
      await armed(s);
      await vi.waitFor(() => expect(s.getUpdateStatus().downloaded).toBe(true));

      reboot(false); mocks.savedAutoInstall = false; // so only the re-check, not a fresh download, touches it
      mocks.verify.mockRejectedValue(await installError('verify-failed', 'sha256 mismatch'));
      const t = await load();
      await t.fetchLatestRelease(); await armed(t);
      await vi.waitFor(() => expect(fs.existsSync(inCache(asset()))).toBe(false));
      expect(t.getUpdateStatus().downloaded).toBe(false);
    });

    it('clears the pending download, record and files when the beta channel changes, and tells windows only about real changes', async () => {
      const s = await load();
      await s.fetchLatestRelease(); await s.download();
      expect(s.getUpdateStatus().downloaded).toBe(true);
      const listener = vi.fn(); s.onStatusChange(listener);
      mocks.release = { ...release('2.0.0'), update_available: false };
      await s.setBetaChannel(true);
      expect(s.getUpdateStatus().downloaded).toBe(false);
      expect(fs.existsSync(pendingFile())).toBe(false);
      expect(fs.existsSync(inCache(asset()))).toBe(false);
      await s.setBetaChannel(false); // nothing left to clear
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('throws away a download that finishes after the beta channel changed, files and all', async () => {
      const [held, open] = hold(); gate = held;
      const s = await load();
      await s.fetchLatestRelease();
      const job = s.download(); job.catch(() => {});
      await vi.waitFor(() => expect(started).toHaveBeenCalled());
      mocks.release = { ...release('2.0.0'), update_available: false };
      await s.setBetaChannel(true);
      open();
      await expect(job).rejects.toMatchObject({ code: 'network-failed' });
      expect(fs.existsSync(inCache(asset()))).toBe(false);
      expect(s.getUpdateStatus().downloaded).toBe(false);
    });

    it('removes stale files only after the first check and not while a download runs, and never the pending download', async () => {
      mocks.savedAutoInstall = false;
      writePending(); mocks.release = release('2.1.0'); // a NEWER release is out: only the pending record protects the old file
      writeOld(asset()); writeOld(asset('0.5.0'));
      const s = await load();
      await armed(s);
      expect(fs.existsSync(inCache(asset('0.5.0')))).toBe(true); // no sweep at startup
      await check(s);
      expect(fs.existsSync(inCache(asset()))).toBe(true);
      expect(fs.existsSync(pendingFile())).toBe(true);
      expect(fs.existsSync(inCache(asset('0.5.0')))).toBe(false);

      reboot(); mocks.savedAutoInstall = true; writeOld(asset('0.5.0'));
      const [held, open] = hold(); gate = held;
      const [followUp, release1] = hold(); mocks.readGate = followUp; // holds the first check's follow-up (and sweep) open
      const u = await load();
      await u.fetchLatestRelease();
      const job = u.download(); // the person pressed Update now meanwhile
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
      release1(); await u.afterCheckDone();
      expect(fs.existsSync(inCache(asset('0.5.0')))).toBe(true); // left alone while the job runs
      open(); await job;
      await vi.waitFor(() => expect(fs.existsSync(inCache(asset('0.5.0')))).toBe(false));
    });

    it('a download starting while the sweep reads the folder waits for it', async () => {
      const [held, open] = hold(); mocks.cleanupGate = held;
      const s = await load(); await s.fetchLatestRelease(); // the first check starts the sweep, held open
      await vi.waitFor(() => expect(mocks.cleanupCalls).toBe(1));
      const popup = s.download();
      // settle: let any file reads the download makes first finish
      for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
      expect(started).not.toHaveBeenCalled(); // not while the sweep could delete its .partial
      open(); await popup;
      expect(started).toHaveBeenCalledTimes(1);
    });

    it('announces a dying download to every window, backs a failing release off 1 h then 2 h, and never holds back the person', async () => {
      started.mockRejectedValue(await installError('disk-full', 'no space'));
      const s = await load(); await armed(s); await check(s);
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
      expect(mocks.send).toHaveBeenCalledWith('update:progress', expect.objectContaining({ failed: true, error: 'disk-full' }));
      const base = Date.now(); const now = vi.spyOn(Date, 'now');
      try {
        now.mockReturnValue(base + 31 * 60_000); await check(s);
        expect(started).toHaveBeenCalledTimes(1); // the next 30-minute check does nothing
        now.mockReturnValue(base + 61 * 60_000); await check(s);
        await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(2)); // after the hour it tries again...
        now.mockReturnValue(base + 61 * 60_000 + 90 * 60_000); await check(s);
        expect(started).toHaveBeenCalledTimes(2); // ...and then waits longer (2 h)
        await expect(s.download()).rejects.toMatchObject({ code: 'disk-full' }); // Update now / Try again still goes straight in
        expect(started).toHaveBeenCalledTimes(3);
      } finally { now.mockRestore(); }
    });

    it('does not retry a release whose signed file was refused until the next check', async () => {
      mocks.verify.mockRejectedValue(await installError('signature-invalid', 'forged'));
      const s = await load(); await armed(s); await check(s);
      expect(started).toHaveBeenCalledTimes(1);
      await s.setAutoInstall(true); // asks for a background run again, with no new check
      await s.afterCheckDone();
      await vi.waitFor(() => expect(mocks.savedAutoInstall).toBe(true));
      expect(started).toHaveBeenCalledTimes(1);
    });
  });

  describe('installing at quit or Restart', () => {
    const installerPath = () => inCache(asset());

    it('lets a plain quit install only a downloaded, latest, unrefused release with the switch on', async () => {
      const s = await readyService('win32');
      expect(s.quitInstallEligible()).toBe(true);
      expect(s.getUpdateStatus().installs_on_quit).toBe(true);
      await s.setAutoInstall(false);
      expect(s.quitInstallEligible()).toBe(false);
      await s.prepareExit('install'); // with the switch off a plain quit prepares nothing
      s.runExitInstall(false, vi.fn());
      expect(mocks.spawn).not.toHaveBeenCalled();

      reboot(); process.env.ProgramFiles = path.dirname(process.execPath); // per-machine install: needs a password
      const perMachine = await readyService('win32');
      expect(perMachine.getUpdateStatus()).toMatchObject({ needs_password: true, installs_on_quit: false });
      expect(perMachine.quitInstallEligible()).toBe(false);
      delete process.env.ProgramFiles;

      reboot();
      const t = await readyService('win32');
      const [held, open] = hold(); gate = held; // hold the newer download
      mocks.release = release('2.1.0');
      await t.fetchLatestRelease();
      expect(t.quitInstallEligible()).toBe(false); // what is downloaded is no longer the latest
      open();

      reboot(); mocks.packaged = false; setup('win32');
      const u = await load(); await u.fetchLatestRelease();
      expect(u.quitInstallEligible()).toBe(false);
    });

    it('after two failed attempts quits stop installing, but Restart is not blocked', async () => {
      setup('win32'); fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(attemptFile(), JSON.stringify({ version: '2.0.0', at: 1, failures: 1 }));
      const s = await load(); await ready(s); // the launch after a failed attempt counted it: 1 recorded + this one = 2
      expect(s.quitInstallEligible()).toBe(false);
      expect(await s.planRestart()).toEqual({ kind: 'exit-install', macPassword: false });
    });

    it('reads the attempt record on the next launch: success cleans up, a failure counts once', async () => {
      setup('win32'); fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(attemptFile(), JSON.stringify({ version: '1.0.0', at: 1, failures: 0 }));
      fs.writeFileSync(inCache('YouCoded-1.0.0.exe'), 'x');
      const s = await load(); await s.fetchLatestRelease();
      await vi.waitFor(() => expect(fs.existsSync(attemptFile())).toBe(false));
      // WHY waitFor: the leftover installer is deleted just after the record; on a busy machine that second step can lag.
      await vi.waitFor(() => expect(fs.existsSync(inCache('YouCoded-1.0.0.exe'))).toBe(false));

      reboot(); fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(attemptFile(), JSON.stringify({ version: '2.0.0', at: 1, failures: 0 }));
      const t = await load(); await ready(t);
      expect(JSON.parse(fs.readFileSync(attemptFile(), 'utf8'))).toMatchObject({ version: '2.0.0', failures: 1, seen: true });
      expect(t.getUpdateStatus().downloaded).toBe(true);
      expect(t.quitInstallEligible()).toBe(true); // one failure: quits still try
      reboot(false);
      const again = await load(); await ready(again);
      expect(JSON.parse(fs.readFileSync(attemptFile(), 'utf8')).failures).toBe(1); // not counted twice
    });

    describe('the brake before an install', () => {
      const installs = (s: Service) => { s.runExitInstall(false, vi.fn()); return mocks.spawn.mock.calls.length; };
      it.each([
        { name: 'a 404 means the release was pulled: file and record go', status: 404, hang: false, kept: false },
        { name: 'a 403 proves nothing: no install this time, file kept', status: 403, hang: false, kept: true },
        { name: 'a 500 proves nothing: no install this time, file kept', status: 500, hang: false, kept: true },
        { name: 'a network that never answers holds the quit 3 s at most, file kept', status: 200, hang: true, kept: true },
      ])('$name', async ({ status, hang, kept }) => {
        const s = await readyService('win32');
        mocks.httpStatus = status; mocks.httpHang = hang;
        const done = s.prepareExit('install');
        if (hang) await vi.advanceTimersByTimeAsync(3_000);
        await done;
        expect(installs(s)).toBe(0);
        expect(fs.existsSync(installerPath())).toBe(kept);
        expect(s.getUpdateStatus().downloaded).toBe(kept);
      });

      it('reuses an answer fetched within 10 minutes, but a stale one does not excuse a brake that cannot be answered', async () => {
        const s = await readyService('win32');
        await s.prepareExit('install'); // fetches and caches
        mocks.httpStatus = 500; // the network is gone now
        await s.prepareExit('install');
        expect(installs(s)).toBe(1);
        mocks.spawn.mockClear();
        const spy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000); // the cache is now stale
        try {
          mocks.httpHang = true;
          const done = s.prepareExit('install');
          await vi.advanceTimersByTimeAsync(3_000); await done;
          expect(installs(s)).toBe(0);
        } finally { spy.mockRestore(); }
      });

      it('Restart: a pulled release or a newer one installs nothing, a changed file is deleted, an unconfirmable release fails visibly', async () => {
        const s = await readyService('win32');
        mocks.httpStatus = 404;
        expect(await s.planRestart()).toEqual({ kind: 'none' });
        expect(fs.existsSync(installerPath())).toBe(false);
        reboot();
        const t = await readyService('win32');
        mocks.httpStatus = 500;
        await expect(t.planRestart()).rejects.toMatchObject({ code: 'unconfirmed' });
        reboot();
        const u = await readyService('win32');
        const [held, open] = hold(); gate = held; // the newer release's download stays pending
        mocks.release = release('2.1.0');
        expect(await u.planRestart()).toEqual({ kind: 'none' }); // the popup refreshes to the newer one
        open();
        reboot();
        const v = await readyService('win32');
        mocks.verify.mockRejectedValue(await installError('verify-failed', 'sha256 mismatch'));
        expect(await v.planRestart()).toEqual({ kind: 'none' });
        expect(fs.existsSync(installerPath())).toBe(false);
        reboot();
        const w = await readyService('linux', 'deb'); // a package install is installed with the system's password prompt
        expect(await w.planRestart()).toEqual({ kind: 'linux-package' });
      });
    });

    describe('guards inside prepare', () => {
      it('a re-hash without the brake\'s signed file never passes; with it, it does', async () => {
        const s = await readyService('win32');
        expect(await s.forTests.rehash(installerPath())).toBe(false); // no brake answer yet
        await s.prepareExit('install');
        expect(await s.forTests.rehash(installerPath())).toBe(true);
      });

      it('a system shutdown vetoes the install and Restart, before prepare or during teardown', async () => {
        const s = await readyService('win32');
        await s.prepareExit('install', () => true);
        s.runExitInstall(false, vi.fn());
        expect(mocks.spawn).not.toHaveBeenCalled();
        let down = false;
        await s.prepareExit('install-relaunch', () => down); // prepared fine...
        down = true; // ...then the OS starts shutting down
        const relaunch = vi.fn();
        s.runExitInstall(true, relaunch, true);
        expect(mocks.spawn).not.toHaveBeenCalled();
        expect(relaunch).not.toHaveBeenCalled();
        let asked = 0; // shutdown begins while prepare is still working
        await s.prepareExit('install', () => ++asked >= 2);
        s.runExitInstall(false, vi.fn());
        expect(mocks.spawn).not.toHaveBeenCalled();
      });

      it('Restart: a recent re-hash is remembered, an unconfirmable release or changed file fails visibly, and a stuck hash gives up at 5 s', async () => {
        const s = await readyService('win32');
        await s.confirmInstallReady();
        mocks.verify.mockClear();
        await s.prepareExit('install-relaunch');
        expect(mocks.verify).not.toHaveBeenCalled(); // not hashed again
        s.runExitInstall(true, vi.fn());
        expect(mocks.spawn).toHaveBeenCalledTimes(1);

        reboot(); mocks.spawn.mockClear();
        const t = await readyService('win32');
        mocks.httpStatus = 500;
        await expect(t.confirmInstallReady()).rejects.toMatchObject({ code: 'unconfirmed' });
        mocks.httpStatus = 200; mocks.verify.mockRejectedValue(await installError('verify-failed', 'sha256 mismatch'));
        await expect(t.confirmInstallReady()).rejects.toBeTruthy();

        reboot();
        const u = await readyService('win32');
        mocks.verify.mockImplementation(() => new Promise(() => {})); // a hash that never finishes
        const done = u.prepareExit('install-relaunch');
        await vi.advanceTimersByTimeAsync(5_000); await done;
        u.runExitInstall(true, vi.fn());
        expect(mocks.spawn).not.toHaveBeenCalled();
      });
    });

    describe('the step at exit, per platform', () => {
      it('Windows: re-hashes the exact installer, spawns it detached with /S --updated (--force-run for Restart), writes the attempt', async () => {
        const s = await readyService('win32');
        mocks.verify.mockClear();
        await s.prepareExit('install-relaunch');
        expect(mocks.verify).toHaveBeenCalledWith(expect.objectContaining({ filePath: installerPath(), fileName: asset() }));
        s.runExitInstall(true, vi.fn());
        expect(mocks.spawn).toHaveBeenCalledWith(installerPath(), ['/S', '--updated', '--force-run'], expect.objectContaining({ detached: true }));
        expect(JSON.parse(fs.readFileSync(attemptFile(), 'utf8'))).toMatchObject({ version: '2.0.0', failures: 0 });
      });

      it('Windows: a file failing the re-hash is not run and is deleted; nothing prepared runs nothing, yet Restart still reopens', async () => {
        const s = await readyService('win32');
        const relaunch = vi.fn();
        s.runExitInstall(true, relaunch); // prepare never ran
        expect(mocks.spawn).not.toHaveBeenCalled();
        expect(relaunch).toHaveBeenCalledTimes(1);
        mocks.verify.mockRejectedValue(await installError('verify-failed', 'sha256 mismatch'));
        await s.prepareExit('install');
        s.runExitInstall(false, vi.fn());
        expect(mocks.spawn).not.toHaveBeenCalled();
        expect(fs.existsSync(installerPath())).toBe(false);
      });

      // The Mac swap and the AppImage rename only run on POSIX, whose paths the code reads with path.posix.
      it.skipIf(process.platform === 'win32')('Linux AppImage: re-hashes the staged copy (not the download), then renames it over the running image', async () => {
        const s = await readyService('linux', 'appimage');
        mocks.verify.mockClear();
        await s.prepareExit('install');
        expect(mocks.verify).toHaveBeenCalledWith(expect.objectContaining({ filePath: stagedImage(), fileName: asset() }));
        const relaunch = vi.fn();
        s.runExitInstall(false, relaunch);
        expect(fs.readFileSync(process.env.APPIMAGE!, 'utf8')).toBe('new');
        expect(relaunch).not.toHaveBeenCalled();
      });

      it.skipIf(process.platform === 'win32')('Mac, bundle writable: the helper starts at prepare with positional arguments, and the exit writes the go file', async () => {
        const s = await readyService('darwin');
        await s.prepareExit('install');
        expect(mocks.spawn).toHaveBeenCalledTimes(1);
        const [cmd, argv, opts] = mocks.spawn.mock.calls[0];
        expect(cmd).toBe('/bin/sh');
        expect(argv.slice(0, 3)).toEqual(['-c', expect.stringContaining('kill -0'), 'sh']);
        expect(argv.slice(3)).toEqual([String(process.pid), path.join(appsDir, 'YouCoded.app'), stagedApp(), stagedApp() + '.go', stagedApp(), 'user', 'none', String(process.getuid?.() ?? 0)]);
        expect(opts).toMatchObject({ detached: true, stdio: 'ignore' });
        expect(fs.existsSync(stagedApp() + '.go')).toBe(false); // nothing swaps until the exit hook says go
        s.runExitInstall(true, vi.fn());
        expect(fs.readFileSync(stagedApp() + '.go', 'utf8')).toBe('relaunch\n');
      });

      it.skipIf(process.platform === 'win32')('Mac, password needed: a quit never installs (only Restart asks for the password)', async () => {
        setup('darwin'); fs.chmodSync(appsDir, 0o555);
        mocks.stageMacApp.mockResolvedValue('.YouCoded-update-2.0.0.app'); // the fake staging must not write into the read-only folder
        try {
          const s = await load(); await ready(s);
          expect(s.getUpdateStatus().needs_password).toBe(true);
          expect(s.quitInstallEligible()).toBe(false);
          await s.prepareExit('install');
          s.runExitInstall(false, vi.fn());
          expect(mocks.spawn).not.toHaveBeenCalled();
        } finally { fs.chmodSync(appsDir, 0o755); }
      });

      it.skipIf(process.platform === 'win32')('Restart with the staged copy gone re-stages it, falls back to the disk image if it cannot, and startup sweeps a dead helper\'s go file', async () => {
        const s = await readyService('darwin');
        fs.rmSync(stagedApp(), { recursive: true });
        mocks.stageMacApp.mockClear();
        expect(await s.planRestart()).toEqual({ kind: 'exit-install', macPassword: false });
        expect(mocks.stageMacApp).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(stagedApp())).toBe(true);
        fs.rmSync(stagedApp(), { recursive: true });
        mocks.stageMacApp.mockRejectedValue(new Error('disk full'));
        expect(await s.planRestart()).toEqual({ kind: 'interactive' });

        reboot(); fs.writeFileSync(stagedApp() + '.go', 'install\n');
        await load(); // no release check yet: the later sweep, which also removes it, has not run
        await vi.waitFor(() => expect(fs.existsSync(stagedApp() + '.go')).toBe(false));
      });
    });
  });
});
