import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AGY_INSTALL_SCRIPT_POSIX, AGY_INSTALL_SCRIPT_WINDOWS, agyInstallPaths, agyInstallerCommand, findAgyProgram, runAgyInstaller, type InstallRun } from '../src/main/agy/install';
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
    expect(await findAgyProgram({ resolveCommand: (c) => c, platform: 'linux', env: {}, home })).toBe('agy');
    const file = putProgram(path.join(home, '.local', 'bin', 'agy'));
    expect(await findAgyProgram({ resolveCommand: (c) => c, platform: 'linux', env: {}, home })).toBe(file);
  });
});

describe("Google's installer command", () => {
  it('pipes install.sh to bash on Linux and macOS, with wget when there is no curl', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const c = agyInstallerCommand(platform)!;
      expect(c.file).toBe('bash');
      expect(c.args.join(' ')).toContain(AGY_INSTALL_SCRIPT_POSIX);
      expect(c.args.join(' ')).toMatch(/curl -fsSL "\$url"/);
      expect(c.args.join(' ')).toMatch(/wget -qO- "\$url"/);
      expect(c.args.join(' ')).toMatch(/\| bash$/);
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
  const manager = (home: string, installer: () => ReturnType<typeof runAgyInstaller>, accountLocked = false) =>
    new AgyManager({ accountLocked, installer, findProgram: () => findAgyProgram({ resolveCommand: (c) => c, platform: 'linux', env: {}, home }) });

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

  it('a test copy of the app never installs (it would install on the real computer)', async () => {
    const home = freshHome();
    const fake = fakeInstaller(home);
    const result = await manager(home, fake.installer, true).install();
    expect(result).toEqual({ success: false, error: "This is a test copy of YouCoded, so it can't install Antigravity on this computer." });
    expect(fake.runs()).toBe(0);
  });
});
