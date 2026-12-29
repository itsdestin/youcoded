// The super-host's own AppImage: the download, signature and hash chain against a fake release, the copy, the re-extract script, the unit, and the replacement by an update.
import { itNotOnWindows } from '../platform-marks';   // an AppImage and its start script are Linux only
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { AppImageDownloadError, appImageLayout, downloadOfficialAppImage, installAppImageFile, PRE_START_SCRIPT, readSkippedVersion, writePreStart, type AppImageSourceDeps } from '../../src/main/headless/superhost-appimage';
import { skippedRelease } from '../../src/main/headless/superhost-night-update';
import { createUpdateInstaller } from '../../src/main/update-installer';
import { stageAppImage } from '../../src/main/update-staging';
import { runExitPlan } from '../../src/main/update-exit';
import { hashFileSha256 } from '../../src/main/update-manifest-verify';
import { unitText } from '../../src/main/headless/superhost-unit';
import { prepareAppImage, runCli, selfUpdateLines, type CliEnv } from '../../src/main/headless/superhost-cli';
import { tmp } from './helpers';

// The failed-start tests read the computer's running time from /proc/uptime, as the start script does: Linux only.
const itOnLinux = it.skipIf(process.platform !== 'linux');
const BASE = 'https://github.com/itsdestin/youcoded/releases/download';
/** A tiny stand-in AppImage: a shell script that, like the real one, unpacks itself into ./squashfs-root when asked. The word inside says which version it is. */
const fakeAppImage = (version: string): Buffer => Buffer.from(`#!/bin/sh
if [ "$1" = "--appimage-extract" ]; then mkdir -p squashfs-root/resources && printf '#!/bin/sh\\necho ${version}\\n' > squashfs-root/youcoded && chmod 755 squashfs-root/youcoded && : > squashfs-root/resources/app.asar; exit 0; fi
echo ${version}
`);

/** A fake release listing + signed files. `tamper` changes one thing so a check must fail. */
function fakeRelease(o: { version: string; tamper?: 'signature' | 'file' | 'wrong-tag' | 'none-signed' } ) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const name = `YouCoded-${o.version}.AppImage`;
  const file = fakeAppImage(o.version);
  const manifest = Buffer.from(JSON.stringify({ version: o.tamper === 'wrong-tag' ? '9.9.9' : o.version, assets: [{ name, size: file.length, sha256: crypto.createHash('sha256').update(file).digest('hex') }] }));
  const sig = crypto.sign(null, manifest, privateKey);
  if (o.tamper === 'signature') sig[0] ^= 0xff;
  const served = o.tamper === 'file' ? Buffer.concat([file, Buffer.from('x')]) : file;
  const assets = [{ name, browser_download_url: `${BASE}/v${o.version}/${name}` }, { name: 'youcoded-release.json', browser_download_url: `${BASE}/v${o.version}/youcoded-release.json` }, { name: 'youcoded-release.json.sig', browser_download_url: `${BASE}/v${o.version}/youcoded-release.json.sig` }];
  const listing = [{ tag_name: `v${o.version}`, draft: false, prerelease: /-/.test(o.version), html_url: 'x', assets: o.tamper === 'none-signed' ? assets.slice(0, 1) : assets }];
  const bodies = new Map<string, Buffer>([[assets[0].browser_download_url, served], [assets[1].browser_download_url, manifest], [assets[2].browser_download_url, sig]]);
  const L = 'https://github.com/itsdestin/youcoded/releases/latest/download';
  const withDirectLinks = (): void => { bodies.set(`${L}/youcoded-release.json`, manifest); bodies.set(`${L}/youcoded-release.json.sig`, sig); };
  return { listing, bodies, publicKeyPem, withDirectLinks };
}

