import { describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { exitCodeFor, planFetch, platformKey, releaseDest, releaseKeys, stageAndReplace, sweepStaleStaging, tarCommand } from '../../scripts/fetch-office.mjs';
import realPin from '../../office-pin.json';
import pkg from '../../package.json';
import { readSource } from '../helpers/guard-scope';

// The fetch-vs-skip decision fetch-office.mjs makes at dev/build time, without the network: the add-on comes down as a
// real tar.gz (~104MB) that a unit test must never fetch.
const pin = {
  version: '0.1.0',
  platforms: { 'linux-x64': { url: 'https://example.invalid/youcoded-office-0.1.0-linux-x64.tar.gz', sha256: 'a'.repeat(64) } },
};
const manifestOf = (version: string) => JSON.stringify({ version });

describe('deciding whether to download the add-on', () => {
  it('skips when the installed one is the pinned version, downloads when none or an older one is installed, and reports an unsupported platform', () => {
    expect(planFetch(pin, { version: '0.1.0' }, 'linux-x64')).toEqual({ action: 'skip' });
    const download = { action: 'download', url: pin.platforms['linux-x64'].url, sha256: pin.platforms['linux-x64'].sha256 };
    expect(planFetch(pin, null, 'linux-x64')).toEqual(download);
    expect(planFetch(pin, { version: '0.0.9' }, 'linux-x64')).toEqual(download);
    expect(planFetch(pin, null, 'linux-arm64')).toEqual({ action: 'unsupported' });
    expect(planFetch(pin, null, null)).toEqual({ action: 'unsupported' });
  });

  // Keys use Node's own platform/arch names, which is what electron-builder's ${platform} and ${arch} expand to.
  it('names platforms the way Node and electron-builder do, takes every arch pinned for the build OS, and picks the tool that unpacks', () => {
    expect(platformKey('linux', 'x64')).toBe('linux-x64');
    expect(platformKey('darwin', 'arm64')).toBe('darwin-arm64');
    expect(platformKey('win32', 'x64')).toBe('win32-x64');
    expect(platformKey('freebsd', 'x64')).toBeNull();
    const many = { version: '0.1.0', platforms: { 'darwin-x64': {}, 'darwin-arm64': {}, 'linux-x64': {}, 'win32-x64': {} } };
    expect(releaseKeys(many, 'darwin')).toEqual(['darwin-arm64', 'darwin-x64']); // one Mac build cuts both dmgs
    expect(releaseKeys(many, 'win32')).toEqual(['win32-x64']);
    expect(releaseKeys(many, 'freebsd')).toEqual([]);
    // GNU tar (Git's, first on a Windows runner's PATH) reads `C:\...` as a remote host, so Windows uses its own.
    expect(tarCommand('win32', { SystemRoot: 'C:\\Windows' })).toBe('C:\\Windows\\System32\\tar.exe');
    expect(tarCommand('linux', {})).toBe('tar');
    expect(tarCommand('darwin', {})).toBe('tar');
  });

  // A release build (Office ships INSIDE the installer) must fail loudly if it cannot fetch the add-on; an offline dev start must not block.
  it.each([
    ['ok', 0, 0],
    ['unsupported', 0, 0], // a platform with no bundle (ARM Linux) ships without Office, so even a release build passes
    ['network-failed', 0, 1],
  ] as const)('exits for "%s" with %i normally and %i when the build requires it', (outcome, normal, required) => {
    expect(exitCodeFor(outcome, false)).toBe(normal);
    expect(exitCodeFor(outcome, true)).toBe(required);
  });
});

describe('putting the add-on in place', () => {
  let made: string[] = [];
  async function tempDest() {
    const d = await mkdtemp(path.join(tmpdir(), 'office-stage-test-'));
    made.push(d);
    return path.join(d, 'office-addon');
  }
  const staging = (dest: string) => `${dest}.staging-${process.pid}`;
  const installedVersion = async (dest: string) => JSON.parse(await readFile(path.join(dest, 'manifest.json'), 'utf8')).version;
  const extracting = (version: string) => async (stagingDir: string) => { await writeFile(path.join(stagingDir, 'manifest.json'), manifestOf(version)); };
  const dies = async (stagingDir: string) => {
    await writeFile(path.join(stagingDir, 'partial-file.txt'), 'partial'); // a real tar failure can write some files before dying
    throw new Error('tar: unexpected end of file');
  };
  const gone = (file: string) => expect(readFile(file, 'utf8')).rejects.toThrow();

  it('installs the extracted bundle, and never leaves the add-on half-written when extraction fails or the version is wrong', async () => {
    try {
      const dest = await tempDest();
      await stageAndReplace({ dest, pin: { version: '0.1.0' }, extract: extracting('0.1.0') });
      expect(await installedVersion(dest)).toBe('0.1.0');
      await gone(staging(dest)); // no staging directory left behind the finished install
      // A re-fetch that dies midway leaves the previous install untouched.
      await expect(stageAndReplace({ dest, pin: { version: '0.2.0' }, extract: dies })).rejects.toThrow('tar: unexpected end of file');
      expect(await installedVersion(dest)).toBe('0.1.0');
      await gone(staging(dest));
      // A bundle of the wrong version is rejected and replaces nothing.
      await expect(stageAndReplace({ dest, pin: { version: '0.2.0' }, extract: extracting('9.9.9') })).rejects.toThrow();
      expect(await installedVersion(dest)).toBe('0.1.0');
      // A fresh install that dies midway leaves no destination at all.
      const fresh = await tempDest();
      await expect(stageAndReplace({ dest: fresh, pin: { version: '0.1.0' }, extract: dies })).rejects.toThrow('tar: unexpected end of file');
      await gone(path.join(fresh, 'manifest.json'));
      await gone(staging(fresh));
    } finally {
      await Promise.all(made.map((d) => rm(d, { recursive: true, force: true })));
      made = [];
    }
  });

  // A run killed mid-extraction must not leave its ~104MB staging directory behind forever, but a sweep must never touch
  // a directory another still-running fetch owns.
  it('sweeps a staging directory whose run is gone or which is over an hour old, and keeps this run\'s and a live fetch\'s', async () => {
    try {
      const dest = await tempDest();
      const readNames = async () => readdir(path.dirname(dest)).catch(() => [] as string[]);
      // A pid this high is not a real running process; process.ppid is a real, live pid that is not this one.
      const dirs = { dead: `${dest}.staging-2147483647`, own: staging(dest), live: `${dest}.staging-${process.ppid}` };
      for (const d of Object.values(dirs)) await mkdir(d, { recursive: true });
      await sweepStaleStaging(dest);
      expect(await readNames()).toEqual(expect.arrayContaining([path.basename(dirs.own), path.basename(dirs.live)]));
      expect(await readNames()).not.toContain(path.basename(dirs.dead));
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await utimes(dirs.live, twoHoursAgo, twoHoursAgo);
      await sweepStaleStaging(dest);
      expect(await readNames()).not.toContain(path.basename(dirs.live));
      expect(await readNames()).toContain(path.basename(dirs.own));
    } finally {
      await Promise.all(made.map((d) => rm(d, { recursive: true, force: true })));
      made = [];
    }
  });
});

// WHY (release build): office-pin.json's platform keys, the folder `npm run build` fetches each into, and the folder
// electron-builder.yml packs for each platform/arch are three files that import none of each other, so a rename in one ships
// an installer with no Office while every build stays green. Each check reads the REAL files.
const DESKTOP = path.join(__dirname, '..', '..');
const CONFIG: Record<string, any> = parseYaml(readSource(path.join(DESKTOP, 'electron-builder.yml')));
const office = (CONFIG.extraResources as { from: string; to: string }[]).find((r) => r.to === 'office')!;
// The installers the release workflows build: Windows x64, both Mac arches, Linux x64.
const SHIPPED = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'];

describe('the release build carries Office in every installer', () => {
  it('pins a tarball with a checksum for every installer, and packs each from the folder the build fetched it into', () => {
    expect(Object.keys(realPin.platforms).sort()).toEqual(SHIPPED);
    for (const [key, entry] of Object.entries(realPin.platforms)) {
      expect(entry.url).toBe(`https://github.com/itsdestin/youcoded-office/releases/download/v${realPin.version}/youcoded-office-${realPin.version}-${key}.tar.gz`);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      const [platform, arch] = key.split('-');
      // WHY regexes, not '${…}' strings: these are electron-builder's own macros, written literally.
      const from = office.from.replace(/\$\{platform\}/, platform).replace(/\$\{arch\}/, arch);
      expect(path.join(DESKTOP, from), key).toBe(releaseDest(key));
    }
    expect(CONFIG.files).toContain('office-pin.json'); // the main process reads it at start
    expect(pkg.scripts.build).toMatch(/^node scripts\/fetch-office\.mjs --release --required &&/);
  });

  // The Mac signer skips the add-on's non-code files but must sign the converter: Apple silicon will not run unsigned code.
  it('signs the converter on macOS and skips the editor files, fonts and templates', () => {
    const ignore = (CONFIG.mac.signIgnore as string[]).map((r) => new RegExp(r));
    const skipped = (f: string) => ignore.some((r) => r.test(`/x/YouCoded.app/Contents/Resources/office/${f}`));
    for (const f of ['converter/x2t', 'converter/libkernel.dylib']) expect(skipped(f), f).toBe(false);
    for (const f of ['editors/sdkjs/word/sdk-all-min.js', 'editors/web-apps/x.png', 'converter/fonts/Carlito-Bold.ttf', 'templates/blank.docx', 'converter/DoctRenderer.config']) {
      expect(skipped(f), f).toBe(true);
    }
    expect(ignore.some((r) => r.test('/x/YouCoded.app/Contents/MacOS/YouCoded'))).toBe(false); // the rest of the app is signed
  });
});
