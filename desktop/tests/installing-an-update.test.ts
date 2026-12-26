// Installing an update, from the app's side: trusting and downloading the file, tidying the cache, handing the
// file to the platform's installer, staging a copy for the next quit/restart, and the instant exit step.
// Everything goes through the real modules; only the network, child processes and the Mac tools are faked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { validateDownloadUrl, deriveDownloadFilename, createUpdateInstaller, cleanupStaleDownloads, findCachedDownload, makeLaunchInstaller, isAllowedUpdateHost, ROOT_INSTALL_SCRIPT } from '../src/main/update-installer';
import { MAC_HELPER_SCRIPT, macGoPaths, macHelperArgv, macRootStartArgs, nsisArgs, readAttempt, runExitPlan } from '../src/main/update-exit';
import { removeStaleGoFiles, commandTimeoutMs, parseDesignatedRequirement, runWithTimeout, stageAppImage, stageMacApp, stagedPathFor, sweepStaging, type RunCommand } from '../src/main/update-staging';

const GH = 'https://github.com/itsdestin/youcoded/releases/download';
// WHY retries: a failed download's write stream can still be closing at teardown and drop one last file mid-delete.
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'installing-update-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const write = (p: string, body = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p; };
const sha = (p: string) => Promise.resolve(createHash('sha256').update(fs.readFileSync(p)).digest('hex'));

// ─── Downloading ────────────────────────────────────────────────────────────

/** A request that answers from a script, using plain emitters (a stream hung on Windows when pushed synchronously). */
function fakeGet(scripts: Map<string, Buffer | Error>) {
  return (url: string, cb: (res: any) => void) => {
    const req = new EventEmitter() as any;
    req.destroy = () => req.emit('abort');
    setImmediate(() => {
      const s = scripts.get(url);
      if (!s || s instanceof Error) { req.emit('error', s ?? new Error('no script')); return; }
      const res = new EventEmitter() as any;
      res.statusCode = 200; res.headers = { 'content-length': String(s.length) }; res.resume = () => {};
      cb(res);
      setImmediate(() => { for (let i = 0; i < s.length; i += 1024) res.emit('data', s.subarray(i, i + 1024)); res.emit('end'); });
    });
    return req;
  };
}

describe('downloading an update', () => {
  const URL_EXE = `${GH}/v1/YouCoded.exe`;
  const installerFor = (scripts: Map<string, Buffer | Error>, onProgress: (ev: any) => void = () => {}) =>
    createUpdateInstaller({ cacheDir: root, httpsGet: fakeGet(scripts), platform: 'win32', onProgress });

  it('only trusts GitHub release links, and only file names the platform can install', () => {
    const trusted = [`${GH}/v1.2.3/YouCoded-Setup-1.2.3.exe`, 'https://objects.githubusercontent.com/x/YouCoded-1.2.3.dmg',
      // WHY: this CDN host was once missing, so every download failed as rejected.
      'https://release-assets.githubusercontent.com/x/YouCoded-Setup-1.3.0.exe'];
    for (const u of trusted) expect(() => validateDownloadUrl(u)).not.toThrow();
    for (const u of ['http://github.com/a/b/YouCoded.exe', 'https://evil.example.com/YouCoded.exe', 'not a url']) {
      expect(() => validateDownloadUrl(u)).toThrow(/url-rejected/);
      expect(isAllowedUpdateHost(u)).toBe(false); // the signed-file fetch shares the same boundary
    }
    expect(isAllowedUpdateHost(`${GH}/v1/youcoded-release.json`)).toBe(true);

    for (const [u, platform, name] of [[`${GH}/v1/YouCoded-Setup-1.2.3.exe`, 'win32', 'YouCoded-Setup-1.2.3.exe'],
      [`${GH}/v1/YouCoded-1.2.3-arm64.dmg`, 'darwin', 'YouCoded-1.2.3-arm64.dmg'], [`${GH}/v1/YouCoded-1.2.3.AppImage`, 'linux', 'YouCoded-1.2.3.AppImage'],
      [`${GH}/v1/youcoded_1.2.3_amd64.deb`, 'linux', 'youcoded_1.2.3_amd64.deb'],
      ['https://objects.githubusercontent.com/YouCoded-1.2.3.exe?token=abc', 'win32', 'YouCoded-1.2.3.exe']] as const) {
      expect(deriveDownloadFilename(u, platform)).toBe(name); // query string dropped
    }
    for (const [u, platform] of [['https://github.com/foo/../../etc/passwd', 'linux'], [`${GH}/v1/foo.zip`, 'win32'], [`${GH}/v1/YouCoded.exe`, 'darwin']] as const) {
      expect(() => deriveDownloadFilename(u, platform)).toThrow(/url-rejected/);
    }
  });

  it('saves the file, reports throttled progress ending at 100%, and joins a second request for the same file', async () => {
    const payload = Buffer.alloc(100 * 1024, 7);
    const events: number[] = [];
    const installer = installerFor(new Map([[URL_EXE, payload]]), (ev) => events.push(ev.percent));
    const [a, b] = await Promise.all([installer.startDownload(URL_EXE), installer.startDownload(URL_EXE)]);
    expect(a.jobId).toBe(b.jobId);
    expect(a.bytesTotal).toBe(payload.length);
    expect(a.filePath).toBe(path.join(root, 'YouCoded.exe'));
    expect(fs.readFileSync(a.filePath)).toEqual(payload);
    expect(fs.existsSync(a.filePath + '.partial')).toBe(false);
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events.length).toBeLessThan(100); // not one per chunk
    expect(events.at(-1)).toBe(100);
    expect(installer.getActiveJobId()).toBeNull();
  });

  it('a different file while one is downloading is refused as busy', async () => {
    const installer = installerFor(new Map([[URL_EXE, Buffer.alloc(10)]]));
    const first = installer.startDownload(URL_EXE);
    await expect(installer.startDownload(`${GH}/v1/Other.exe`)).rejects.toThrow(/busy/);
    await first;
  });

  it('cancel leaves no file behind; network errors and bad links fail with their own code and touch no disk', async () => {
    const stalled = ((_u: string, cb: (res: any) => void) => {
      const req = new EventEmitter() as any; req.destroy = () => req.emit('abort');
      setImmediate(() => {
        const res = new EventEmitter() as any; res.statusCode = 200; res.headers = { 'content-length': '1000000' }; res.resume = () => {};
        cb(res); setImmediate(() => res.emit('data', Buffer.alloc(1024)));
      });
      return req;
    }) as any;
    const slow = createUpdateInstaller({ cacheDir: root, httpsGet: stalled, platform: 'win32', onProgress: () => {} });
    const pending = slow.startDownload(URL_EXE);
    const failed = expect(pending).rejects.toThrow(/network-failed/);
    await vi.waitFor(() => expect(slow.getActiveJobId()).toBeTruthy()); // the job exists once its first chunk is in
    slow.cancelDownload(slow.getActiveJobId()!);
    await failed;
    await vi.waitFor(() => expect(fs.readdirSync(root)).toEqual([]));

    await expect(installerFor(new Map([[URL_EXE, new Error('ENETUNREACH')]])).startDownload(URL_EXE)).rejects.toThrow(/network-failed/);
    await expect(installerFor(new Map()).startDownload('http://github.com/foo.exe')).rejects.toThrow(/url-rejected/);
    // WHY a wait: the half-written file is removed once its write stream has closed, which is
    // a moment after the download promise rejects.
    await vi.waitFor(() => expect(fs.readdirSync(root)).toEqual([]));
  });
});