/** The same scripted-response trick the download engine's own tests use: a fake `https.get` that answers from a table. */
function fakeGet(bodies: Map<string, Buffer>) {
  return (url: string, cb: (res: any) => void) => {
    const req = new EventEmitter() as any; req.destroy = () => undefined;
    setImmediate(() => {
      const b = bodies.get(url);
      if (!b) { req.emit('error', new Error('no script')); return; }
      const res = new EventEmitter() as any; res.statusCode = 200; res.headers = { 'content-length': String(b.length) }; res.resume = () => undefined;
      cb(res); setImmediate(() => { res.emit('data', b); res.emit('end'); });
    });
    return req;
  };
}

const depsFor = (rel: ReturnType<typeof fakeRelease>, over: Partial<AppImageSourceDeps> = {}): AppImageSourceDeps => ({
  arch: 'x64', currentVersion: '0.0.0', say: () => undefined, sleep: async () => undefined, publicKeyPem: rel.publicKeyPem,
  getJson: async () => rel.listing,
  fetchBuffer: async (url) => { const b = rel.bodies.get(url); if (!b) throw new Error('404'); return b; },
  download: async (url, dir) => (await createUpdateInstaller({ cacheDir: dir, platform: 'linux', httpsGet: fakeGet(rel.bodies) as never, onProgress: () => undefined }).startDownload(url)).filePath,
  ...over,
});

