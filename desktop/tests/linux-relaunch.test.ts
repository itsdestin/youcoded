// Card #370: on Linux, Electron's own restart leaves the app unable to ask for the person's password ever again, so the
// app starts itself through its own waiting helper there. Windows, Mac and the phone's backend keep the built-in one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('electron', () => ({ app: { relaunch: vi.fn() } }));
import { linuxRestartCommand, relaunchApp, resetLinuxRelaunchForTests } from '../src/main/linux-relaunch';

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
    expect(args.slice(3)).toEqual(['bash', '77', '', '/opt/YouCoded/youcoded', '--flag', 'a b']);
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

  it('an AppImage that runs unpacked restarts unpacked, and waits for the old folder to go', () => {
    const dirU = '/tmp/appimage_extracted_8c42';
    const r = linuxRestartCommand(`${dirU}/youcoded`, ['x'], { ...env, APPDIR: dirU });
    expect(r.env.APPIMAGE_EXTRACT_AND_RUN).toBe('1');
    expect(r.unpacked).toBe(dirU);
    expect(linuxRestartCommand(`${mount}/youcoded`, ['x'], env).env).not.toHaveProperty('APPIMAGE_EXTRACT_AND_RUN');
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

  it('opens even if the old copy is never cleaned up by whatever started it, or something else holds the pipe', async () => {
    const out = path.join(dir, 'started');
    // exec replaces the shell that started the short sleep, so nobody collects it: it stays a finished-but-listed
    // process. It must end after the exec, or the shell collects it first and there is nothing to find.
    const parent = spawn('bash', ['-c', 'sleep 0.5 & echo $!; exec sleep 600'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let helper: any;
    try {
      const pid = await new Promise<number>((r) => parent.stdout!.once('data', (d) => r(Number(String(d).trim()))));
      await vi.waitFor(() => expect(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')).toContain(') Z '), { timeout: 4000 });
      relaunchApp({
        platform: 'linux', electron: true, pid, execPath: '/bin/sh', argv: ['x', '-c', ': > "$0"', out], env: process.env,
        spawn: ((...a: Parameters<typeof spawn>) => (helper = (spawn as any)(...a))) as any, builtin: () => { throw new Error('built-in used'); },
      });
      await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true)); // the pipe is still open here
    } finally { parent.kill('SIGKILL'); helper?.kill('SIGKILL'); }
  });

  it('opens when something else still holds the pipe after the old copy ends, once its unpacked folder is gone', async () => {
    const out = path.join(dir, 'started');
    const unpacked = path.join(dir, 'appimage_extracted_test'); fs.mkdirSync(unpacked);
    const image = path.join(dir, 'App.AppImage'); fs.writeFileSync(image, `#!/bin/sh\nprintf %s "$APPIMAGE_EXTRACT_AND_RUN" > "${out}.tmp" && mv "${out}.tmp" "${out}"\n`, { mode: 0o755 });
    const old = spawn('sleep', ['600'], { stdio: 'ignore' });
    let helper: any;
    try {
      relaunchApp({
        platform: 'linux', electron: true, pid: old.pid!, execPath: `${unpacked}/youcoded`, argv: ['x'], env: { ...process.env, APPIMAGE: image, APPDIR: unpacked },
        spawn: ((...a: Parameters<typeof spawn>) => (helper = (spawn as any)(...a))) as any, builtin: () => { throw new Error('built-in used'); },
      });
      // The helper must already be waiting on the pipe, or this would not test that wait: its files closed, then settle.
      await vi.waitFor(() => expect(fs.readdirSync(`/proc/${helper.pid}/fd`).length).toBe(3));
      await new Promise((r) => setTimeout(r, 300)); // settle
      const ended = new Promise((r) => old.once('exit', r));
      old.kill('SIGKILL'); await ended;
      // helper.stdin is never closed here. 2.5 s is past the 2 s pause and short of the 5 s limit on waiting for the folder.
      await new Promise((r) => setTimeout(r, 2500)); // settle: proves the negative (the folder is still there)
      expect(fs.existsSync(out)).toBe(false);
      fs.rmdirSync(unpacked);
      await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true));
      expect(fs.readFileSync(out, 'utf8')).toBe('1');
    } finally { old.kill('SIGKILL'); helper?.kill('SIGKILL'); }
  });
});

it('every restart in the app goes through relaunchApp, never Electron\'s own', () => {
  const root = path.resolve(__dirname, '../src/main');
  const hits = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .filter((f) => fs.readFileSync(path.join(root, f), 'utf8').split('\n').some((l) => /\bapp\.relaunch\s*\(/.test(l.replace(/\/\/.*$/, '').replace(/^\s*\/?\*.*$/, ''))))
    .map((f) => f.split(path.sep).join('/'));
  expect(hits).toEqual(['linux-relaunch.ts']);
  // …and the three places that restart really call it: the update installer, the quit watchdog and the quit itself.
  for (const [file, use] of [['update-service.ts', 'appRelaunch: () => relaunchApp()'], ['app-restart.ts', 'relaunch: () => relaunchApp()'], ['main.ts', 'onWillQuit(() => relaunchApp())']]) {
    expect(fs.readFileSync(path.join(root, file), 'utf8')).toContain(use);
  }
});