describe('a download whose file cannot be written', () => {
  it('stops the transfer too', async () => {
    fs.mkdirSync(path.join(root, 'YouCoded.exe.partial')); // the write fails, as it would on a full disk
    const req = new EventEmitter() as any;
    req.destroy = vi.fn();
    const installer = createUpdateInstaller({ cacheDir: root, httpsGet: (() => req) as any, platform: 'win32', onProgress: () => {} });
    await expect(installer.startDownload(`${GH}/v1/YouCoded.exe`)).rejects.toMatchObject({ code: 'network-failed' });
    expect(req.destroy).toHaveBeenCalled();
  });
});

describe('a download that goes silent', () => {
  it('fails instead of hanging forever, frees the slot for a later download and leaves no half-written file', async () => {
    // One chunk, then silence: no 'end', no 'error' (a half-open connection).
    const stalledGet = ((_url: string, cb: (res: any) => void) => {
      const req = new EventEmitter() as any;
      req.destroy = vi.fn();
      setImmediate(() => {
        const res = new EventEmitter() as any;
        res.statusCode = 200; res.headers = { 'content-length': '1000' }; res.resume = () => {};
        cb(res);
        setImmediate(() => res.emit('data', Buffer.alloc(100)));
      });
      return req;
    }) as any;
    const installer = createUpdateInstaller({ cacheDir: root, httpsGet: stalledGet, platform: 'win32', onProgress: () => {}, stallTimeoutMs: 50 });
    await expect(installer.startDownload(`${GH}/v1/YouCoded.exe`)).rejects.toMatchObject({ code: 'network-failed' });
    expect(installer.getActiveJobId()).toBeNull();
    await vi.waitFor(() => expect(fs.readdirSync(root)).toEqual([]));
  });
});

describe('tidying and finding downloads in the cache', () => {
  it('sweeps unfinished and day-old installers, but never a kept name or the update bookkeeping files', async () => {
    await expect(cleanupStaleDownloads(path.join(root, 'missing'))).resolves.toBeUndefined();
    const age = (name: string, hours: number) => { const f = write(path.join(root, name)); const t = Date.now() / 1000 - hours * 3600; fs.utimesSync(f, t, t); };
    age('new.exe.partial', 0); age('old.exe', 25); age('fresh.exe', 0);
    age('keep-2.0.0.exe', 72); age('pending.json', 72); age('attempt.json', 72);
    await cleanupStaleDownloads(root, new Set(['keep-2.0.0.exe']));
    expect(fs.readdirSync(root).sort()).toEqual(['attempt.json', 'fresh.exe', 'keep-2.0.0.exe', 'pending.json']);
  });

  it('reopening finds the download for exactly this version, under every name releases really use', async () => {
    expect(await findCachedDownload(path.join(root, 'missing'), '1.2.3', 'win32')).toBeNull();
    const found: Array<[string, string, NodeJS.Platform]> = [['YouCoded-Setup-1.2.3.exe', '1.2.3', 'win32'], ['YouCoded-Installer-1.3.0-beta.77.exe', '1.3.0-beta.77', 'win32'],
      ['YouCoded-Installer-1.2.3-arm64.dmg', '1.2.3', 'darwin'], ['YouCoded-1.2.3-arm64.dmg', '1.2.3', 'darwin'], ['youcoded_1.2.3_amd64.deb', '1.2.3', 'linux']];
    for (const [name, version, platform] of found) {
      const dir = fs.mkdtempSync(path.join(root, 'c-'));
      const filePath = write(path.join(dir, name));
      expect(await findCachedDownload(dir, version, platform)).toEqual({ filePath, version });
    }
    // Never another version, an unfinished file, a version that merely contains this one, or the old dotted Windows name.
    const dir = fs.mkdtempSync(path.join(root, 'n-'));
    for (const n of ['YouCoded-Setup-1.2.3.exe.partial', 'YouCoded-Setup-1.2.2.exe', 'YouCoded-Setup-1.2.30.exe', 'YouCoded-Setup-1.2.0.exe', 'YouCoded.Setup.1.2.3.exe']) write(path.join(dir, n));
    expect(await findCachedDownload(dir, '1.2.3', 'win32')).toBeNull();
    expect(await findCachedDownload(dir, '2.0', 'win32')).toBeNull();
    // WHY: a leftover beta installer must not pass as the cached full release.
    const full = fs.mkdtempSync(path.join(root, 'f-'));
    write(path.join(full, 'YouCoded-Installer-1.3.0-beta.77.exe'));
    expect(await findCachedDownload(full, '1.3.0', 'win32')).toBeNull();
    const real = write(path.join(full, 'YouCoded-Installer-1.3.0.exe'));
    expect(await findCachedDownload(full, '1.3.0', 'win32')).toEqual({ filePath: real, version: '1.3.0' });
  });
});

// ─── Handing the file to the installer ──────────────────────────────────────

function fakeChild(o: { exitCode?: number; exitDelay?: number; errorOnSpawn?: boolean } = {}) {
  const e: any = new EventEmitter();
  e.unref = () => {};
  if (o.errorOnSpawn) setImmediate(() => e.emit('error', new Error('ENOENT')));
  else if (o.exitCode !== undefined) setTimeout(() => { e.emit('exit', o.exitCode); e.emit('close', o.exitCode); }, o.exitDelay ?? 10);
  return e;
}

