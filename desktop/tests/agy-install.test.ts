import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AGY_INSTALL_SCRIPT_POSIX, AGY_INSTALL_SCRIPT_WINDOWS, agyInstallPaths, agyInstallerCommand, findAgyProgram, inAppInstallHere, runAgyInstaller, type InstallRun } from '../src/main/agy/install';
import { AgyManager } from '../src/main/agy/manager';

// Installing Antigravity with Google's own installer, and finding it where that installer puts it (Google's getting-started and
// troubleshooting pages, read 2026-12-18: `~/.local/bin/agy` on macOS/Linux, `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows).
// No real installer ever runs here: every "installer" is a fake script or function.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-install-'));
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
let n = 0;
const freshHome = () => fs.mkdtempSync(path.join(tmp, `home-${n++}-`));
const putProgram = (file: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '#!/bin/sh\necho 1.6.0\n'); fs.chmodSync(file, 0o755); return file; };

describe('where Google installs Antigravity', () => {
  it('is ~/.local/bin/agy on Linux and macOS', () => {
    expect(agyInstallPaths('linux', {}, '/home/a')).toEqual(['/home/a/.local/bin/agy']);
    expect(agyInstallPaths('darwin', {}, '/Users/a')).toEqual(['/Users/a/.local/bin/agy']);
  });
  it('is %LOCALAPPDATA%\\agy\\bin\\agy.exe on Windows, with the usual folder when the variable is missing', () => {
    expect(agyInstallPaths('win32', { LOCALAPPDATA: 'C:\\Users\\A\\AppData\\Local' }, 'C:\\Users\\A')).toEqual(['C:\\Users\\A\\AppData\\Local\\agy\\bin\\agy.exe']);
    expect(agyInstallPaths('win32', {}, 'C:\\Users\\A')).toEqual(['C:\\Users\\A\\AppData\\Local\\agy\\bin\\agy.exe']);
  });
});

describe('findAgyProgram', () => {
  it('takes the PATH answer first', async () => {
    expect(await findAgyProgram({ resolveCommand: () => '/opt/agy/agy', platform: 'linux', env: {}, home: freshHome() })).toBe('/opt/agy/agy');
  });
  it("finds Google's install folder when it is not on the app's PATH (installed while the app was open, or PATH never updated)", async () => {
    const home = freshHome();
    // WHY this system's own layout: a Linux layout under a Windows home mixes separators (seen on GitHub's Windows runner).
    const platform = process.platform === 'win32' ? 'win32' : 'linux';
    const env = { LOCALAPPDATA: path.join(home, 'AppData', 'Local') };
    expect(await findAgyProgram({ resolveCommand: (c) => c, platform, env, home })).toBe('agy');
    const file = putProgram(agyInstallPaths(platform, env, home)[0]);
    expect(await findAgyProgram({ resolveCommand: (c) => c, platform, env, home })).toBe(file);
  });
});

describe("Google's installer command", () => {
  it('downloads install.sh whole over https only (curl, else wget), then runs it with bash', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const c = agyInstallerCommand(platform)!;
      const script = c.args.join(' ');
      expect(c.file).toBe('bash');
      expect(script).toContain(AGY_INSTALL_SCRIPT_POSIX);
      expect(script).toMatch(/curl --proto '=https' --tlsv1\.2 -fsSL -o "\$f" "\$url"/);
      expect(script).toMatch(/wget --https-only -qO "\$f" "\$url"/);
      expect(script).toMatch(/bash "\$f"/);
      expect(script).not.toMatch(/\| bash/); // WHY: a stream cut short would already have run its first lines
    }
    expect(AGY_INSTALL_SCRIPT_POSIX).toBe('https://antigravity.google/cli/install.sh');
  });
  it('runs install.ps1 through PowerShell on Windows, as Google says', () => {
    const c = agyInstallerCommand('win32')!;
    expect(c.args).toContain(`irm ${AGY_INSTALL_SCRIPT_WINDOWS} | iex`);
    expect(c.args).toEqual(expect.arrayContaining(['-NoProfile', '-ExecutionPolicy', 'Bypass']));
    expect(AGY_INSTALL_SCRIPT_WINDOWS).toBe('https://antigravity.google/cli/install.ps1');
  });
  it('has none for a system Google does not support', () => { expect(agyInstallerCommand('freebsd')).toBeNull(); });
});

describe('where the in-app install is offered', () => {
  it('is every system Google ships an installer for (each proved on a real runner: agy-install-real.test.ts)', () => {
    expect(inAppInstallHere('linux')).toBe(true);
    expect(inAppInstallHere('darwin')).toBe(true);
    expect(inAppInstallHere('win32')).toBe(true);
    expect(inAppInstallHere('freebsd')).toBe(false);
  });
});