describe('downloading the official AppImage for a package install', () => {
  it('downloads the newest release and checks signature, size and hash with the app\'s own check', async () => {
    const rel = fakeRelease({ version: '1.4.0' });
    const dir = tmp('dl-');
    const r = await downloadOfficialAppImage(depsFor(rel), dir);
    expect(r.version).toBe('1.4.0');
    expect(fs.readFileSync(r.file).equals(fakeAppImage('1.4.0'))).toBe(true);
  });
  it('refuses a forged signature, a changed file, a wrong version and an unsigned release, and keeps nothing', async () => {
    for (const [tamper, why] of [['signature', 'bad-signature'], ['file', 'bad-file'], ['wrong-tag', 'bad-file'], ['none-signed', 'no-release']] as const) {
      const dir = tmp('dl-bad-');
      await expect(downloadOfficialAppImage(depsFor(fakeRelease({ version: '1.4.0', tamper })), dir)).rejects.toMatchObject({ why });
      expect(fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.AppImage')) : []).toEqual([]);
    }
  });
  it('names a download that cannot be reached, and refuses an ARM computer before any download', async () => {
    const rel = fakeRelease({ version: '1.4.0' });
    await expect(downloadOfficialAppImage(depsFor(rel, { getJson: async () => { throw new Error('offline'); } }), tmp('dl-'))).rejects.toMatchObject({ why: 'network' });
    let asked = 0;
    await expect(downloadOfficialAppImage(depsFor(rel, { arch: 'arm64', getJson: async () => { asked++; return rel.listing; } }), tmp('dl-'))).rejects.toBeInstanceOf(AppImageDownloadError);
    expect(asked).toBe(0);
  });
});

describe('the download avoids the hourly-limited listing and has a version floor', () => {
  it('uses the plain download links when they work, and never asks the listing', async () => {
    const rel = fakeRelease({ version: '1.4.0' }); rel.withDirectLinks();
    let listed = 0;
    const got = await downloadOfficialAppImage(depsFor(rel, { getJson: async () => { listed++; throw new Error('http 403'); } }), tmp('dl-'));
    expect(got.version).toBe('1.4.0'); expect(listed).toBe(0);
  });
  it('tries a failing link again after a wait, and falls back to the listing when the links are not there', async () => {
    const rel = fakeRelease({ version: '1.4.0' }); rel.withDirectLinks();
    const waits: number[] = []; let fails = 2;
    const base = depsFor(rel);
    const got = await downloadOfficialAppImage({ ...base, sleep: async (ms) => { waits.push(ms); }, fetchBuffer: async (u, m) => { if (fails-- > 0) throw new Error('http 403'); return base.fetchBuffer(u, m); } }, tmp('dl-'));
    expect(got.version).toBe('1.4.0'); expect(waits.length).toBeGreaterThan(0);
    const plain = fakeRelease({ version: '1.4.0' });          // no plain links: the listing is used
    expect((await downloadOfficialAppImage(depsFor(plain), tmp('dl-'))).version).toBe('1.4.0');
  });
  it('refuses a signed release older than the running app, and accepts the same version', async () => {
    const old = fakeRelease({ version: '1.0.0' }); old.withDirectLinks();
    await expect(downloadOfficialAppImage(depsFor(old, { currentVersion: '1.2.0' }), tmp('dl-'))).rejects.toMatchObject({ why: 'bad-file' });
    const same = fakeRelease({ version: '1.2.0' }); same.withDirectLinks();
    expect((await downloadOfficialAppImage(depsFor(same, { currentVersion: '1.2.0' }), tmp('dl-'))).version).toBe('1.2.0');
    const viaList = fakeRelease({ version: '1.0.0' });
    await expect(downloadOfficialAppImage(depsFor(viaList, { currentVersion: '1.2.0' }), tmp('dl-'))).rejects.toMatchObject({ why: 'bad-file' });
  });
});

describe('the super-host copy: stable path, extract before every start, replaced by an update', () => {
  const sh = (file: string, ...args: string[]) => execFileSync('/bin/sh', [file, ...args], { encoding: 'utf8' });
  itNotOnWindows('copies an AppImage to the stable path once and never onto itself', async () => {
    const home = tmp('home-'); const l = appImageLayout(home, path.join(home, 'ud'));
    expect(l.target).toBe(path.join(home, '.local', 'bin', 'YouCoded.AppImage'));
    const src = path.join(tmp('src-'), 'Downloaded.AppImage'); fs.writeFileSync(src, fakeAppImage('1.0.0'), { mode: 0o644 });
    await installAppImageFile(src, l.target);
    expect(fs.statSync(l.target).mode & 0o777).toBe(0o755);
    await installAppImageFile(l.target, l.target);
    expect(fs.readdirSync(path.dirname(l.target))).toEqual(['YouCoded.AppImage']);
  });
  itNotOnWindows('the start script unpacks when there is no copy or the AppImage is newer, and does nothing otherwise', async () => {
    const home = tmp('home-'); const l = appImageLayout(home, path.join(home, 'ud'));
    fs.mkdirSync(path.dirname(l.target), { recursive: true }); fs.writeFileSync(l.target, fakeAppImage('1.0.0'), { mode: 0o755 });
    await writePreStart(l.preStart);
    expect(fs.readFileSync(l.preStart, 'utf8')).toBe(PRE_START_SCRIPT);
    sh(l.preStart, l.target, l.appDir);
    expect(execFileSync(l.exec, { encoding: 'utf8' }).trim()).toBe('1.0.0');
    const marker = path.join(l.appDir, '.from-appimage'); const first = fs.statSync(marker).mtimeMs;
    sh(l.preStart, l.target, l.appDir);                              // same file: nothing happens
    expect(fs.statSync(marker).mtimeMs).toBe(first);
    expect(fs.existsSync(`${l.appDir}.new`)).toBe(false);
  });
  itNotOnWindows('an update that renames a new file over the AppImage is picked up by the next start, in the same place', async () => {
    const home = tmp('home-'); const l = appImageLayout(home, path.join(home, 'ud'));
    fs.mkdirSync(path.dirname(l.target), { recursive: true }); fs.writeFileSync(l.target, fakeAppImage('1.0.0'), { mode: 0o755 });
    await writePreStart(l.preStart); sh(l.preStart, l.target, l.appDir);
    // the update code's own steps: stage beside the running file, then the exit step renames it over
    const dl = path.join(tmp('upd-'), 'YouCoded-2.0.0.AppImage'); fs.writeFileSync(dl, fakeAppImage('2.0.0'));
    const staged = await stageAppImage({ filePath: dl, version: '2.0.0', runningAppImage: l.target, expectedSha256: await hashFileSha256(dl), hashFile: hashFileSha256 });
    expect(fs.readdirSync(path.dirname(l.target)).sort()).toEqual([staged, 'YouCoded.AppImage'].sort());
    const warnings: string[] = [];
    expect(runExitPlan({ kind: 'appimage', version: '2.0.0', staged: path.join(path.dirname(l.target), staged), target: l.target }, true, { attemptPath: path.join(tmp('att-'), 'attempt.json'), failures: 0, relaunch: () => undefined, warn: (m) => warnings.push(m) })).toBe(true);
    expect(fs.readdirSync(path.dirname(l.target))).toEqual(['YouCoded.AppImage']);
    fs.utimesSync(l.target, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));   // the rename gave it a fresh time; make the order certain on a coarse clock
    sh(l.preStart, l.target, l.appDir);
    expect(execFileSync(l.exec, { encoding: 'utf8' }).trim()).toBe('2.0.0');
  });
  itNotOnWindows('a new file that cannot be unpacked leaves the old copy running, and with no old copy the previous file is put back', async () => {
    const home = tmp('home-'); const l = appImageLayout(home, path.join(home, 'ud'));
    fs.mkdirSync(path.dirname(l.target), { recursive: true }); fs.writeFileSync(l.target, fakeAppImage('1.0.0'), { mode: 0o755 });
    await writePreStart(l.preStart); sh(l.preStart, l.target, l.appDir);
    // an update that arrives corrupt (it cannot unpack)
    fs.writeFileSync(l.target, '#!/bin/sh\nexit 7\n', { mode: 0o755 }); fs.utimesSync(l.target, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    expect(() => sh(l.preStart, l.target, l.appDir)).not.toThrow();              // start-up still goes ahead
    expect(execFileSync(l.exec, { encoding: 'utf8' }).trim()).toBe('1.0.0');       // on the old copy
    expect(fs.existsSync(`${l.appDir}.new`)).toBe(false);
    // no old copy at all, but a previous file is kept beside the new one
    fs.rmSync(l.appDir, { recursive: true });
    fs.writeFileSync(`${l.target}.prev`, fakeAppImage('0.9.0'), { mode: 0o755 });
    expect(() => sh(l.preStart, l.target, l.appDir)).not.toThrow();
    expect(execFileSync(l.exec, { encoding: 'utf8' }).trim()).toBe('0.9.0');
    expect(fs.existsSync(l.rolledBack)).toBe(true);
  });
  itNotOnWindows('the unit runs the extracted copy, unpacks first, names the AppImage for the update code and restarts after any exit', () => {
    const l = appImageLayout('/home/u', '/home/u/.local/share/youcoded-superhost');
    const t = unitText({ nodePath: '/x', launcherPath: '/x.js', userDataDir: '/home/u/.local/share/youcoded-superhost', appImage: { file: l.target, exec: l.exec, launcher: l.launcher, preStart: l.preStart, appDir: l.appDir } });
    expect(t).toContain(`ExecStart="${l.exec}" "${l.launcher}" start`);
    expect(t).toContain(`ExecStartPre=/bin/sh "${l.preStart}" "${l.target}" "${l.appDir}"`);
    expect(t).toContain(`Environment="APPIMAGE=${l.target}"`);
    expect(t).toContain('Environment=YOUCODED_SUPERHOST_UPDATES=1');
    expect(t).toContain('Environment=ELECTRON_RUN_AS_NODE=1');
    expect(t).toContain('Restart=always');
    expect(t).toContain(`ExecStopPost=-/bin/sh "${l.preStart}" "${l.target}" "${l.appDir}" stopped`);
    expect(t).toContain('RestartPreventExitStatus=3');
    expect(t).toContain('TimeoutStartSec=15min');
  });
});

describe('setup puts the super-host copy in place', () => {
  const sh = (file: string, ...args: string[]) => execFileSync('/bin/sh', [file, ...args], { encoding: 'utf8' });
  const env = (root: string, extra: Record<string, string> = {}): CliEnv => {
    const run = async (cmd: string, args: string[]) => { try { return { code: 0, out: execFileSync(cmd, args, { encoding: 'utf8' }) }; } catch { return { code: 1, out: '' }; } };
    return { env: { HOME: path.join(root, 'home'), XDG_DATA_HOME: path.join(root, 'data'), XDG_CONFIG_HOME: path.join(root, 'cfg'), ...extra }, home: path.join(root, 'home'), nodePath: '/x', launcherPath: '/x.js', platform: 'linux', arch: 'x64', run };
  };
  itNotOnWindows('from a package: says the installed app stays, downloads and verifies the official copy, installs and unpacks it', async () => {
    const root = tmp('setup-pkg-'); const rel = fakeRelease({ version: '1.4.0' }); const out: string[] = [];
    const c: CliEnv = { ...env(root), appImageSource: depsFor(rel) };
    const l = appImageLayout(c.home, superHostPathsOf(c));
    expect(await prepareAppImage(c, l, { readLine: async () => null, print: (x) => out.push(x), sleep: async () => undefined })).toBe(true);
    expect(out).toEqual(['Your installed YouCoded stays as it is. The super-host uses its own copy, which updates itself.']);
    expect(fs.readFileSync(l.target).equals(fakeAppImage('1.4.0'))).toBe(true);
    expect(execFileSync(l.exec, { encoding: 'utf8' }).trim()).toBe('1.4.0');
    expect(fs.existsSync(path.join(superHostPathsOf(c), 'download'))).toBe(false);          // the download folder is cleaned up
  });
  itNotOnWindows('from an AppImage: copies that file, downloads nothing and does not say the package line', async () => {
    const root = tmp('setup-ai-'); const src = path.join(tmp('src-'), 'YouCoded-3.0.0.AppImage'); fs.writeFileSync(src, fakeAppImage('3.0.0'), { mode: 0o755 });
    const c: CliEnv = { ...env(root, { APPIMAGE: src }), appImageSource: { getJson: async () => { throw new Error('must not download'); } } };
    const l = appImageLayout(c.home, superHostPathsOf(c)); const out: string[] = [];
    expect(await prepareAppImage(c, l, { readLine: async () => null, print: (x) => out.push(x), sleep: async () => undefined })).toBe(true);
    expect(out).toEqual([]);
    expect(execFileSync(l.exec, { encoding: 'utf8' }).trim()).toBe('3.0.0');
  });
  it('a failed or refused download stops setup with what to do and leaves nothing installed', async () => {
    for (const [tamper, line] of [['signature', 'The download did not pass its safety check, so it was not used.']] as const) {
      const root = tmp('setup-bad-'); const c: CliEnv = { ...env(root), appImageSource: depsFor(fakeRelease({ version: '1.4.0', tamper })) }; const out: string[] = [];
      const l = appImageLayout(c.home, superHostPathsOf(c));
      expect(await prepareAppImage(c, l, { readLine: async () => null, print: (x) => out.push(x), sleep: async () => undefined })).toBe(false);
      expect(out).toContain(line); expect(out).toContain('Nothing was changed. Run setup again later.');
      expect(fs.existsSync(l.target)).toBe(false);
    }
    const root = tmp('setup-off-'); const out: string[] = [];
    const c: CliEnv = { ...env(root), appImageSource: depsFor(fakeRelease({ version: '1.4.0' }), { getJson: async () => { throw new Error('offline'); } }) };
    expect(await prepareAppImage(c, appImageLayout(c.home, superHostPathsOf(c)), { readLine: async () => null, print: (x) => out.push(x), sleep: async () => undefined })).toBe(false);
    expect(out).toContain('Check the internet connection, then run setup again.');
  });
  it('on an ARM computer setup says plainly that it is not supported yet and starts nothing', async () => {
    const root = tmp('setup-arm-'); const out: string[] = []; let started = 0;
    const code = await runCli(['setup'], { ...env(root), arch: 'arm64', startBackend: async () => { started++; } }, { readLine: async () => null, print: (x) => out.push(x), sleep: async () => undefined });
    expect(code).toBe(1); expect(started).toBe(0);
    expect(out).toEqual(['This computer is not supported yet.', 'The super-host needs an Intel or AMD computer for now.']);
    expect(fs.existsSync(path.join(root, 'data'))).toBe(false);
  });
  /** The service's life as systemd runs it: the start script before every start, the same script after every stop with systemd's words for how it ended. */
  const box = async () => {
    const root = tmp('life-'); const c = env(root); const l = appImageLayout(c.home, superHostPathsOf(c));
    fs.mkdirSync(path.dirname(l.target), { recursive: true }); fs.writeFileSync(l.target, fakeAppImage('1.0.0'), { mode: 0o755 });
    await writePreStart(l.preStart);
    const start = () => sh(l.preStart, l.target, l.appDir);
    const stop = (result: string, code = '', status = '') => execFileSync('/bin/sh', [l.preStart, l.target, l.appDir, 'stopped'], { env: { ...process.env, SERVICE_RESULT: result, EXIT_CODE: code, EXIT_STATUS: status } });
    // the computer's own running time (never the calendar clock): the same number the start script reads
    const uptime = () => Math.floor(Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]));
    const up = (secsAgo = 0) => fs.writeFileSync(`${l.appDir}.ready`, `${Math.max(1, uptime() - secsAgo)}\n`);   // the process says it is up; never before this computer was switched on
    const healthy = () => sh(l.preStart, l.target, l.appDir, 'healthy');                             // ...and has stayed up two minutes
    /** It was started long ago by the calendar: says nothing about whether it ever came up. */
    const startedLongAgo = () => { const [, id] = fs.readFileSync(`${l.appDir}.started`, 'utf8').trim().split(' '); fs.writeFileSync(`${l.appDir}.started`, `${Math.floor(Date.now() / 1000) - 3600} ${id}\n`); };
    /** An update renames a new file over the AppImage. The clock is nudged so "newer" holds on a coarse filesystem. */
    let tick = 1;
    const update = (version: string) => { const next = `${l.target}.upd`; fs.writeFileSync(next, fakeAppImage(version), { mode: 0o755 }); const t = new Date(Date.now() + 5_000 * tick++); fs.utimesSync(next, t, t); fs.renameSync(next, l.target); };
    const runs = () => execFileSync(l.exec, { encoding: 'utf8' }).trim();
    return { c, l, start, stop, up, healthy, startedLongAgo, update, runs };
  };

  itOnLinux('deliberate stops, reboots, setup unpacking and an outside kill of a running super-host never count as a failed start', async () => {
    const b = await box();
    b.start(); b.up(600); b.healthy(); b.stop('success', 'killed', 'TERM');
    b.update('2.0.0');
    for (let i = 0; i < 4; i++) {
      b.start();                                                   // setup's own unpack run: nothing is stopped after it
      b.start(); b.stop('success', 'killed', 'TERM');              // stopped before it was up (stop, reboot)
      b.start(); b.up(); b.stop('success', 'exited', '0');         // stop / reboot of a running one
      b.start(); b.up(); b.stop('success', 'killed', 'TERM');      // outside kill -TERM
      b.start(); b.up(); b.stop('signal', 'killed', 'KILL');       // outside kill -KILL
      b.start(); b.up(600); b.stop('exit-code', 'exited', '1');    // it was up for ten minutes: not a start failure
      b.start(); b.stop('exit-code', 'exited', '3');               // refused on purpose
      b.start(); b.stop('exit-code', 'exited', '4');               // the password keeper is locked: retried, not the version's fault
    }
    b.start();
    expect(b.runs()).toBe('2.0.0');
    expect(fs.existsSync(b.l.rolledBack)).toBe(false);
  });

  // Review F1: "good" used to be measured from BEFORE unpacking, so a broken build that was slow to unpack, or hung and then crashed, was saved over the working one.
  itOnLinux.each([
    ['is slow to unpack and then crashes', false, 'exit-code', 'exited', '1'],
    ['hangs for a long time and then crashes', false, 'core-dump', 'dumped', 'SEGV'],
    ['comes up and crashes within two minutes, started long ago', true, 'exit-code', 'exited', '1'],
  ] as const)('a new build that %s is not saved as the good one, and is put back', async (_n, cameUp, result, code, status) => {
    const b = await box();
    b.start(); b.up(600); b.healthy(); b.stop('success', 'killed', 'TERM');
    b.update('2.0.0');
    for (let i = 0; i < 3; i++) { b.start(); b.startedLongAgo(); if (cameUp) b.up(30); b.stop(result, code, status); }
    expect(fs.readFileSync(`${b.l.target}.prev`, 'utf8')).toContain('echo 1.0.0');
    b.start();
    expect(b.runs()).toBe('1.0.0');
    // the copy it went back to is still kept as the good one: there is never a moment with no good copy
    expect(fs.readFileSync(`${b.l.target}.prev`, 'utf8')).toContain('echo 1.0.0');
  });

  itOnLinux('the good copy is replaced only by one that reported itself up and then ran two minutes', async () => {
    const b = await box();
    b.start(); b.up(600); b.healthy(); b.stop('success', 'killed', 'TERM');
    b.update('2.0.0'); b.start();
    // (well short of the two minutes: the script reads the real running time, which moves on while a busy machine gets to the stop)
    b.up(60); b.stop('success', 'killed', 'TERM');
    expect(fs.readFileSync(`${b.l.target}.prev`, 'utf8')).toContain('echo 1.0.0');
    b.start(); b.up(121); b.stop('success', 'killed', 'TERM');
    expect(fs.readFileSync(`${b.l.target}.prev`, 'utf8')).toContain('echo 2.0.0');
  });

  itOnLinux('a new build that really fails at start-up is replaced by the previous AppImage after the third failure, and status says so', async () => {
    for (const [result, code, status] of [['exit-code', 'exited', '1'], ['core-dump', 'dumped', 'SEGV'], ['signal', 'killed', 'KILL'], ['success', 'exited', '0']] as const) {
      const b = await box();
      b.start(); b.up(600); b.healthy(); b.stop('success', 'killed', 'TERM');
      expect(fs.existsSync(`${b.l.target}.prev`)).toBe(true);
      b.update('2.0.0');
      for (let i = 0; i < 3; i++) { b.start(); expect(b.runs()).toBe('2.0.0'); b.stop(result, code, status); }
      expect(await selfUpdateLines(b.c)).toEqual([]);
      b.start();                                                   // the fourth start goes back
      expect(b.runs()).toBe('1.0.0');
      expect(execFileSync(b.l.target, { encoding: 'utf8' }).trim()).toBe('1.0.0');
      expect(fs.readFileSync(`${b.l.appDir}.skip`, 'utf8').trim()).toBe('2.0.0');
      expect(await readSkippedVersion(superHostPathsOf(b.c))).toBe('2.0.0');
      expect((await selfUpdateLines(b.c))[0]).toContain('the previous one was put back');
      expect((await selfUpdateLines(b.c)).join('\n')).toContain('It will not install version 2.0.0 again, only a newer one.');
    }
  });

  // A build too broken to say its own version used to be marked not at all, so the night update fetched it again, for ever.
  itOnLinux('a build that cannot say its version is marked by its checksum: the night update leaves it, a fixed release installs', async () => {
    const b = await box();
    b.start(); b.up(600); b.healthy(); b.stop('success', 'killed', 'TERM');
    const good = fs.readFileSync(b.l.target);
    b.update('2.0.0');
    const bad = path.join(path.dirname(b.l.target), 'bad.AppImage');
    fs.copyFileSync(b.l.target, bad);
    for (let i = 0; i < 3; i++) { b.start(); fs.writeFileSync(b.l.exec, '#!/bin/sh\nexit 1\n', { mode: 0o755 }); b.stop('exit-code', 'exited', '1'); }
    b.start();
    expect(b.runs()).toBe('1.0.0');
    const data = superHostPathsOf(b.c);
    expect(await readSkippedVersion(data)).toBeNull();
    expect(await skippedRelease(data, '2.0.0', async () => bad)).toBe(true);
    const goodFile = path.join(path.dirname(b.l.target), 'good.AppImage'); fs.writeFileSync(goodFile, good);
    expect(await skippedRelease(data, '1.0.0', async () => goodFile)).toBe(false);
    const fixed = path.join(path.dirname(b.l.target), 'fixed.AppImage'); fs.writeFileSync(fixed, fakeAppImage('2.0.1'));
    expect(await skippedRelease(data, '2.0.1', async () => fixed)).toBe(false);
  });

  itOnLinux('a second copy of the good file that keeps failing is never marked, and nor is the good copy\'s version', async () => {
    const b = await box();
    b.start(); b.up(600); b.healthy(); b.stop('success', 'killed', 'TERM');
    b.update('1.0.0');                                             // the same bytes, put in place again
    for (let i = 0; i < 3; i++) { b.start(); b.stop('exit-code', 'exited', '1'); }
    b.start();
    expect(fs.existsSync(`${b.l.appDir}.skipsum`)).toBe(false);
    expect(await readSkippedVersion(superHostPathsOf(b.c))).toBeNull();
  });

  itOnLinux('an update that lands while the old version is still failing does not get the old version\'s failures', async () => {
    const b = await box();
    b.start(); b.up(600); b.healthy(); b.stop('success', 'killed', 'TERM');
    b.update('2.0.0');
    for (let i = 0; i < 2; i++) { b.start(); b.stop('exit-code', 'exited', '1'); }
    b.start(); b.update('3.0.0'); b.stop('exit-code', 'exited', '1');     // 2.0.0 fails a third time as 3.0.0 lands
    b.start();
    expect(b.runs()).toBe('3.0.0');
    expect(fs.existsSync(b.l.rolledBack)).toBe(false);
  });

  itOnLinux('a newer AppImage put in place after earlier failures gets its own fresh tries and is not reverted', async () => {
    const b = await box();
    b.start(); b.up(600); b.healthy(); b.stop('success', 'killed', 'TERM');
    b.update('2.0.0');
    for (let i = 0; i < 3; i++) { b.start(); b.stop('exit-code', 'exited', '1'); }
    b.update('3.0.0');                                             // the person runs setup with a newer download
    b.start(); b.stop('exit-code', 'exited', '1'); b.start();
    expect(b.runs()).toBe('3.0.0');
    expect(fs.existsSync(b.l.rolledBack)).toBe(false);
  });
  it('status only says it cannot update itself when its own copy is missing, and says how to fix it', async () => {
    const root = tmp('status-'); const c = env(root);
    expect(await selfUpdateLines(c)).toEqual(['It cannot update itself: its own copy of YouCoded is missing.', 'To fix it, run: youcoded-superhost setup']);
    const l = appImageLayout(c.home, superHostPathsOf(c));
    fs.mkdirSync(path.dirname(l.target), { recursive: true }); fs.writeFileSync(l.target, 'x', { mode: 0o755 });
    fs.mkdirSync(l.appDir, { recursive: true }); fs.writeFileSync(l.exec, 'x', { mode: 0o755 });
    expect(await selfUpdateLines(c)).toEqual([]);
  });
});

function superHostPathsOf(c: CliEnv): string { return path.join(c.env.XDG_DATA_HOME as string, 'youcoded-superhost'); }