describe('launching the downloaded installer', () => {
  const launcher = (over: Record<string, any> = {}) => makeLaunchInstaller({
    spawn: () => fakeChild(), shellOpenExternal: async () => {}, appRelaunch: () => {}, fallbackDownloadUrl: () => '', ...over,
  } as any);

  it('Windows runs the .exe detached; macOS opens the image and calls a fast failure a corrupt image; each is told to quit', async () => {
    const exe = write(path.join(root, 'YouCoded.exe')); const dmg = write(path.join(root, 'YouCoded.dmg'));
    const calls: any[] = [];
    const spy = (cmd: string, args: string[], opts: any) => { calls.push({ cmd, args, opts }); return fakeChild({ exitCode: 0, exitDelay: 10_000 }); };
    expect(await launcher({ platform: 'win32', spawn: spy })({ jobId: 'j', filePath: exe })).toEqual({ success: true, quitPending: true });
    expect(calls[0]).toMatchObject({ cmd: exe, opts: { detached: true, stdio: 'ignore' } });
    expect(await launcher({ platform: 'darwin', spawn: spy })({ jobId: 'j', filePath: dmg })).toEqual({ success: true, quitPending: true });
    expect(calls[1]).toMatchObject({ cmd: 'open', args: ['-W', dmg] });
    expect(await launcher({ platform: 'darwin', spawn: () => fakeChild({ exitCode: 1 }) })({ jobId: 'j', filePath: dmg })).toEqual({ success: false, error: 'dmg-corrupt' });
  }, 20_000);

  it('a missing file, a spawn error and an unsupported file each fail with their own code', async () => {
    const exe = write(path.join(root, 'YouCoded.exe'));
    expect(await launcher({ platform: 'win32' })({ jobId: 'j', filePath: path.join(root, 'gone.exe') })).toEqual({ success: false, error: 'file-missing' });
    expect(await launcher({ platform: 'win32', spawn: () => fakeChild({ errorOnSpawn: true }) })({ jobId: 'j', filePath: exe })).toEqual({ success: false, error: 'spawn-failed' });
    expect(await launcher({ platform: 'linux' })({ jobId: 'j', filePath: write(path.join(root, 'a.tar')) })).toEqual({ success: false, error: 'unsupported-platform' });
  });

  it('Linux AppImage replaces the running image and reopens, or opens the browser when there is no running image', async () => {
    const running = write(path.join(root, 'old.AppImage'), 'old'); const downloaded = write(path.join(root, 'new.AppImage'), 'new');
    const progress = vi.fn(); let relaunched = false;
    const launch = launcher({ platform: 'linux', envAppImage: running, onInstallProgress: progress,
      appRelaunch: () => { expect(progress).toHaveBeenLastCalledWith({ jobId: 'j', phase: 'restarting', output: '' }); relaunched = true; } });
    expect(await launch({ jobId: 'j', filePath: downloaded })).toEqual({ success: true, quitPending: true });
    expect(fs.readFileSync(running, 'utf8')).toBe('new');
    expect(fs.existsSync(downloaded)).toBe(false);
    expect(relaunched).toBe(true);

    const opened: string[] = [];
    const again = write(path.join(root, 'again.AppImage'));
    const r = await launcher({ platform: 'linux', envAppImage: undefined, fallbackDownloadUrl: () => 'https://example/dl', shellOpenExternal: async (u: string) => { opened.push(u); } })({ jobId: 'j', filePath: again });
    expect(r).toEqual({ success: true, quitPending: false, fallback: 'browser' });
    expect(opened).toEqual(['https://example/dl']);
  });

  describe('Linux system packages (pkexec)', () => {
    const PACKAGES = [
      { file: 'youcoded-1.3.0.pacman', argv: ['pacman', '-U', '--noconfirm'], manual: /^sudo pacman -U / },
      { file: 'youcoded_1.3.0_amd64.deb', argv: ['apt-get', 'install', '-y'], manual: /^sudo apt-get install -y / },
      { file: 'youcoded-1.3.0.x86_64.rpm', argv: ['rpm', '-U', '--replacepkgs'], manual: /^sudo rpm -U / },
    ];
    const linux = (over: any = {}) => launcher({ platform: 'linux', spawn: () => fakeChild({ exitCode: 0 }), exists: () => true,
      findAdminProgram: async (paths: readonly string[]) => paths[0], ...over });
    const SHA = 'a'.repeat(64);

    it('installs each package type through pkexec then reopens; never takes the AppImage path or opens a web page', async () => {
      for (const pkg of PACKAGES) {
        const filePath = write(path.join(root, pkg.file)); const calls: any[] = []; const opened: string[] = []; let relaunched = 0;
        const r = await linux({ spawn: (cmd: string, args: string[], opts: any) => { calls.push({ cmd, args, stdio: opts.stdio }); return fakeChild({ exitCode: 0 }); },
          appRelaunch: () => { relaunched++; }, shellOpenExternal: async (u: string) => { opened.push(u); } })({ jobId: 'j', filePath, sha256: SHA });
        expect(r).toEqual({ success: true, quitPending: true });
        // WHY piped output: the live installer text on screen comes from these pipes.
        expect(calls).toEqual([{ cmd: '/usr/bin/pkexec', args: ['/usr/bin/sh', '-c', ROOT_INSTALL_SCRIPT, 'sh', '/var/tmp', filePath, SHA,
          `/usr/bin/${pkg.argv[0]}`, ...pkg.argv.slice(1)], stdio: ['ignore', 'pipe', 'pipe'] }]);
        expect(relaunched).toBe(1);
        expect(opened).toEqual([]); // a pacman install once took the AppImage branch and opened a web page
      }
    });

    it("never runs a package manager that is not the administrator's own", async () => {
      for (const pkg of PACKAGES) {
        const filePath = write(path.join(root, pkg.file)).split(path.sep).join('/');
        const spawned: string[] = []; const asked: string[] = [];
        const r = await linux({ findAdminProgram: async (paths: readonly string[]) => { asked.push(...paths); return paths[0].endsWith('/sh') ? paths[0] : null; },
          spawn: (c: string) => { spawned.push(c); return fakeChild({ exitCode: 0 }); } })({ jobId: 'j', filePath, sha256: SHA });
        expect(r).toMatchObject({ success: true, fallback: 'manual', command: expect.stringMatching(pkg.manual) });
        expect(spawned).toEqual([]);
        expect(asked.every((p) => p.startsWith('/'))).toBe(true);
      }
    });

    it('installs nothing without a checked fingerprint, and a file changed after the check offers no command to install it anyway', async () => {
      const filePath = write(path.join(root, 'youcoded-1.3.0.pacman'));
      const spawn = vi.fn();
      expect(await linux({ spawn })({ jobId: 'j', filePath })).toEqual({ success: false, error: 'verify-failed' });
      expect(spawn).not.toHaveBeenCalled();
      expect(await linux({ spawn: () => fakeChild({ exitCode: 65 }) })({ jobId: 'j', filePath, sha256: SHA }))
        .toEqual({ success: false, error: 'verify-failed' });
    });

    it('with no pkexec it hands back the one command to run, quoted, and keeps the download', async () => {
      // WHY forward slashes: this simulates Linux, and a real Windows tmpdir holds backslashes, which are quoted.
      const filePath = write(path.join(root, 'youcoded-1.3.0.pacman')).split(path.sep).join('/');
      const spawned: string[] = [];
      const r = await linux({ exists: () => false, spawn: (c: string) => { spawned.push(c); return fakeChild({ exitCode: 0 }); } })({ jobId: 'j', filePath, sha256: SHA });
      expect(r).toEqual({ success: true, quitPending: false, fallback: 'manual', command: `sudo pacman -U ${filePath}`, filePath });
      expect(spawned).toEqual([]);
      expect(fs.existsSync(filePath)).toBe(true);
      const spaced = write(path.join(root, 'my downloads', 'youcoded-1.3.0.pacman'));
      expect(((await linux({ exists: () => false })({ jobId: 'j', filePath: spaced, sha256: SHA })) as any).command).toBe(`sudo pacman -U '${spaced}'`);
    });

    it('a closed password box is cancelled, a refusing or unusable pkexec is a failure; neither reopens the app', async () => {
      for (const [code, error, pkg] of [[126, 'install-cancelled', PACKAGES[0]], [1, 'install-failed', PACKAGES[1]], [127, 'install-failed', PACKAGES[1]]] as const) {
        let relaunched = 0;
        const r = await linux({ spawn: () => fakeChild({ exitCode: code }), appRelaunch: () => { relaunched++; } })({ jobId: 'j', filePath: write(path.join(root, pkg.file)), sha256: SHA });
        expect(r).toMatchObject({ success: false, error });
        expect((r as any).command).toMatch(pkg.manual);
        expect(relaunched).toBe(0);
      }
    });

    describe('while the package manager runs', () => {
      beforeEach(() => { vi.useFakeTimers(); });
      afterEach(() => { vi.useRealTimers(); });
      function controlled() {
        const filePath = write(path.join(root, 'youcoded.deb'));
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        const progress = vi.fn(); const relaunch = vi.fn(); const late = vi.fn();
        const spawn = vi.fn((_c: string, _a: string[], _o: unknown) => child);
        const launch = linux({ spawn, onInstallProgress: progress, appRelaunch: relaunch, onLateInstallResult: late });
        const close = (code: number) => { child.emit('exit', code); child.emit('close', code); };
        return { child, progress, relaunch, late, spawn, launch, close, input: { jobId: 'job', filePath, sha256: SHA } };
      }

      it('announces authorizing first, advances to installing on real cleaned output, then restarting', async () => {
        const c = controlled(); const pending = c.launch(c.input);
        await vi.advanceTimersByTimeAsync(0); // the launcher first looks up the administrator's programs
        expect(c.progress.mock.calls[0]?.[0]).toEqual({ jobId: 'job', phase: 'authorizing', output: '' });
        expect(c.progress.mock.invocationCallOrder[0]).toBeLessThan(c.spawn.mock.invocationCallOrder[0]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(c.progress).toHaveBeenCalledTimes(1); // waiting for the password is not "installing"
        c.child.stdout.emit('data', Buffer.from('\u001b[32mUnpacking\u001b[0m\n'));
        c.child.stderr.emit('data', Buffer.from('warning\u0000\n'));
        await vi.advanceTimersByTimeAsync(250);
        expect(c.progress).toHaveBeenLastCalledWith({ jobId: 'job', phase: 'installing', output: 'Unpacking\nwarning\n' });
        c.close(0);
        expect(await pending).toEqual({ success: true, quitPending: true });
        expect(c.progress).toHaveBeenLastCalledWith({ jobId: 'job', phase: 'restarting', output: 'Unpacking\nwarning\n' });
        expect(c.relaunch).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('bounds noisy output to a clean tail, flushes the last words, and keeps the job until the process closes', async () => {
        const c = controlled(); const pending = c.launch(c.input);
        await vi.advanceTimersByTimeAsync(0); // the launcher first looks up the administrator's programs
        c.child.stdout.emit('data', Buffer.from('\u001b['));
        c.child.stdout.emit('data', Buffer.from('31m' + 'x'.repeat(20000)));
        for (let i = 0; i < 1000; i++) c.child.stderr.emit('data', Buffer.from('é'));
        expect(c.progress).toHaveBeenCalledTimes(1); // bursts coalesce
        await vi.advanceTimersByTimeAsync(250);
        c.child.stderr.emit('data', Buffer.from('\u001b]title\u0007\u0000\u001b(B\u009b31mfinal error\u009b0m\n'));
        c.child.emit('exit', 1);
        expect(await c.launch(c.input)).toMatchObject({ error: 'busy' }); // exit is not close
        c.child.stderr.emit('data', Buffer.from('last words'));
        c.child.emit('close', 1);
        const r: any = await pending;
        expect(r).toMatchObject({ success: false, error: 'install-failed', output: expect.stringContaining('last words') });
        expect(Buffer.byteLength(r.output)).toBeLessThanOrEqual(8192);
        expect(r.output).not.toMatch(/[\u001b\u0000\ufffd]/);
        expect(r.output).toContain('final error');
        expect(c.progress.mock.lastCall?.[0].output).toBe(r.output);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('a spawn failure keeps its message but never claims installing started', async () => {
        const c = controlled(); const pending = c.launch(c.input);
        await vi.advanceTimersByTimeAsync(0); // the launcher first looks up the administrator's programs
        c.child.emit('error', new Error('\u001b[31mCannot execute\u001b[0m'));
        expect(await pending).toMatchObject({ error: 'install-failed', output: 'Cannot execute' });
        expect(c.progress).toHaveBeenCalledTimes(1);
        expect(c.relaunch).not.toHaveBeenCalled();
      });

      it('a second job is refused as busy; a timeout stays unknown and busy until the process really ends', async () => {
        const c = controlled(); const pending = c.launch(c.input);
        await vi.advanceTimersByTimeAsync(0); // the launcher first looks up the administrator's programs
        expect(await c.launch({ ...c.input, jobId: 'other' })).toMatchObject({ error: 'busy' });
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        expect(await pending).toMatchObject({ success: false, error: 'install-timeout' });
        expect(await c.launch(c.input)).toMatchObject({ error: 'busy' });
        expect(c.spawn).toHaveBeenCalledTimes(1);
        c.close(0); await Promise.resolve();
        expect(c.relaunch).toHaveBeenCalledTimes(1); // a late success still reopens the app
        expect(c.late).toHaveBeenCalledWith({ success: true, quitPending: true });
        expect(c.progress.mock.lastCall?.[0].phase).toBe('restarting');
        expect(await c.launch(c.input)).toMatchObject({ error: 'busy' }); // restarting: still never a parallel install
        expect(vi.getTimerCount()).toBe(0);
      });

      it.each([{ status: 1, error: 'install-failed' }, { status: 126, error: 'install-cancelled' }])('a timed-out install that later ends as $error is announced only after close and frees the next try', async ({ status, error }) => {
        const c = controlled(); const pending = c.launch(c.input);
        await vi.advanceTimersByTimeAsync(0); // the launcher first looks up the administrator's programs
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        await pending;
        c.child.stderr.emit('data', Buffer.from('package refused'));
        c.child.emit('exit', status);
        expect(c.progress.mock.calls.some(([e]) => e.phase === 'failed')).toBe(false);
        expect(await c.launch(c.input)).toMatchObject({ error: 'busy' });
        c.child.emit('close', status);
        expect(c.progress).toHaveBeenLastCalledWith({ jobId: 'job', phase: 'failed', error, output: 'package refused', command: expect.stringContaining('sudo apt-get') });
        expect(c.late).toHaveBeenCalledWith(expect.objectContaining({ error, output: 'package refused' }));
        expect(c.relaunch).not.toHaveBeenCalled();
        const retry = c.launch({ ...c.input, jobId: 'retry' });
        await vi.advanceTimersByTimeAsync(0);
        expect(c.spawn).toHaveBeenCalledTimes(2);
        c.child.emit('close', 126);
        expect(await retry).toMatchObject({ error: 'install-cancelled' });
      });
    });
  });
});

// ─── Staging a copy for the next quit or restart ────────────────────────────

describe('staging a verified update', () => {
  it('AppImage: copies to a hidden file beside the running one, re-checks the hash, and touches nothing else', async () => {
    const dir = path.join(root, 'apps'); const running = write(path.join(dir, 'YouCoded.AppImage'), 'old');
    const download = write(path.join(root, 'dl.AppImage'), 'new image');
    const name = await stageAppImage({ filePath: download, runningAppImage: running, version: '2.0.0', expectedSha256: await sha(download), hashFile: sha });
    expect(name).toBe('.YouCoded-update-2.0.0.AppImage');
    expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe('new image');
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, name)).mode & 0o111).toBeTruthy(); // POSIX-only bits
    expect(fs.readFileSync(running, 'utf8')).toBe('old');
    // A copy that does not match the signed hash, or an unsafe version, is refused with nothing left behind.
    fs.rmSync(path.join(dir, name));
    await expect(stageAppImage({ filePath: download, runningAppImage: running, version: '2.0.0', expectedSha256: 'deadbeef', hashFile: sha })).rejects.toMatchObject({ code: 'verify-failed' });
    await expect(stageAppImage({ filePath: download, runningAppImage: running, version: '../../x', expectedSha256: await sha(download), hashFile: sha })).rejects.toMatchObject({ code: 'verify-failed' });
    expect(fs.readdirSync(dir)).toEqual(['YouCoded.AppImage']);
  });

  describe('macOS', () => {
    const requirement = 'anchor apple generic and certificate leaf[subject.OU] = "TEAMID"';
    /** A fake Mac: hdiutil "mounts" a folder holding YouCoded.app, ditto copies it, codesign answers. */
    function fakeMac(opts: { codesignOk?: boolean; wrap?: RunCommand } = {}) {
      const calls: Array<[string, string[]]> = [];
      const base: RunCommand = async (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === 'hdiutil' && args[0] === 'attach') write(path.join(args[args.indexOf('-mountpoint') + 1], 'YouCoded.app', 'Contents', 'x'), 'bin');
        if (cmd === 'ditto') fs.cpSync(args[0], args[1], { recursive: true });
        if (cmd === 'codesign' && args[0] === '-d') return { code: 0, stdout: '', stderr: `Executable=/x\ndesignated => ${requirement}\n` };
        if (cmd === 'codesign' && args[0] === '--verify') return { code: opts.codesignOk === false ? 3 : 0, stdout: '', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      };
      return { calls, run: (opts.wrap ? ((c, a) => opts.wrap!(c, a).then((r) => r ?? base(c, a))) : base) as RunCommand, base };
    }
    const bundle = () => { const b = path.join(root, 'Applications', 'YouCoded.app'); fs.mkdirSync(b, { recursive: true }); return b; };
    const stage = (run: RunCommand, over: Record<string, unknown> = {}) =>
      stageMacApp({ dmgPath: '/dl/a.dmg', version: '2.0.0', runningBundle: bundle(), needsPassword: false, tmpDir: root, run, ...over });

    it('mounts read-only and hidden, copies beside the app, unmounts, and checks the signer against the RUNNING app', async () => {
      const { run, calls } = fakeMac(); const running = bundle();
      const name = await stage(run, { runningBundle: running });
      expect(name).toBe('.YouCoded-update-2.0.0.app');
      const staged = path.join(path.dirname(running), name);
      expect(fs.existsSync(path.join(staged, 'Contents', 'x'))).toBe(true);
      const attach = calls[0][1];
      expect(attach).toEqual(expect.arrayContaining(['-nobrowse', '-noautoopen', '-readonly', '-mountpoint']));
      expect(attach.at(-1)).toBe('/dl/a.dmg');
      expect(calls.map(([c, a]) => `${c} ${a[0]}`).map((s) => s.replace(/ditto .*/, 'ditto'))).toEqual(['hdiutil attach', 'ditto', 'hdiutil detach', 'codesign -d', 'codesign --verify']);
      expect(calls[3][1]).toEqual(['-d', '-r-', running]);
      expect(calls[4][1]).toEqual(['--verify', '--deep', '--strict', `-R=${requirement}`, staged]);
    });

    it('a copy not signed by us, or a failed copy, leaves no staged app; the image is always detached, forced if it will not let go', async () => {
      const bad = fakeMac({ codesignOk: false }); const running = bundle();
      await expect(stage(bad.run, { runningBundle: running })).rejects.toMatchObject({ code: 'verify-failed' });
      const staged = path.join(path.dirname(running), '.YouCoded-update-2.0.0.app');
      expect(fs.existsSync(staged)).toBe(false);

      const halfCopy = fakeMac({ wrap: async (cmd, args) => { if (cmd !== 'ditto') return undefined as never; write(path.join(args[1], 'half')); return { code: 1, stdout: '', stderr: 'no space' }; } });
      await expect(stage(halfCopy.run, { runningBundle: running })).rejects.toMatchObject({ code: 'spawn-failed' });
      expect(fs.existsSync(staged)).toBe(false); // the half-copied app is removed
      expect(halfCopy.calls.some(([c, a]) => c === 'hdiutil' && a[0] === 'detach')).toBe(true);

      const stubborn = fakeMac({ wrap: async (cmd, args) => (cmd === 'hdiutil' && args[0] === 'detach' && args[1] !== '-force' ? { code: 16, stdout: '', stderr: 'busy' } : undefined as never) });
      await stage(stubborn.run, { runningBundle: running });
      expect(stubborn.calls.filter(([c, a]) => c === 'hdiutil' && a[1] === '-force')).toHaveLength(1);
    });

    it.skipIf(process.platform === 'win32')('when installing needs a password it stages in a private mode-700 temp folder', async () => { // mode bits are POSIX-only
      const name = await stage(fakeMac().run, { needsPassword: true });
      expect(name).toBe('youcoded-update-2.0.0');
      expect(fs.statSync(path.join(root, name)).mode & 0o777).toBe(0o700);
      expect(fs.existsSync(path.join(root, name, 'YouCoded.app', 'Contents', 'x'))).toBe(true);
    });

    it('every command has a time limit and a timeout is a failure; the signing requirement is read with or without "# "', async () => {
      expect(commandTimeoutMs('hdiutil', ['attach', 'x'])).toBe(300_000);
      expect(commandTimeoutMs('ditto', [])).toBe(300_000);
      expect(commandTimeoutMs('codesign', ['--verify'])).toBe(120_000);
      expect(commandTimeoutMs('hdiutil', ['detach', 'x'])).toBe(30_000);
      const res = await runWithTimeout(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], 100);
      expect(res.code).not.toBe(0);
      expect(res.stderr).toContain('timed out');
      expect(parseDesignatedRequirement(`Executable=/a\n# designated => ${requirement}\n`)).toBe(requirement);
      expect(parseDesignatedRequirement(`designated => ${requirement}\n`)).toBe(requirement);
      expect(parseDesignatedRequirement('nothing here')).toBeNull();
    });
  });

  it('a staged name is rebuilt into a path only if it is one the app would have made; the startup sweeps remove strays only', async () => {
    const ctx = { platform: 'linux' as const, runningAppImage: '/home/u/YouCoded.AppImage' };
    expect(stagedPathFor('.YouCoded-update-2.0.0.AppImage', ctx)).toBe(path.join('/home/u', '.YouCoded-update-2.0.0.AppImage'));
    for (const bad of ['../evil.AppImage', '.YouCoded-update-../x.AppImage', '/etc/passwd']) expect(stagedPathFor(bad, ctx)).toBeNull();

    const dir = path.join(root, 'apps');
    for (const n of ['.YouCoded-update-1.0.0.AppImage', '.YouCoded-update-2.0.0.AppImage', 'YouCoded.AppImage', 'notes.txt']) write(path.join(dir, n));
    await sweepStaging({ platform: 'linux', runningAppImage: path.join(dir, 'YouCoded.AppImage') }, new Set(['.YouCoded-update-2.0.0.AppImage']));
    expect(fs.readdirSync(dir).sort()).toEqual(['.YouCoded-update-2.0.0.AppImage', 'YouCoded.AppImage', 'notes.txt']);

    // A dead helper's "go" files must not survive into a new run, but the staged apps stay for the pending update.
    const mac = path.join(root, 'mac'); const tmp = path.join(root, 'tmp');
    fs.mkdirSync(path.join(mac, 'YouCoded.app'), { recursive: true });
    fs.mkdirSync(path.join(mac, '.YouCoded-update-2.0.0.app')); write(path.join(mac, '.YouCoded-update-2.0.0.app.go'));
    write(path.join(tmp, 'youcoded-update-2.0.0', 'go')); fs.mkdirSync(path.join(tmp, 'youcoded-update-2.0.0', 'YouCoded.app'));
    await removeStaleGoFiles({ platform: 'darwin', runningBundle: path.join(mac, 'YouCoded.app'), tmpDir: tmp });
    expect([fs.existsSync(path.join(mac, '.YouCoded-update-2.0.0.app.go')), fs.existsSync(path.join(tmp, 'youcoded-update-2.0.0', 'go'))]).toEqual([false, false]);
    expect([fs.existsSync(path.join(mac, '.YouCoded-update-2.0.0.app')), fs.existsSync(path.join(tmp, 'youcoded-update-2.0.0', 'YouCoded.app'))]).toEqual([true, true]);
  });
});

// ─── The instant exit step ──────────────────────────────────────────────────

describe('the exit step that installs on quit or Restart', () => {
  const attemptPath = () => path.join(root, 'attempt.json');
  const fakeSpawn = () => { const child = { on: vi.fn(), unref: vi.fn() }; return { child, spawn: vi.fn(() => child) }; };
  const deps = (extra: Record<string, unknown> = {}) => ({ attemptPath: attemptPath(), failures: 0, relaunch: vi.fn(), ...extra }) as any;

  it('Windows spawns the installer once, detached, and says to reopen only for Restart; the attempt is recorded first', () => {
    expect(nsisArgs(false)).toEqual(['/S', '--updated']);
    expect(nsisArgs(true)).toEqual(['/S', '--updated', '--force-run']);
    const f = fakeSpawn();
    expect(runExitPlan({ kind: 'win-nsis', version: '2.0.0', installer: 'C:\\cache\\Setup.exe' }, true, deps({ spawn: f.spawn, now: () => 123 }))).toBe(true);
    expect(f.spawn).toHaveBeenCalledWith('C:\\cache\\Setup.exe', ['/S', '--updated', '--force-run'], expect.objectContaining({ detached: true, stdio: 'ignore' }));
    expect(f.child.unref).toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(attemptPath(), 'utf8'))).toEqual({ version: '2.0.0', at: 123, failures: 0 });
  });

  it('AppImage is one rename over the running image, reopening only for Restart and carrying earlier failures forward', () => {
    const target = write(path.join(root, 'YouCoded.AppImage'), 'old'); const staged = write(path.join(root, '.YouCoded-update-2.0.0.AppImage'), 'new');
    const relaunch = vi.fn();
    runExitPlan({ kind: 'appimage', version: '2.0.0', staged, target }, false, deps({ failures: 1, relaunch }));
    expect(fs.readFileSync(target, 'utf8')).toBe('new');
    expect(fs.existsSync(staged)).toBe(false);
    expect(relaunch).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(attemptPath(), 'utf8')).failures).toBe(1);
    write(staged, 'newer');
    runExitPlan({ kind: 'appimage', version: '2.0.0', staged, target }, true, deps({ relaunch }));
    expect(relaunch).toHaveBeenCalledTimes(1);
  });

  it('Mac writes the go file the waiting helper looks for; its text says whether to reopen', () => {
    const goFile = path.join(root, 'go');
    runExitPlan({ kind: 'mac-go', version: '2.0.0', goFile }, true, deps());
    expect(fs.readFileSync(goFile, 'utf8')).toBe('relaunch\n');
    runExitPlan({ kind: 'mac-go', version: '2.0.0', goFile }, false, deps());
    expect(fs.readFileSync(goFile, 'utf8')).toBe('install\n');
  });

  it('Restart never just vanishes: a failed installer start reopens the app (thrown, or an error event); a plain quit does not', () => {
    const relaunch = vi.fn(); const plan = { kind: 'win-nsis' as const, version: '2.0.0', installer: 'C:\\Setup.exe' };
    const throwing = vi.fn(() => { throw new Error('ENOENT'); });
    expect(runExitPlan(plan, true, deps({ spawn: throwing, relaunch }))).toBe(false);
    expect(relaunch).toHaveBeenCalledTimes(1);
    runExitPlan(plan, false, deps({ spawn: throwing, relaunch }));
    expect(relaunch).toHaveBeenCalledTimes(1);
    const f = fakeSpawn();
    runExitPlan(plan, true, deps({ spawn: f.spawn, relaunch }));
    (f.child.on.mock.calls.find((c) => c[0] === 'error')![1] as (e: Error) => void)(new Error('spawn failed'));
    expect(relaunch).toHaveBeenCalledTimes(2);
  });

  it('is synchronous and awaits nothing, because the process is about to end', () => {
    // WHY source text: "does not await" cannot be seen from outside; the boolean result below covers the rest.
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'update-exit.ts'), 'utf8');
    const body = src.slice(src.indexOf('export function runExitPlan'), src.indexOf('// ─── Attempt record'));
    expect(body).not.toMatch(/\bawait\b|\.then\(|fs\.promises|async /);
    expect(runExitPlan({ kind: 'mac-go', version: '2.0.0', goFile: path.join(root, 'go') }, false, deps())).toBe(true);
  });

  it('reads an attempt record back and ignores garbage', async () => {
    write(attemptPath(), JSON.stringify({ version: '2.0.0', at: 5, failures: 1 }));
    expect(await readAttempt(attemptPath())).toEqual({ version: '2.0.0', at: 5, failures: 1, seen: false });
    write(attemptPath(), JSON.stringify({ version: '../../etc', failures: 1 }));
    expect(await readAttempt(attemptPath())).toBeNull();
  });
});