// WHY POSIX only: process groups and a bash fake.
describe.skipIf(process.platform === 'win32')('an installer that runs out of time', () => {
  // WHY a zombie counts as gone: it is already killed and only waits for init to collect it, which under load comes a little later.
  const alive = (pid: number) => {
    try { process.kill(pid, 0); } catch { return false; }
    try { return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()); } catch { return false; }
  };
  // WHY: a failing run must not leave its `sleep 600` behind on a shared machine.
  const started: number[] = [];
  afterEach(() => { for (const pid of started.splice(0)) { try { process.kill(pid, 'SIGKILL'); } catch { /* benign: already gone */ } } });
  it('is stopped whole, its children too, before the answer comes back', async () => {
    const pidFile = path.join(tmp, `child-${n++}.pid`);
    const script = path.join(tmp, `slow-${n++}.sh`);
    // A stand-in for curl | bash | agy install: a child that would outlive a kill of the parent alone.
    fs.writeFileSync(script, `#!/bin/bash\nsleep 600 &\necho $! > "${pidFile}"\nwait\n`);
    // WHY the test's own clock (2026-12-21): with a real limit, a busy computer can stop the script before it has started its child.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const ran = runAgyInstaller({ platform: 'linux', command: { file: 'bash', args: [script] }, timeoutMs: 60_000 });
      await vi.waitFor(() => expect(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()).toBeTruthy(), 20_000);
      const child = Number(fs.readFileSync(pidFile, 'utf8'));
      started.push(child);
      expect(alive(child)).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await ran).toEqual({ success: false, error: "Antigravity's installer didn't finish within 5 minutes." });
      expect(alive(child)).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it('is stopped whole when the app closes', async () => {
    const pidFile = path.join(tmp, `child-${n++}.pid`);
    const script = path.join(tmp, `slow-${n++}.sh`);
    fs.writeFileSync(script, `#!/bin/bash\nsleep 600 &\necho $! > "${pidFile}"\nwait\n`);
    const stop = new AbortController();
    const ran = runAgyInstaller({ platform: 'linux', command: { file: 'bash', args: [script] }, stop: stop.signal });
    await vi.waitFor(() => expect(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()).toBeTruthy());
    const child = Number(fs.readFileSync(pidFile, 'utf8'));
    started.push(child);
    stop.abort();
    expect((await ran).success).toBe(false);
    expect(alive(child)).toBe(false);
  });
  // WHY (task-26 review): the answer used to wait for 'close', which needs every holder of the output pipes gone. A child that left the
  // process group (setsid, like a background updater might) survives the group kill and keeps the pipe, so "Installing…" stuck until restart.
  for (const how of ['time-out', 'app close'] as const) {
    it(`answers after a ${how} even when a child escaped the kill and still holds its output`, async () => {
      const pidFile = path.join(tmp, `child-${n++}.pid`);
      const script = path.join(tmp, `escape-${n++}.sh`);
      // WHY perl where there is no setsid command: macOS has none (seen on GitHub's macOS runner: the script then exited 0 at once).
      fs.writeFileSync(script, `#!/bin/bash\nif command -v setsid >/dev/null 2>&1; then setsid sleep 600 & else perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sleep 600 & fi\necho $! > "${pidFile}"\nwait\n`);
      const stop = new AbortController();
      const ran = runAgyInstaller({ platform: 'linux', command: { file: 'bash', args: [script] }, timeoutMs: how === 'time-out' ? 1500 : 600_000, stop: stop.signal });
      await vi.waitFor(() => expect(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()).toBeTruthy());
      started.push(Number(fs.readFileSync(pidFile, 'utf8')));
      if (how === 'app close') stop.abort();
      const result = await ran;
      expect(result.success).toBe(false);
      expect(result.error).toBe(how === 'time-out' ? "Antigravity's installer didn't finish within 5 minutes." : 'YouCoded closed before the installer finished.');
    }, 20_000);
  }
});

