import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { EventEmitter } from 'events';
import { access, realpath, stat } from 'fs/promises';
import { remoteConfigPath, remoteDeviceStorePath, remoteProfile } from '../src/main/remote-paths';

// Must mock before importing the module
vi.mock('fs');
vi.mock('fs/promises');
vi.mock('os');

// execFile and spawn are mocked, or the real tailscale (and pkexec's password box) would run; vi.hoisted
// because mock factories run before normal consts.
const { execFileMock, spawnMock } = vi.hoisted(() => ({ execFileMock: vi.fn(), spawnMock: vi.fn() }));
vi.mock('child_process', () => ({
  spawn: (file: string, args: string[]) => spawnMock(file, args),
  execFile: (file: string, args: string[], cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void) => {
    try {
      const stdout = execFileMock(file, args);
      cb(null, { stdout, stderr: '' });
    } catch (err) {
      cb(err as Error);
    }
  },
}));

// `which` is also require()'d inside resolveTailscalePath. Force it to throw
// so the candidate-path fallback runs (and uses our mocked fs.accessSync).
vi.mock('which', () => ({
  default: { sync: () => { throw new Error('not found'); } },
  sync: () => { throw new Error('not found'); },
}));

describe('RemoteConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.mocked(os.homedir).mockReturnValue('/mock/home');
  });

  it('returns defaults when config file does not exist', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const { RemoteConfig } = await import('../src/main/remote-config');
    const config = new RemoteConfig();

    expect(config.enabled).toBe(false);
    expect(config.port).toBe(9900);
    expect(config.passwordHash).toBeNull();
  });

  it('loads config from disk', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({
      enabled: false,
      port: 8080,
      passwordHash: '$2b$10$fakehash',
      trustTailscale: true,
    }));
    const { RemoteConfig } = await import('../src/main/remote-config');
    const config = new RemoteConfig();

    expect(config.enabled).toBe(false);
    expect(config.port).toBe(8080);
    expect(config.passwordHash).toBe('$2b$10$fakehash');
    // Contract R9: a saved trustTailscale is read past and granted nothing. An existing
    // user who had switched it on is not silently left trusted after the upgrade.
    expect((config as unknown as Record<string, unknown>).trustTailscale).toBeUndefined();
  });

  it('setPassword hashes and saves to disk', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
    const { RemoteConfig } = await import('../src/main/remote-config');
    const config = new RemoteConfig();

    await config.setPassword('test123');

    expect(config.passwordHash).toBeTruthy();
    expect(config.passwordHash).toMatch(/^\$2[ab]\$/);
    expect(fs.writeFileSync).toHaveBeenCalled();
  });

  it('verifyPassword returns true for correct password', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
    const { RemoteConfig } = await import('../src/main/remote-config');
    const config = new RemoteConfig();

    await config.setPassword('mypass');
    const result = await config.verifyPassword('mypass');

    expect(result).toBe(true);
  });

  it('verifyPassword returns false for wrong password', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
    const { RemoteConfig } = await import('../src/main/remote-config');
    const config = new RemoteConfig();

    await config.setPassword('mypass');
    const result = await config.verifyPassword('wrongpass');

    expect(result).toBe(false);
  });

  it('flags a short password as weak, and a long one as not', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
    const { RemoteConfig } = await import('../src/main/remote-config');
    const config = new RemoteConfig();

    await config.setPassword('short'); // 5 chars, under the 8-char minimum
    expect(config.weakPassword).toBe(true);
    expect(config.toSafeObject().weakPassword).toBe(true);

    await config.setPassword('abcd-efgh-jkmn'); // >= 8
    expect(config.weakPassword).toBe(false);
    expect(config.toSafeObject().weakPassword).toBe(false);
  });

  it('learns a hand-edited short password is weak on a successful sign-in', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
    const { RemoteConfig } = await import('../src/main/remote-config');
    const config = new RemoteConfig();

    await config.setPassword('1'); // simulate a legacy one-char password
    config.weakPassword = false;   // pretend we don't know its length yet (e.g. loaded from disk)
    const ok = await config.verifyPassword('1');
    expect(ok).toBe(true);
    expect(config.weakPassword).toBe(true);
  });

  it('remembers a short password across a restart, and clears the note when it is changed', async () => {
    // The hash can't reveal length, so the flag is saved when it is learned (set, or a correct sign-in).
    let saved = '';
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.writeFileSync).mockImplementation(((_p: unknown, data: unknown) => { saved = String(data); }) as never);
    vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
    const { RemoteConfig } = await import('../src/main/remote-config');
    const config = new RemoteConfig();
    await config.setPassword('abc');
    expect(JSON.parse(saved).weakPassword).toBe(true);

    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(saved as never);
    expect(new RemoteConfig().weakPassword).toBe(true);

    await config.setPassword('a-long-enough-one');
    expect(JSON.parse(saved).weakPassword).toBe(false);
  });

  it('no longer offers a way to trust an address instead of a password', async () => {
    // The removed check treated 100.64.0.0/10 as proof of Tailscale membership. That is the
    // carrier-grade NAT range, not one Tailscale owns, and membership was never authorization.
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const { RemoteConfig } = await import('../src/main/remote-config');
    const config = new RemoteConfig() as unknown as Record<string, unknown>;

    expect(config.isTailscaleIp).toBeUndefined();
    expect(config.trustTailscale).toBeUndefined();
  });

  describe('setting Tailscale up where it needs help', () => {
    const realPlatform = process.platform;
    const platform = (value: string) => Object.defineProperty(process, 'platform', { value, configurable: true });
    beforeEach(() => {
      execFileMock.mockReset();
      spawnMock.mockReset();
      vi.mocked(fs.accessSync).mockImplementation(() => { throw new Error('ENOENT'); });
      execFileMock.mockImplementation(() => { throw new Error('spawn brew ENOENT'); });
      vi.mocked(access).mockRejectedValue(new Error('ENOENT'));
      systemCopy('/usr/bin/tailscale');
    });

    /** What the administrator-owned part of the disk looks like: one tailscale at `at`, leading to `target`. */
    const systemCopy = (at: string | null, target = at, writable: string[] = []) => {
      vi.mocked(realpath).mockImplementation((async (p: string) => {
        if (p !== at) throw new Error('ENOENT');
        return target;
      }) as never);
      vi.mocked(stat).mockImplementation((async (p: string) => (
        p.startsWith('/mock/home') || writable.includes(p) ? { uid: 1000, mode: 0o775 } : { uid: 0, mode: 0o755 }
      )) as never);
    };
    const DENIED = 'Access denied: checkprefs access denied\n';
    const NEEDS_PASSWORD = 'Tailscale needs an administrator password to sign in on this computer.';
    afterEach(() => platform(realPlatform));

    /** A stand-in `tailscale up`: says `output`, then exits with `code`. */
    const run = (code: number, output = '') => {
      const child: any = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => { if (output) child.stderr.emit('data', Buffer.from(output)); child.emit('close', code); });
      return child;
    };

    it.each(['linux', 'darwin'])('says it cannot install on %s with no installer, in plain words', async (os) => {
      platform(os);
      const { RemoteConfig } = await import('../src/main/remote-config');
      expect(await RemoteConfig.detectTailscale(9900)).toMatchObject({ installed: false, canInstall: false });
      expect(await RemoteConfig.installTailscale()).toEqual({ success: false, error: "YouCoded can't install Tailscale on this computer." });
    });

    it('asks for the administrator password when Linux refuses to sign in without it', async () => {
      platform('linux');
      spawnMock
        .mockImplementationOnce(() => run(1, 'Access denied: checkprefs access denied\n'))
        .mockImplementationOnce(() => run(0));
      const { RemoteConfig } = await import('../src/main/remote-config');
      expect(await RemoteConfig.startTailscaleAuth()).toEqual({ url: null });
      expect(spawnMock.mock.calls[1]).toEqual(['/usr/bin/pkexec', ['/usr/bin/tailscale', 'up']]);
    });

    // The app's PATH starts with folders the person (and anything running as them) can write to.
    it('never runs a tailscale from the person\'s own folders as administrator', async () => {
      platform('linux');
      spawnMock.mockImplementationOnce(() => run(1, DENIED)).mockImplementationOnce(() => run(0));
      const { RemoteConfig } = await import('../src/main/remote-config');
      vi.spyOn(RemoteConfig, 'resolveTailscalePath').mockReturnValue('/mock/home/.local/bin/tailscale');
      await RemoteConfig.startTailscaleAuth();
      expect(spawnMock.mock.calls[1]).toEqual(['/usr/bin/pkexec', ['/usr/bin/tailscale', 'up']]);
    });

    it.each([
      ['there is no system copy', () => systemCopy(null)],
      ['the folder it sits in can be written by others', () => systemCopy('/usr/local/bin/tailscale', '/usr/local/bin/tailscale', ['/usr/local/bin'])],
      ['it leads to a file in the person\'s own folders', () => systemCopy('/usr/local/bin/tailscale', '/mock/home/.local/bin/tailscale')],
    ])('asks for no password at all when %s', async (_why, disk) => {
      platform('linux');
      disk();
      spawnMock.mockImplementationOnce(() => run(1, DENIED));
      const { RemoteConfig } = await import('../src/main/remote-config');
      expect(await RemoteConfig.startTailscaleAuth()).toEqual({ url: null, error: NEEDS_PASSWORD, details: DENIED });
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it('runs a snap install through snap itself', async () => {
      platform('linux');
      systemCopy('/snap/bin/tailscale', '/usr/bin/snap');
      spawnMock.mockImplementationOnce(() => run(1, DENIED)).mockImplementationOnce(() => run(0));
      const { RemoteConfig } = await import('../src/main/remote-config');
      await RemoteConfig.startTailscaleAuth();
      expect(spawnMock.mock.calls[1]).toEqual(['/usr/bin/pkexec', ['/usr/bin/snap', 'run', 'tailscale', 'up']]);
    });

    it('a password box nobody answers is not a sign-in', async () => {
      platform('linux');
      const waiting: any = new EventEmitter();
      waiting.stdout = new EventEmitter();
      waiting.stderr = new EventEmitter();
      spawnMock.mockImplementationOnce(() => run(1, DENIED)).mockImplementationOnce(() => waiting);
      const { RemoteConfig } = await import('../src/main/remote-config');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const answer = RemoteConfig.startTailscaleAuth();
        await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(120_000);
        expect(await answer).toEqual({ url: null, error: "Tailscale couldn't sign in.", details: '' });
      } finally { vi.useRealTimers(); }
    });

    it('a refused password reads as one sentence, never an exit code', async () => {
      platform('linux');
      spawnMock
        .mockImplementationOnce(() => run(1, 'Access denied: checkprefs access denied\n'))
        .mockImplementationOnce(() => run(126, 'Request dismissed\n'));
      const { RemoteConfig } = await import('../src/main/remote-config');
      expect(await RemoteConfig.startTailscaleAuth()).toEqual({
        url: null,
        error: 'Tailscale needs an administrator password to sign in on this computer.',
        details: 'Request dismissed\n',
      });
    });

    it('any other failure keeps the program\'s words as details, not as the message', async () => {
      platform('linux');
      spawnMock.mockImplementationOnce(() => run(1, 'failed to connect to local tailscaled\n'));
      const { RemoteConfig } = await import('../src/main/remote-config');
      expect(await RemoteConfig.startTailscaleAuth()).toEqual({
        url: null,
        error: "Tailscale couldn't sign in.",
        details: 'failed to connect to local tailscaled\n',
      });
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('detectTailscale', () => {
    beforeEach(() => {
      execFileMock.mockReset();
      vi.mocked(fs.existsSync).mockReturnValue(false);
    });

    it('returns installed:false when binary is missing', async () => {
      // No candidate path exists on disk and `tailscale version` is never reached
      // because resolveTailscalePath falls through to the literal 'tailscale',
      // which then fails the version probe.
      vi.mocked(fs.accessSync).mockImplementation(() => { throw new Error('ENOENT'); });
      execFileMock.mockImplementation(() => { throw new Error('ENOENT'); });

      const { RemoteConfig } = await import('../src/main/remote-config');
      const result = await RemoteConfig.detectTailscale(9900);

      expect(result).toEqual({
        installed: false,
        connected: false,
        // The setup banner needs to know WHICH prerequisite is missing, so a missing
        // binary is reported as its own state rather than one flat not-connected flag.
        state: 'not-installed',
        ip: null,
        hostname: null,
        url: null,
        canInstall: expect.any(Boolean),
      });
    });

    it('returns installed:true, connected:false when VPN is stopped (regression test)', async () => {
      // Binary exists at a candidate path on disk...
      vi.mocked(fs.accessSync).mockImplementation(() => {});
      // ...but `tailscale status --json` fails because the daemon is stopped.
      // Previously this also tried `tailscale ip -4` first and the failure
      // caused the function to return installed:false. Regression guard.
      execFileMock.mockImplementation((_file: string, args: string[]) => {
        if (args[0] === 'status') throw new Error('failed to connect to local Tailscale daemon');
        if (args[0] === 'ip') throw new Error('Tailscale is stopped');
        return '';
      });

      const { RemoteConfig } = await import('../src/main/remote-config');
      const result = await RemoteConfig.detectTailscale(9900);

      expect(result.installed).toBe(true);
      expect(result.connected).toBe(false);
      expect(result.ip).toBeNull();
      expect(result.url).toBeNull();
      // Tailscale said nothing we can act on, so neither do we. The setup banner reads
      // this and offers a plain Connect rather than naming a cause it cannot know.
      expect(result.state).toBe('unknown');
    });

    it('returns installed:true, connected:false when daemon reports BackendState !== Running', async () => {
      vi.mocked(fs.accessSync).mockImplementation(() => {});
      execFileMock.mockImplementation((_file: string, args: string[]) => {
        if (args[0] === 'status') return JSON.stringify({ BackendState: 'Stopped', Self: { HostName: 'mybox' } });
        return '';
      });

      const { RemoteConfig } = await import('../src/main/remote-config');
      const result = await RemoteConfig.detectTailscale(9900);

      expect(result.installed).toBe(true);
      expect(result.connected).toBe(false);
      expect(result.hostname).toBe('mybox');
      expect(result.ip).toBeNull();
      expect(result.url).toBeNull();
      expect(result.state).toBe('stopped');
    });

    it('separates signed out from switched off, because the next step differs', async () => {
      // One flat connected:false sent both users to "open the Tailscale app and turn it
      // on" — useless advice for a machine that is running but has never been signed in.
      vi.mocked(fs.accessSync).mockImplementation(() => {});
      execFileMock.mockImplementation((_file: string, args: string[]) => {
        if (args[0] === 'status') return JSON.stringify({ BackendState: 'NeedsLogin', Self: { HostName: 'mybox' } });
        return '';
      });

      const { RemoteConfig } = await import('../src/main/remote-config');
      const result = await RemoteConfig.detectTailscale(9900);

      expect(result.installed).toBe(true);
      expect(result.connected).toBe(false);
      expect(result.state).toBe('signed-out');
    });

    it('calls a starting daemon unknown rather than switched off', async () => {
      // Starting is transitional. Telling the user to switch on something that is already
      // switching on sends them to fix a problem that is fixing itself.
      vi.mocked(fs.accessSync).mockImplementation(() => {});
      execFileMock.mockImplementation((_file: string, args: string[]) => {
        if (args[0] === 'status') return JSON.stringify({ BackendState: 'Starting', Self: { HostName: 'mybox' } });
        return '';
      });

      const { RemoteConfig } = await import('../src/main/remote-config');
      const result = await RemoteConfig.detectTailscale(9900);

      expect(result.state).toBe('unknown');
    });

    it('returns installed:true, connected:true with IP from status JSON when running', async () => {
      vi.mocked(fs.accessSync).mockImplementation(() => {});
      execFileMock.mockImplementation((_file: string, args: string[]) => {
        if (args[0] === 'status') return JSON.stringify({
          BackendState: 'Running',
          Self: { HostName: 'mybox', TailscaleIPs: ['100.64.1.5', 'fd7a:115c::1'] },
        });
        return '';
      });

      const { RemoteConfig } = await import('../src/main/remote-config');
      const result = await RemoteConfig.detectTailscale(9900);

      expect(result.installed).toBe(true);
      expect(result.connected).toBe(true);
      expect(result.hostname).toBe('mybox');
      expect(result.ip).toBe('100.64.1.5');
      expect(result.url).toBe('http://100.64.1.5:9900');
    });

    it('falls back to `tailscale ip -4` when status JSON has no TailscaleIPs', async () => {
      vi.mocked(fs.accessSync).mockImplementation(() => {});
      execFileMock.mockImplementation((_file: string, args: string[]) => {
        if (args[0] === 'status') return JSON.stringify({ BackendState: 'Running', Self: { HostName: 'mybox' } });
        if (args[0] === 'ip') return '100.64.1.5\n';
        return '';
      });

      const { RemoteConfig } = await import('../src/main/remote-config');
      const result = await RemoteConfig.detectTailscale(9900);

      expect(result.connected).toBe(true);
      expect(result.ip).toBe('100.64.1.5');
      expect(result.url).toBe('http://100.64.1.5:9900');
    });
  });
});

// A dev profile has its own remote config, so remote access can be enabled without touching the built
// app's youcoded-remote.json.
describe('RemoteConfig dev-profile isolation', () => {
  const ORIGINAL_PROFILE = process.env.YOUCODED_PROFILE;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.mocked(os.homedir).mockReturnValue('/mock/home');
  });

  afterEach(() => {
    // PROFILE is captured at module load, so the env var must be restored or
    // it leaks into every later dynamic import in this file.
    if (ORIGINAL_PROFILE === undefined) delete process.env.YOUCODED_PROFILE;
    else process.env.YOUCODED_PROFILE = ORIGINAL_PROFILE;
  });

  it('reads a per-profile file instead of the built app config', async () => {
    process.env.YOUCODED_PROFILE = 'dev';
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const { RemoteConfig } = await import('../src/main/remote-config');
    new RemoteConfig();

    const readPath = vi.mocked(fs.existsSync).mock.calls[0][0];
    expect(readPath).toBe(path.join('/mock/home', '.claude', 'youcoded-remote.dev.json'));
    expect(readPath).not.toBe(path.join('/mock/home', '.claude', 'youcoded-remote.json'));
  });

  it('persists in a dev profile, and only to the dev file', async () => {
    process.env.YOUCODED_PROFILE = 'dev';
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const { RemoteConfig } = await import('../src/main/remote-config');
    const config = new RemoteConfig();
    config.enabled = true;
    config.save();

    expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
    const body = vi.mocked(fs.writeFileSync).mock.calls[0][1];
    // Written beside the target, then renamed over it.
    expect(vi.mocked(fs.renameSync).mock.calls[0][1]).toBe(path.join('/mock/home', '.claude', 'youcoded-remote.dev.json'));
    expect(JSON.parse(body as string).enabled).toBe(true);
  });

  it('still uses the unsuffixed file when no profile is set (built app)', async () => {
    delete process.env.YOUCODED_PROFILE;
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const { RemoteConfig } = await import('../src/main/remote-config');
    new RemoteConfig();

    expect(vi.mocked(fs.existsSync).mock.calls[0][0])
      .toBe(path.join('/mock/home', '.claude', 'youcoded-remote.json'));
  });

  it('does not re-apply the port offset to a saved dev port', async () => {
    // The dev file already stores dev's own port; re-adding PORT_OFFSET on
    // load would drift it by 50 on every save/load cycle.
    process.env.YOUCODED_PROFILE = 'dev';
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ enabled: true, port: 9950 }));
    const { RemoteConfig } = await import('../src/main/remote-config');
    expect(new RemoteConfig().port).toBe(9950);
  });
});