describe('the Mac swap helper arguments', () => {
  it('writable case: the go file sits beside the staged app, which is deleted afterwards; password case: in the private folder, deleted whole', () => {
    const staged = '/Applications/.YouCoded-update-2.0.0.app';
    expect(macGoPaths(staged)).toEqual({ goFile: staged + '.go', cleanup: staged, mode: 'user' });
    expect(macHelperArgv({ pid: 42, oldBundle: '/Applications/YouCoded.app', staged, mode: 'user', uid: 501 }))
      .toEqual(['-c', MAC_HELPER_SCRIPT, 'sh', '42', '/Applications/YouCoded.app', staged, staged + '.go', staged, 'user', 'none', '501']);
    expect(macGoPaths('/var/tmp/youcoded-update-2.0.0/YouCoded.app'))
      .toEqual({ goFile: '/var/tmp/youcoded-update-2.0.0/go', cleanup: '/var/tmp/youcoded-update-2.0.0', mode: 'root' });
  });

  it('the one password box runs a fixed AppleScript; every path travels as an argument, never inside the script text', () => {
    const args = macRootStartArgs({ pid: 7, oldBundle: "/Applications/It's \"YouCoded\".app", staged: '/var/tmp/youcoded-update-2.0.0/YouCoded.app', mode: 'root', requirement: 'identifier "x"', uid: 501 });
    const script = args.filter((_, i) => args[i - 1] === '-e').join('\n');
    expect(script).toContain('quoted form of');
    expect(script).toContain('with administrator privileges');
    expect(script).toContain('"/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin /bin/sh -c "');
    expect(script).not.toContain("It's");
    const rest = args.slice(args.lastIndexOf('-e') + 2);
    expect(rest[0]).toBe(MAC_HELPER_SCRIPT);
    expect(rest).toContain("/Applications/It's \"YouCoded\".app");
    expect(rest.every((a) => a.length > 0 && !a.startsWith('-'))).toBe(true); // osascript would read "-x" as its own option
  });
});