describe('runAgyInstaller', () => {
  const failing = (over: Record<string, unknown>): InstallRun => async () => { throw Object.assign(new Error('Command failed'), over); };
  it('succeeds when the installer exits 0', async () => {
    expect(await runAgyInstaller({ platform: 'linux', run: async () => ({ stdout: 'ok', stderr: '' }) })).toEqual({ success: true });
  });
  it("gives the installer's own last words as the reason, without colours or spinners", async () => {
    const stderr = '\u001b[31m⠋ Querying release repository...\u001b[0m\nFatal: Could not connect to the release server to download the manifest. Please check your internet connection or firewall settings.\n';
    expect(await runAgyInstaller({ platform: 'linux', run: failing({ code: 1, stderr }) })).toEqual({
      success: false, error: 'Fatal: Could not connect to the release server to download the manifest. Please check your internet connection or firewall settings.',
    });
  });
  it('names the exit code when the installer said nothing', async () => {
    expect(await runAgyInstaller({ platform: 'linux', run: failing({ code: 3, stderr: '' }) })).toEqual({ success: false, error: "Antigravity's installer stopped (exit code 3)." });
  });
  it('says when it ran out of time', async () => {
    expect(await runAgyInstaller({ platform: 'linux', run: failing({ killed: true, signal: 'SIGTERM', stderr: '' }) })).toEqual({ success: false, error: "Antigravity's installer didn't finish within 5 minutes." });
  });
  it('says bash is missing when it is', async () => {
    const result = await runAgyInstaller({ platform: 'linux', run: failing({ code: 'ENOENT', stderr: '' }) });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^bash was not found/);
  });
  it("picks PowerShell's own sentence out of its error record, not the `+ FullyQualifiedErrorId` line", async () => {
    const stderr = [
      'Invoke-Install : Fatal: Failed to download release manifest from https://example/manifests/windows_amd64.json. Network or DNS issue?',
      'At line:150 char:5',
      '+     Invoke-Install $args',
      '+     ~~~~~~~~~~~~~~~~~~~~',
      '    + CategoryInfo          : NotSpecified: (:) [Write-Error], WriteErrorException',
      '    + FullyQualifiedErrorId : Microsoft.PowerShell.Commands.WriteErrorException,Invoke-Install',
      'Fatal: Failed to download manifest.',
      'At line:166 char:9',
      '+         throw "Fatal: Installation failed."',
      '    + FullyQualifiedErrorId : Fatal: Failed to download manifest.',
    ].join('\r\n');
    expect(await runAgyInstaller({ platform: 'win32', run: failing({ code: 1, stderr }) })).toEqual({
      success: false, error: 'Fatal: Failed to download release manifest from https://example/manifests/windows_amd64.json. Network or DNS issue?',
    });
  });
  it("joins PowerShell's wrapped lines back into Google's whole sentence (recorded on GitHub's Windows runner, download server blocked)", async () => {
    // Recorded, not invented: the stderr of Google's install.ps1 on windows-latest with its download server pointed at nowhere
    // (agy-install-check workflow, tests/agy-install-real.test.ts). PowerShell wraps an error record at the console width.
    const stderr = fs.readFileSync(path.join(__dirname, 'fixtures', 'agy', 'install-ps1-server-blocked.stderr.txt'), 'utf8');
    expect(await runAgyInstaller({ platform: 'win32', run: failing({ code: 1, stderr }) })).toEqual({
      success: false,
      error: 'Fatal: Failed to download release manifest from https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json. Network or DNS issue?',
    });
  });
  it('joins lines only for Windows output: on macOS/Linux each line the installer wrote is its own (same recorded text, linux)', async () => {
    const stderr = fs.readFileSync(path.join(__dirname, 'fixtures', 'agy', 'install-ps1-server-blocked.stderr.txt'), 'utf8');
    expect(await runAgyInstaller({ platform: 'linux', run: failing({ code: 1, stderr }) })).toEqual({ success: false, error: 'Fatal: Failed to download release manifest from' });
  });
  it('refuses a system Google does not support, saying so', async () => {
    expect(await runAgyInstaller({ platform: 'freebsd', run: async () => ({ stdout: '', stderr: '' }) })).toEqual({ success: false, error: "Google's Antigravity installer doesn't support this system (freebsd)." });
  });
});