const FAKE_HOME = '/tmp/fake-home';
// WHY path.join: the module joins with the platform separator, so a literal
// '/tmp/fake-home/.claude/…' could never match on Windows (failed every Windows CI run).
const under = (name: string) => path.join(FAKE_HOME, '.claude', name);

describe('remote file paths (per-profile)', () => {
  it('scopes both files by profile, so a dev instance cannot write the built app store', () => {
    // WHY this is the point of the module: remote-server.ts used to hardcode the token path
    // with no profile while remote-config.ts scoped its own, so dev runs shared real pairings.
    expect(remoteConfigPath('', FAKE_HOME)).toBe(under('youcoded-remote.json'));
    expect(remoteDeviceStorePath('', FAKE_HOME)).toBe(under('.remote-devices.json'));
    expect(remoteConfigPath('dev', FAKE_HOME)).toBe(under('youcoded-remote.dev.json'));
    expect(remoteDeviceStorePath('dev', FAKE_HOME)).toBe(under('.remote-devices.dev.json'));
  });

  it('gives two profiles different files in the same process', () => {
    // A module-level process.env read could not do this: it is evaluated once per process.
    expect(remoteDeviceStorePath('dev', FAKE_HOME)).not.toBe(remoteDeviceStorePath('dev2', FAKE_HOME));
    expect(remoteConfigPath('dev', FAKE_HOME)).not.toBe(remoteConfigPath('dev2', FAKE_HOME));
  });

  it('never reuses the retired token filename', () => {
    // The old store kept several clear-text secrets per device with no identity; batch 1
    // retires it, so a collision would resurrect it as if it were the new format.
    for (const p of [remoteDeviceStorePath('', FAKE_HOME), remoteDeviceStorePath('dev', FAKE_HOME)]) {
      expect(p).not.toContain('remote-tokens');
    }
  });

  it('reads the profile from the environment it is given, not the real one', () => {
    expect(remoteProfile({ YOUCODED_PROFILE: 'dev2' } as NodeJS.ProcessEnv)).toBe('dev2');
    expect(remoteProfile({} as NodeJS.ProcessEnv)).toBe('');
  });
});