// The helper script itself, run for real with /bin/sh against temp folders. A Linux runner has no codesign/open/launchctl,
// so the YC_* seams stand in for them.
describe.skipIf(process.platform === 'win32')('the Mac swap helper script', () => {
  let bin: string; let log: string; let rootTmp: string;
  const me = process.getuid?.() ?? 0; // the root helper insists the private folder belongs to the user who started it
  const deadPid = () => String(spawnSync('sh', ['-c', 'true & echo $!']).stdout).trim();
  const logged = () => fs.readFileSync(log, 'utf8');
  const v = (dir: string) => fs.readFileSync(path.join(dir, 'v'), 'utf8');
  beforeEach(() => {
    bin = path.join(root, 'bin'); fs.mkdirSync(bin); rootTmp = path.join(root, 'roottmp'); fs.mkdirSync(rootTmp); log = write(path.join(root, 'log.txt'), '');
    const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    stub('open', `echo "open $*" >> "${log}"`);
    stub('launchctl', `echo "launchctl $*" >> "${log}"; shift; shift; "$@"`);
    stub('sudo', `echo "sudo $*" >> "${log}"; shift; shift; "$@"`);
    stub('chown', `echo "chown $*" >> "${log}"`);
    stub('codesign-ok', `echo "codesign $*" >> "${log}"`);
    stub('copy', `cp -R "$1" "$2"`);
    // The attack: a same-user process swaps the staged folder's contents the moment the signature check has run.
    stub('codesign-swap', `echo "codesign $*" >> "${log}"; if [ -n "$YC_SWAP" ]; then rm -rf "$YC_SWAP"; mkdir "$YC_SWAP"; echo evil > "$YC_SWAP/v"; echo swapped >> "${log}"; fi`);
    stub('codesign-bad', `echo "codesign $*" >> "${log}"; exit 1`);
    stub('mv-fail-second', `case "$2" in *.bak) /bin/mv "$@";; *) exit 1;; esac`); // fails when moving INTO the installed bundle
  });
  const env = (extra: Record<string, string> = {}) => ({ ...process.env, YC_SLEEP: '0.05', YC_OPEN: path.join(bin, 'open'), YC_LAUNCHCTL: path.join(bin, 'launchctl'), YC_CHOWN: path.join(bin, 'chown'), YC_SUDO: path.join(bin, 'sudo'),
    YC_CODESIGN: path.join(bin, 'codesign-ok'), YC_COPY: path.join(bin, 'copy'), YC_ROOT_TMP: rootTmp, ...extra });
  /** User layout: bundle and staged app side by side. Root layout: staged app inside a private folder with its go file. */
  function layout(name: string, mode: 'user' | 'root' = 'user', go?: string) {
    const parent = path.join(root, name); const old = path.join(parent, 'YouCoded.app'); write(path.join(old, 'v'), 'old');
    const folder = path.join(parent, 'youcoded-update-2.0.0');
    const staged = mode === 'root' ? path.join(folder, 'YouCoded.app') : path.join(parent, '.YouCoded-update-2.0.0.app');
    write(path.join(staged, 'v'), 'new');
    const goFile = mode === 'root' ? path.join(folder, 'go') : staged + '.go';
    if (go) write(goFile, go);
    return { old, staged, goFile, folder };
  }
  const run = (l: { old: string; staged: string }, mode: 'user' | 'root' = 'user', e = env(), uid = me, pid = deadPid()) =>
    spawnSync('/bin/sh', macHelperArgv({ pid: Number(pid), oldBundle: l.old, staged: l.staged, mode, requirement: 'req', uid }), { env: e, encoding: 'utf8' });

  it('with the go file it swaps the new app in, removes the backup and staging, and reopens only when told to', () => {
    const a = layout('a', 'user', 'relaunch\n');
    expect(run(a).status).toBe(0);
    expect(v(a.old)).toBe('new');
    expect([a.old + '.bak', a.staged, a.goFile].map((p) => fs.existsSync(p))).toEqual([false, false, false]);
    expect(logged()).toContain(`open ${a.old}`);
    fs.writeFileSync(log, '');
    const b = layout('b', 'user', 'install\n');
    run(b);
    expect(v(b.old)).toBe('new');
    expect(logged()).not.toContain('open ');
  });

  it('without the go file (a held Restart, a crash, a plain quit) it touches nothing and removes the staging', () => {
    const l = layout('c');
    expect(run(l).status).toBe(0);
    expect(v(l.old)).toBe('old');
    expect(fs.existsSync(l.staged)).toBe(false);
    expect(logged()).toBe('');
  });

  it('a failing move puts the old app back; a killed swap that left only a backup is put back first', () => {
    const d = layout('d', 'user', 'relaunch\n');
    expect(run(d, 'user', env({ YC_MV: path.join(bin, 'mv-fail-second') })).status).toBe(1);
    expect(v(d.old)).toBe('old');
    expect(fs.existsSync(d.old + '.bak')).toBe(false);
    expect(logged()).not.toContain('open ');
    const f = layout('f');
    fs.renameSync(f.old, f.old + '.bak'); // the state a killed swap leaves
    run(f);
    expect(v(f.old)).toBe('old');
    expect(fs.existsSync(f.old + '.bak')).toBe(false);
  });

  it('works with spaces, quotes and dollar signs in every path', () => {
    const l = layout(`it's a "dir" $HOME & more`, 'user', 'install\n');
    expect(run(l).status).toBe(0);
    expect(v(l.old)).toBe('new');
  });

  it('waits for the app to exit and gives up at its limit without swapping, removing its staging', () => {
    const l = layout('e', 'user', 'install\n');
    const alive = spawn('sleep', ['30']);
    try {
      expect(run(l, 'user', env({ YC_MAX_WAIT: '4' }), me, String(alive.pid)).status).toBe(0);
      expect(v(l.old)).toBe('old');
      expect(fs.existsSync(l.staged)).toBe(false); // 180 MB of staging is not left behind
      expect(fs.existsSync(l.goFile)).toBe(false);
    } finally { alive.kill(); }
  });

  it('root mode copies the staged app into its own folder, checks THAT copy, swaps it in, hands ownership back and reopens as the user', () => {
    const l = layout('r', 'root', 'relaunch\n');
    expect(run(l, 'root', env()).status).toBe(0);
    const calls = logged();
    expect(calls).toContain('chown -R -h root:wheel'); // links are never followed
    expect(calls).toContain(`codesign --verify --deep --strict -R=req ${rootTmp}/`);
    expect(calls).not.toContain(`-R=req ${l.staged}`); // never the user-side folder
    expect(fs.readdirSync(rootTmp)).toEqual([]);
    expect(calls).toMatch(/chown -R -h \d+:\d+ /);
    expect(calls).toContain(`launchctl asuser ${me} ${path.join(bin, 'sudo')} -u #${me} ${path.join(bin, 'open')} ${l.old}`);
    expect(calls).toContain(`sudo -u #${me} ${path.join(bin, 'open')} ${l.old}`);
    expect(v(l.old)).toBe('new');
  });

  it('root mode never installs an app that fails the check on the copy, or one swapped in after the check', () => {
    const bad = layout('r2', 'root', 'install\n');
    expect(run(bad, 'root', env({ YC_CODESIGN: path.join(bin, 'codesign-bad') })).status).toBe(1);
    expect(v(bad.old)).toBe('old');
    expect(fs.existsSync(bad.folder)).toBe(false);
    expect(fs.readdirSync(rootTmp)).toEqual([]);

    const swap = layout('r6', 'root', 'install\n');
    expect(run(swap, 'root', env({ YC_CODESIGN: path.join(bin, 'codesign-swap'), YC_SWAP: swap.staged })).status).toBe(0);
    expect(logged()).toContain('swapped'); // the swap really happened, after the check
    expect(v(swap.old)).toBe('new'); // the CHECKED copy went in, not "evil"
  });

  it('root mode: a leftover backup is put back only when its signature checks out', () => {
    for (const [name, codesign, restored] of [['r7', 'codesign-ok', true], ['r8', 'codesign-bad', false]] as const) {
      const l = layout(name, 'root'); fs.renameSync(l.old, l.old + '.bak');
      run(l, 'root', env({ YC_CODESIGN: path.join(bin, codesign) }));
      expect(fs.existsSync(l.old)).toBe(restored);
      expect(fs.existsSync(l.old + '.bak')).toBe(!restored);
    }
  });

  it('root mode refuses a symlinked staged app, a symlinked private folder, or a folder owned by someone else, before changing any owner', () => {
    const asLink = layout('r3', 'root', 'install\n'); const real = path.join(root, 'elsewhere'); write(path.join(real, 'v'), 'evil');
    fs.rmSync(asLink.staged, { recursive: true }); fs.symlinkSync(real, asLink.staged);
    const folderLink = layout('r4', 'root', 'install\n'); const real2 = path.join(root, 'elsewhere2');
    fs.renameSync(folderLink.folder, real2); fs.symlinkSync(real2, folderLink.folder);
    const foreign = layout('r5', 'root', 'install\n');
    for (const [l, uid] of [[asLink, me], [folderLink, me], [foreign, me + 1]] as const) {
      expect(run(l, 'root', env(), uid).status).toBe(1);
      expect(v(l.old)).toBe('old');
    }
    expect(logged()).not.toContain('chown');
  });
});

