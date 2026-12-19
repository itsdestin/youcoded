// Card #370: on Linux, Electron's own restart leaves the app unable to ask for the person's password ever again, so the
// app starts itself through its own waiting helper there. Windows, Mac and the phone's backend keep the built-in one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('electron', () => ({ app: { relaunch: vi.fn(), getPath: () => os.tmpdir() } }));
import { hasNoNewPrivs, linuxRestartCommand, relaunchApp, resetLinuxRelaunchForTests, takePasswordBlockedNotice } from '../src/main/linux-relaunch';

let dir: string;
beforeEach(() => { resetLinuxRelaunchForTests(); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-relaunch-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function fakeChild(pid: number | undefined = 4242) {
  return Object.assign(new EventEmitter(), { pid, exitCode: null as number | null, signalCode: null, stdin: new EventEmitter(), unref: vi.fn() });
}
const base = { electron: true, pid: 77, execPath: '/opt/YouCoded/youcoded', argv: ['/opt/YouCoded/youcoded', '--flag', 'a b'], env: { PATH: '/usr/bin' } };

describe('which restart is used', () => {
  it.each([['win32', true], ['darwin', true], ['linux', false], ['android', false]] as const)('%s (electron: %s) keeps the built-in restart', (platform, electron) => {
    const builtin = vi.fn(); const spawnFn = vi.fn();
    relaunchApp({ ...base, platform, electron, builtin, spawn: spawnFn as any });
    expect(builtin).toHaveBeenCalledTimes(1);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('Linux starts the same program with the same arguments through the helper', () => {
    const builtin = vi.fn(); const spawnFn = vi.fn((..._a: any[]) => fakeChild());
    relaunchApp({ ...base, platform: 'linux', builtin, spawn: spawnFn as any });
    expect(builtin).not.toHaveBeenCalled();
    const [cmd, args, opts] = spawnFn.mock.calls[0];
    expect(cmd).toBe('bash');
    expect(args.slice(3)).toEqual(['bash', '77', '/opt/YouCoded/youcoded', '--flag', 'a b']);
    expect(opts.detached).toBe(true);
  });

  it('asking twice while the first helper waits opens the app once; a helper that died is replaced', () => {
    const first = fakeChild(); const spawnFn = vi.fn((..._a: any[]) => first);
    const go = () => relaunchApp({ ...base, platform: 'linux', builtin: vi.fn(), spawn: spawnFn as any });
    go(); go();
    expect(spawnFn).toHaveBeenCalledTimes(1);
    first.exitCode = 1;
    go();
    expect(spawnFn).toHaveBeenCalledTimes(2);
  });

  it('falls back to the built-in restart when the helper cannot start', () => {
    for (const bad of [() => { return Object.assign(fakeChild(), { pid: undefined }); }, () => { throw new Error('EAGAIN'); }]) {
      resetLinuxRelaunchForTests();
      const builtin = vi.fn();
      relaunchApp({ ...base, platform: 'linux', builtin, spawn: bad as any });
      expect(builtin).toHaveBeenCalledTimes(1);
    }
  });
});

describe('what is started', () => {
  const mount = '/tmp/.mount_YouCodXYZ';
  const env = { APPIMAGE: '/home/me/My Apps/YouCoded.AppImage', APPDIR: mount, PATH: `${mount}:${mount}/usr/sbin:/usr/bin`, LD_LIBRARY_PATH: `${mount}/usr/lib`, HOME: '/home/me' };

  it('an AppImage restarts from its image file, without the old copy\'s temporary folders', () => {
    const r = linuxRestartCommand(`${mount}/youcoded`, [`${mount}/youcoded`, '--no-sandbox'], env);
    expect(r.command).toBe('/home/me/My Apps/YouCoded.AppImage');
    expect(r.args).toEqual(['--no-sandbox']);
    expect(r.env.PATH).toBe('/usr/bin');
    expect(r.env).not.toHaveProperty('LD_LIBRARY_PATH');
    expect(r.env.HOME).toBe('/home/me');
  });

  it('another program\'s AppImage settings never make an installed YouCoded restart as that program', () => {
    const r = linuxRestartCommand('/opt/YouCoded/youcoded', ['x'], env);
    expect(r.command).toBe('/opt/YouCoded/youcoded');
    expect(r.env).toBe(env);
  });
});

describe.runIf(process.platform === 'linux')('the real helper', () => {
  it('starts the new copy only after the old one is completely gone, with its arguments intact', async () => {
    const out = path.join(dir, 'started');
    const old = spawn('sleep', ['600'], { stdio: 'ignore' });
    let helper: any;
    const leaked = fs.openSync('/dev/null', 'r');
    const script = 'printf "%s|" "$@" > "$0.tmp" && mv "$0.tmp" "$0"';
    relaunchApp({
      platform: 'linux', electron: true, pid: old.pid!, execPath: '/bin/sh', argv: ['x', '-c', script, out, 'a b', "it's; $HOME"], env: process.env,
      // fd 12 stands for a file Electron left open: it must not reach the new copy.
      spawn: ((cmd: string, args: string[], o: any) => {
        const stdio: any[] = [...o.stdio]; stdio[12] = leaked;
        return (helper = spawn(cmd, args, { ...o, stdio }));
      }) as any, builtin: () => { throw new Error('built-in used'); },
    });
    try {
      helper.stdin.end(); // the old copy's end of the pipe closes first, while its process is still there
      await new Promise((r) => setTimeout(r, 300)); // settle: proves the negative (nothing started yet)
      expect(fs.existsSync(out)).toBe(false);
      await vi.waitFor(() => expect(fs.readdirSync(`/proc/${helper.pid}/fd`).sort()).toEqual(['0', '1', '2']));
      old.kill('SIGKILL');
      await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true));
      expect(fs.readFileSync(out, 'utf8')).toBe("a b|it's; $HOME|");
    } finally { fs.closeSync(leaked); old.kill('SIGKILL'); helper?.kill('SIGKILL'); }
  });
});

describe('the one-time heads-up', () => {
  const opts = (mark: 0 | 1) => {
    const statusPath = path.join(dir, 'status');
    fs.writeFileSync(statusPath, `Name:\tyoucoded\nNoNewPrivs:\t${mark}\nSeccomp:\t0\n`);
    return { platform: 'linux' as const, statusPath, markerPath: path.join(dir, 'marker') };
  };
  it('shows once ever for a blocked copy, not again in a second window or on the next start', async () => {
    expect(await takePasswordBlockedNotice(opts(1))).toBe(true);
    expect(await takePasswordBlockedNotice(opts(1))).toBe(false);
    resetLinuxRelaunchForTests(); // the next start
    expect(await takePasswordBlockedNotice(opts(1))).toBe(false);
  });
  it('never shows for a copy that can ask, nor off Linux, and leaves nothing behind', async () => {
    expect(await takePasswordBlockedNotice(opts(0))).toBe(false);
    resetLinuxRelaunchForTests();
    expect(await takePasswordBlockedNotice({ ...opts(1), platform: 'win32' })).toBe(false);
    expect(fs.existsSync(path.join(dir, 'marker'))).toBe(false);
  });
  it('reads only the exact mark', () => {
    expect(hasNoNewPrivs('NoNewPrivs:\t1\n')).toBe(true);
    expect(hasNoNewPrivs('NoNewPrivs:\t0\nCapEff:\t1\n')).toBe(false);
  });
});

it('every restart in the app goes through relaunchApp, never Electron\'s own', () => {
  const root = path.resolve(__dirname, '../src/main');
  const hits = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .filter((f) => fs.readFileSync(path.join(root, f), 'utf8').split('\n').some((l) => /\bapp\.relaunch\s*\(/.test(l.replace(/\/\/.*$/, '').replace(/^\s*\/?\*.*$/, ''))))
    .map((f) => f.split(path.sep).join('/'));
  expect(hits).toEqual(['linux-relaunch.ts']);
});