// WHY POSIX only: the fake installer is a bash script, as Google's own macOS/Linux one is.
describe.skipIf(process.platform === 'win32')('AgyManager.install, with a fake installer', () => {
  /** A fake of Google's install.sh: puts an `agy` in <home>/.local/bin, which is NOT on the app's PATH, and exits 0. Or fails like it. */
  function fakeInstaller(home: string, mode: { fail?: string } = {}) {
    const script = path.join(tmp, `fake-install-${n++}.sh`);
    const target = path.join(home, '.local', 'bin', 'agy');
    fs.writeFileSync(script, mode.fail
      ? `#!/bin/bash\necho "${mode.fail}" >&2\nexit 1\n`
      : `#!/bin/bash\nmkdir -p "${path.dirname(target)}"\nprintf '#!/bin/sh\\necho 1.6.0\\n' > "${target}"\nchmod +x "${target}"\necho "✓ installed"\n`);
    fs.chmodSync(script, 0o755);
    let runs = 0;
    const installer = () => { runs++; return runAgyInstaller({ platform: 'linux', command: { file: 'bash', args: [script] } }); };
    return { installer, target, runs: () => runs };
  }
  let noticeNeeded = false;
  const accepts: number[] = [];
  const reporter = {
    plugin: {
      accept: async () => { accepts.push(1); noticeNeeded = false; }, notice: async () => ({ needed: noticeNeeded, plugin: true }),
      status: async () => ({ accepted: true, installed: false, enabled: false }), install: async () => ({ ok: true as const }), remove: async () => ({ ok: true as const }), beforeChat: async () => {},
    },
    channel: { open: async () => { throw new Error('unused'); } },
  } as unknown as NonNullable<ConstructorParameters<typeof AgyManager>[0]['reporter']>;
  const manager = (home: string, installer: () => ReturnType<typeof runAgyInstaller>, accountLocked = false, platform: NodeJS.Platform = 'linux') =>
    new AgyManager({ accountLocked, installer, platform, reporter, findProgram: () => findAgyProgram({ resolveCommand: (c) => c, platform: 'linux', env: {}, home }) });

  it("runs the installer, then finds the program where it put it, with no restart", async () => {
    const home = freshHome();
    const fake = fakeInstaller(home);
    const m = manager(home, fake.installer);
    expect(await m.findAgy()).toBeNull();
    expect(m.status().state).toBe('not-installed');
    expect(await m.install()).toEqual({ success: true });
    expect(await m.findAgy()).toBe(fake.target);
    expect(m.status().state).toBe('unknown'); // installed, not yet asked whether it is signed in
  });

  it("fails with the installer's own reason, and Try again runs it again", async () => {
    const home = freshHome();
    const bad = fakeInstaller(home, { fail: 'Fatal: Unsupported architecture: i686. Antigravity CLI currently supports 64-bit Windows, macOS, and Linux.' });
    let use = bad.installer;
    const m = manager(home, () => use());
    expect(await m.install()).toEqual({ success: false, error: 'Fatal: Unsupported architecture: i686. Antigravity CLI currently supports 64-bit Windows, macOS, and Linux.' });
    const good = fakeInstaller(home);
    use = good.installer;
    expect(await m.install()).toEqual({ success: true });
  });

  it('says so when the installer finished but no program is there', async () => {
    const home = freshHome();
    const m = manager(home, async () => ({ success: true }));
    expect(await m.install()).toEqual({ success: false, error: "Antigravity's installer finished, but YouCoded still can't find or run the program." });
  });

  it('runs nothing when Antigravity is already there', async () => {
    const home = freshHome();
    putProgram(path.join(home, '.local', 'bin', 'agy'));
    const fake = fakeInstaller(home);
    expect(await manager(home, fake.installer).install()).toEqual({ success: true });
    expect(fake.runs()).toBe(0);
  });

  it('two presses run one installer', async () => {
    const home = freshHome();
    const fake = fakeInstaller(home);
    const m = manager(home, fake.installer);
    expect(await Promise.all([m.install(), m.install()])).toEqual([{ success: true }, { success: true }]);
    expect(fake.runs()).toBe(1);
  });

  it('asks for the first-use notice before installing, and installs once it is accepted', async () => {
    const home = freshHome();
    const fake = fakeInstaller(home);
    const m = manager(home, fake.installer);
    noticeNeeded = true;
    expect(await m.install()).toEqual({ success: false, notice: 'required', plugin: true });
    expect(fake.runs()).toBe(0);
    expect(await m.install({ noticeAccepted: true })).toEqual({ success: true });
    expect(accepts.length).toBeGreaterThan(0);
    expect(fake.runs()).toBe(1);
  });

  it('is offered, and runs, on Linux, macOS and Windows; refused where Google has no installer', async () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const home = freshHome();
      const fake = fakeInstaller(home);
      const m = manager(home, fake.installer, false, platform);
      await m.findAgy(); // nothing there: observed "not installed"
      expect((await m.account.status()).installHere).toBe(true);
      expect(await m.install()).toEqual({ success: true });
      expect(fake.runs()).toBe(1);
    }
    const home = freshHome();
    const fake = fakeInstaller(home);
    const bsd = manager(home, fake.installer, false, 'freebsd');
    expect((await bsd.install()).success).toBe(false);
    expect(fake.runs()).toBe(0);
    await bsd.findAgy();
    expect((await bsd.account.status()).installHere).toBeUndefined();
  });

  it('a test copy of the app never installs (it would install on the real computer)', async () => {
    const home = freshHome();
    const fake = fakeInstaller(home);
    const result = await manager(home, fake.installer, true).install();
    expect(result).toEqual({ success: false, error: "This is a test copy of YouCoded, so it can't install Antigravity on this computer." });
    expect(fake.runs()).toBe(0);
  });
});