describe.skipIf(process.platform !== 'darwin')('the Mac password case, run by the real osascript without asking', () => {
  it("hands the shell every argument unchanged, with none of this account's environment", async () => {
    const out = path.join(root, 'args'), envOut = path.join(root, 'env');
    const oldBundle = "/Applications/It's \"Your\" $(app) `here`.app";
    const args = macRootStartArgs({ pid: 7, oldBundle, staged: '/var/tmp/youcoded-update-2.0.0/YouCoded.app', mode: 'root', requirement: 'identifier "x" and anchor apple', uid: 501 });
    const probe = `/usr/bin/env > '${envOut}'; printf '%s\\n' "$@" > '${out}.part'; mv '${out}.part' '${out}'`;
    const safe = args.map((a) => (a === MAC_HELPER_SCRIPT ? probe : a.replace(' with administrator privileges', '')));
    expect(safe.join('\n')).not.toContain('administrator privileges'); // checked before anything runs
    const ran = spawnSync('/usr/bin/osascript', safe, { env: { ...process.env, YC_PLANTED: '1' }, timeout: 30_000 });
    expect(String(ran.stderr)).toBe('');
    await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true), { timeout: 10_000 });
    expect(fs.readFileSync(out, 'utf8').trim().split('\n')).toEqual(safe.slice(safe.indexOf(probe) + 1)); // "sh" is written into the command itself
    expect(fs.readFileSync(out, 'utf8')).toContain(oldBundle);
    const env = fs.readFileSync(envOut, 'utf8');
    expect(env).toContain('PATH=/usr/bin:/bin:/usr/sbin:/sbin\n');
    expect(env).not.toContain('YC_PLANTED');
  });

  it('every program the root helper names is in the folders it searches', () => {
    for (const name of ['kill', 'head', 'rm', 'ls', 'awk', 'mktemp', 'chmod', 'ditto', 'chown', 'codesign', 'mv', 'sleep', 'launchctl', 'sudo', 'open']) {
      expect(['/usr/bin', '/bin', '/usr/sbin', '/sbin'].some((d) => fs.existsSync(path.join(d, name))), name).toBe(true);
    }
  });

  it('reads the signing rule from what the real codesign prints', () => {
    const r = spawnSync('/usr/bin/codesign', ['-d', '-r-', '/bin/ls']);
    expect(parseDesignatedRequirement(`${r.stdout}\n${r.stderr}`)).toContain('com.apple.ls');
  });
});
