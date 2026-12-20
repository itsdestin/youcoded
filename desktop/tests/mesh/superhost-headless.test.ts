// The headless side of a super-host: the start-at-login unit (temp folders ONLY, systemctl is never called), the secret-store gate, the platform word,
// the command line, and pairing a box with no screen (real services over the stand-in relay; the matching number is checked on the screen device).
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hostOs } from '../../src/main/headless/host-os';
import { installUnit, uninstallUnit, unitText, UNIT_NAME } from '../../src/main/headless/superhost-unit';
import { runCli, superHostPaths, type CliEnv } from '../../src/main/headless/superhost-cli';
import { pairWithoutScreen, type PairIo } from '../../src/main/headless/superhost-pair';
import { serviceTarget, socketTarget, startControlSocket } from '../../src/main/headless/superhost-control';
import { insecureTestSealer } from '../../src/main/mesh/keystore';
import { MeshService } from '../../src/main/mesh/service';
import { FakeRelay } from './fake-relay';
import { tmp } from './helpers';

const IN = { nodePath: '/usr/bin/node', launcherPath: '/opt/yc/dist/main/headless/superhost-main.js', userDataDir: '/home/u/.local/share/youcoded-superhost' };

describe('start-at-login unit', () => {
  it('writes exactly one file under the given config folder, holds no secret, and returns the commands instead of running them', async () => {
    const dir = tmp('unit-');
    const plan = await installUnit(dir, IN);
    expect(plan.wrote).toBe(true);
    expect(plan.file).toBe(path.join(dir, 'systemd', 'user', UNIT_NAME));
    expect(fs.readFileSync(plan.file, 'utf8')).toBe(unitText(IN));
    expect(plan.text).toContain('WantedBy=default.target');
    expect(plan.text).toContain('Environment=ELECTRON_RUN_AS_NODE=1');   // the installed app has no node: its own binary runs the launcher
    expect(plan.text).toContain('RestartPreventExitStatus=3');          // a deliberate refusal is not retried in a loop
    expect(plan.text).not.toMatch(/KEY|TOKEN|SECRET/i);
    expect(plan.nextSteps.join('\n')).toContain('systemctl --user enable --now');
    expect(fs.readdirSync(path.dirname(plan.file))).toEqual([UNIT_NAME]); // no temp file left
  });
  it('dry run writes nothing', async () => {
    const dir = tmp('unit-dry-');
    const plan = await installUnit(dir, IN, { dryRun: true });
    expect(plan.wrote).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('uninstall removes only that file; dry run and a missing file change nothing', async () => {
    const dir = tmp('unit-un-');
    const other = path.join(dir, 'systemd', 'user', 'other.service'); fs.mkdirSync(path.dirname(other), { recursive: true }); fs.writeFileSync(other, 'x');
    await installUnit(dir, IN);
    expect((await uninstallUnit(dir, { dryRun: true })).removed).toBe(false);
    expect(fs.existsSync(path.join(dir, 'systemd', 'user', UNIT_NAME))).toBe(true);
    expect((await uninstallUnit(dir)).removed).toBe(true);
    expect((await uninstallUnit(dir)).removed).toBe(false);
    expect(fs.readdirSync(path.dirname(other))).toEqual(['other.service']);
  });
  it('quotes spaces and percent signs, and refuses relative paths and control characters', () => {
    const t = unitText({ ...IN, nodePath: '/opt/my node/bin/node', launcherPath: '/opt/100%/x.js' });
    expect(t).toContain('ExecStart="/opt/my node/bin/node" "/opt/100%%/x.js" start');
    expect(() => unitText({ ...IN, launcherPath: 'relative.js' })).toThrow('unit-path-not-allowed');
    expect(() => unitText({ ...IN, launcherPath: '/x\nExecStart=/bin/evil' })).toThrow('unit-path-not-allowed');
    expect(() => unitText({ ...IN, userDataDir: 'rel' })).toThrow('unit-path-not-allowed');
  });
});

describe('platform word', () => {
  it('is the phone answer unless the super-host launcher says linux; no other desktop can be asked for', () => {
    expect(hostOs({})).toBe('android');
    expect(hostOs({ YOUCODED_HOST_OS: 'ios' })).toBe('ios');
    expect(hostOs({ YOUCODED_HEADLESS_PLATFORM: 'linux' })).toBe('linux');
    expect(hostOs({ YOUCODED_HEADLESS_PLATFORM: 'win32' })).toBe('android');
  });
});

describe('command line', () => {
  const quiet = (out: string[]): PairIo => ({ readLine: async () => null, print: (l) => out.push(l), sleep: async () => undefined });
  it('install-unit --dry-run prints the unit and the commands and writes nothing; the real run writes only under --config-dir', async () => {
    const dir = tmp('cli-'); const out: string[] = [];
    const env = { env: { YOUCODED_USER_DATA: '/home/u/sh' } as NodeJS.ProcessEnv, home: '/home/u', nodePath: '/usr/bin/node', launcherPath: IN.launcherPath };
    expect(await runCli(['install-unit', '--dry-run', '--config-dir', dir], env, quiet(out))).toBe(0);
    expect(out.join('\n')).toContain('Would write');
    expect(out.join('\n')).toContain('YOUCODED_USER_DATA=/home/u/sh');
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(await runCli(['install-unit', '--config-dir', dir], env, quiet([]))).toBe(0);
    expect(fs.existsSync(path.join(dir, 'systemd', 'user', UNIT_NAME))).toBe(true);
    expect(await runCli(['uninstall-unit', '--config-dir', dir], env, quiet([]))).toBe(0);
    expect(fs.existsSync(path.join(dir, 'systemd', 'user', UNIT_NAME))).toBe(false);
    expect(await runCli(['nonsense'], env, quiet([]))).toBe(2);
  });
  it('default folders are the super-host\'s own and are only computed, never created', () => {
    const p = superHostPaths({ env: {}, home: '/home/u', nodePath: '', launcherPath: '' });
    expect(p.userData).toBe('/home/u/.local/share/youcoded-superhost');
    expect(p.configDir).toBe('/home/u/.config');
    expect(p.socket).toBe('/home/u/.local/share/youcoded-superhost/superhost/control.sock');
  });
  it('pair with no running super-host says so', async () => {
    const out: string[] = [];
    const env = { env: { YOUCODED_USER_DATA: tmp('nosock-') } as NodeJS.ProcessEnv, home: '/h', nodePath: '', launcherPath: '' };
    expect(await runCli(['pair'], env, quiet(out))).toBe(1);
    expect(out.join(' ')).toContain('not running');
  });
});

describe('pairing a box with no screen', () => {
  const live: Array<{ stop(): Promise<void> }> = []; const socks: Array<{ close(): Promise<void> }> = [];
  let relay: FakeRelay;
  afterEach(async () => { while (socks.length) await socks.pop()!.close(); while (live.length) await live.pop()!.stop(); await relay?.close(); });
  const mk = async (name: string, keeper = false): Promise<MeshService> => {
    const s = new MeshService({ userData: tmp(`sh-${name}-`), sealer: insecureTestSealer({ testMode: true }), testMode: true, relayUrl: relay.url, deviceName: name, platform: 'linux', log: () => undefined, relayBaseDelayMs: 20, genTakeoverMs: 150, headsEveryMs: 1000, ...(keeper ? { keeper: true, replicator: true } : {}) });
    await s.start(); live.push(s); return s;
  };
  const until = async (cond: () => boolean, what: string, ms = 60_000): Promise<void> => { const t0 = performance.now(); while (!cond()) { if (performance.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 15)); } };
  // WHY an effectively endless give-up time: the box counts its give-up time in the polls it was ASKED to sleep (500 ms each, 6 minutes in all), but this test's typist sleeps only 20 ms per poll to keep the test fast, so the
  // real time the box would wait was about 14 seconds. On a busy machine the screen device's prompt took longer than that, the box gave up ("Timed out waiting for approval") and the test saw 'failed'. The wait the
  // test cares about is bounded by `until` and the test's own timeout instead, which do not depend on how fast the machine is.
  const patient = { giveUpMs: Number.MAX_SAFE_INTEGER };
  /** A person at a terminal: types the given lines; sleeping is real but short. */
  const typist = (lines: string[], out: string[]): PairIo => ({ readLine: async () => lines.shift() ?? null, print: (l) => out.push(l), sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))) });

  it('the box types the code, shows the matching number, the screen device sees the same number and approves; the box is then a keeper in the set', async () => {
    relay = await new FakeRelay().ready();
    const screen = await mk('Desktop'); const box = await mk('Pi', true);
    await screen.createSet(); await screen.openRelay(); await until(() => screen.status().relay === 'ready', 'screen on relay');
    const { code } = await screen.openPairingViaRelay();
    const out: string[] = [];
    const paired = pairWithoutScreen(serviceTarget(box), typist(['not a code', code], out), patient);
    await until(() => !!screen.pairingPrompt(), 'the screen device asks "Add this device?"');
    const shown = screen.pairingPrompt()!;
    await until(() => out.some((l) => l.startsWith('Matching number:')), 'the box shows its number');
    expect(out.find((l) => l.startsWith('Matching number:'))).toBe(`Matching number: ${shown.sas}`);   // the check is on the device with the screen
    expect(box.status().inSet).toBe(false);                                                         // nothing is added before the person approves there
    await screen.hostPairingDecide(shown.conn, true);
    expect(await paired, out.join(' | ')).toBe('paired');
    expect(box.status().inSet).toBe(true);
    expect(box.status().keeper).toBe(true);
    expect(out).toContain('That code does not look right. Check it and try again.');
    expect(out.join('\n')).not.toContain(code);                                                      // the typed code is never echoed
    expect(await pairWithoutScreen(serviceTarget(box), typist([], []))).toBe('already-in-a-set');     // a box that now has other devices in its set
  });

  it('a declined pairing ends as failed with a fixed phrase; already in a set and cancelled are told apart', async () => {
    relay = await new FakeRelay().ready();
    const screen = await mk('Desktop'); const box = await mk('Pi');
    await screen.createSet(); await screen.openRelay(); await until(() => screen.status().relay === 'ready', 'screen on relay');
    const { code } = await screen.openPairingViaRelay();
    const out: string[] = [];
    const r = pairWithoutScreen(serviceTarget(box), typist([code], out), patient);
    await until(() => !!screen.pairingPrompt(), 'prompt');
    await screen.hostPairingDecide(screen.pairingPrompt()!.conn, false);
    expect(await r).toBe('failed');
    expect(await pairWithoutScreen(serviceTarget(screen), typist([], []))).toBe('cancelled');   // a set of one is not "already in a set": typing a code joins it to the other device's
    expect(await pairWithoutScreen(serviceTarget(await mk('Empty')), typist([], []))).toBe('cancelled');
  });

  it('the local socket answers only status / join / join-status / make-super-host / quit, is private to the owner, and carries a pairing end to end', async () => {
    relay = await new FakeRelay().ready();
    const screen = await mk('Desktop'); const box = await mk('Pi', true);
    await screen.createSet(); await screen.openRelay(); await until(() => screen.status().relay === 'ready', 'screen on relay');
    const sock = path.join(tmp('sock-'), 'superhost', 'control.sock');
    socks.push(await startControlSocket(box, sock));
    expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(sock)).mode & 0o777).toBe(0o700);
    const t = socketTarget(sock);
    expect(await t.status()).toMatchObject({ inSet: false, keeper: true });
    expect((await t.join('short')).error).toBe('invalid-code');
    const { code } = await screen.openPairingViaRelay();
    const out: string[] = [];
    const r = pairWithoutScreen(t, typist([code], out), patient);
    await until(() => !!screen.pairingPrompt(), 'prompt');
    await screen.hostPairingDecide(screen.pairingPrompt()!.conn, true);
    expect(await r).toBe('paired');
    // an unknown command is refused; nothing else is reachable
    const net = await import('node:net');
    const reply = await new Promise<string>((res) => { const c = net.connect(sock); c.on('connect', () => c.write('{"cmd":"remove","device":"x"}\n')); c.on('data', (d) => { res(d.toString()); c.end(); }); });
    expect(JSON.parse(reply)).toEqual({ ok: false, error: 'unknown-command' });
  });

  it('a stale socket file is replaced, but a regular file at that path is never deleted', async () => {
    relay = await new FakeRelay().ready();
    const box = await mk('Pi', true);
    const d = tmp('sock2-'); const f = path.join(d, 'control.sock'); fs.writeFileSync(f, 'precious');
    await expect(startControlSocket(box, f)).rejects.toThrow('control-path-not-a-socket');
    expect(fs.readFileSync(f, 'utf8')).toBe('precious');
  });

  it('a control socket that something still answers on is not taken over, a left-over one is, and a socket that never answers times out', async () => {
    const box = await mk('Pi', true);
    const d = tmp('sock3-'); const f = path.join(d, 'control.sock');
    const first = await startControlSocket(box, f);
    await expect(startControlSocket(box, f)).rejects.toThrow('control-socket-in-use');
    expect(await socketTarget(f).status()).toMatchObject({ keeper: true });          // the first one is untouched
    await first.close();
    // a socket file nobody listens on (a killed run): replaced
    const killed = spawn(process.execPath, ['-e', `require('net').createServer().listen(process.argv[1], () => console.log('up'))`, f], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>((r) => killed.stdout.once('data', () => r()));
    killed.kill('SIGKILL'); await new Promise<void>((r) => killed.once('exit', () => r()));
    expect(fs.lstatSync(f).isSocket()).toBe(true);                                   // the file is still there, nobody answers on it
    const again = await startControlSocket(box, f);
    await again.close();
    // something that accepts and says nothing: the call gives up instead of hanging
    const mute = net.createServer(() => undefined); const g = path.join(d, 'mute.sock'); await new Promise<void>((r) => mute.listen(g, r));
    const t0 = Date.now();
    await expect(socketTarget(g).status()).rejects.toThrow('superhost-not-responding');
    expect(Date.now() - t0).toBeLessThan(10_000);
    mute.close();
  }, 30_000);

  describe('setup, the one command', () => {
    const mkBox = async (): Promise<MeshService> => {
      const s = new MeshService({ userData: tmp('sh-box-'), sealer: insecureTestSealer({ testMode: true }), testMode: true, relayUrl: relay.url, deviceName: 'Pi', platform: 'linux', log: () => undefined, relayBaseDelayMs: 20, genTakeoverMs: 150, headsEveryMs: 1000, replicator: true });
      await s.start(); live.push(s); return s;
    };
    /** A fake machine: records every program it was asked to run, answers like a box where linger is still off. */
    const machine = (o: { enableCode?: number; linger?: string } = {}) => {
      const calls: string[] = [];
      const run = async (cmd: string, args: string[]) => {
        calls.push([cmd, ...args].join(' '));
        if (cmd === 'loginctl' && args[0] === 'show-user') return { code: 0, out: `${o.linger ?? 'no'}\n` };
        if (args.includes('enable')) return { code: o.enableCode ?? 0, out: '' };
        return { code: 0, out: '' };
      };
      return { calls, run };
    };
    const world = async () => {
      relay = await new FakeRelay().ready();
      const screen = await mk('Desktop'); const box = await mkBox();
      await screen.createSet(); await screen.openRelay(); await until(() => screen.status().relay === 'ready', 'screen on relay');
      const root = tmp('setup-'); const home = path.join(root, 'home');
      const cli: CliEnv = { env: { USER: 'u', XDG_DATA_HOME: path.join(root, 'data'), XDG_CONFIG_HOME: path.join(root, 'config') }, home, nodePath: '/opt/YouCoded/youcoded', launcherPath: '/opt/YouCoded/resources/app.asar/dist/main/headless/superhost-main.js', platform: 'linux', arch: 'x64', prepareAppImage: async () => true /* WHY faked: the download and unpacking have their own tests (superhost-appimage.test.ts) */ };
      const p = superHostPaths(cli);
      let quits = 0; let starts = 0; let sock: { close(): Promise<void> } | null = null;
      const open = async () => { sock = await startControlSocket(box, p.socket, () => { quits++; void sock?.close(); }); socks.push({ close: async () => { await sock?.close().catch(() => undefined /* benign: already closed by quit */); } }); };
      return { screen, box, cli, p, open, counts: () => ({ quits, starts }), start: async () => { starts++; await open(); } };
    };
    const approve = async (screen: MeshService): Promise<void> => { await until(() => !!screen.pairingPrompt(), 'prompt'); await screen.hostPairingDecide(screen.pairingPrompt()!.conn, true); };

    it('starts the box, pairs with the number approved on the screen device, turns super-host on, enables start at login and says what to do about staying on with nobody logged in', async () => {
      const w = await world(); const m = machine();
      const { code } = await w.screen.openPairingViaRelay();
      const out: string[] = [];
      const done = runCli(['setup'], { ...w.cli, run: m.run, startBackend: w.start }, typist([code], out));
      await approve(w.screen);
      expect(await done).toBe(0);
      expect(w.counts()).toEqual({ quits: 1, starts: 1 });                       // our own copy steps aside for the unit
      expect(w.box.status().inSet).toBe(true);
      expect(w.box.status().keeper).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(w.p.userData, 'mesh-switch.json'), 'utf8'))).toEqual({ enabled: true });
      const unit = path.join(w.p.configDir, 'systemd', 'user', UNIT_NAME);
      expect(fs.readFileSync(unit, 'utf8')).toContain(`ExecStart="${path.join(w.p.userData, 'app', 'youcoded')}" "${path.join(w.p.userData, 'app', 'resources', 'app.asar', 'dist', 'main', 'headless', 'superhost-main.js')}" start`);
      expect(m.calls).toEqual(['systemctl --user daemon-reload', `systemctl --user enable --now ${UNIT_NAME}`, 'loginctl show-user u --property=Linger --value', 'loginctl enable-linger u']);
      expect(out.join('\n')).toContain('Turned on running with nobody logged in.');
      expect(out.join('\n')).toContain('Tip: Claude can run commands on this computer.');
      expect(out.indexOf('Done. This computer is now your super-host.')).toBeGreaterThan(out.findIndex((l) => l.startsWith('Tip:')));
      expect(out.join('\n')).toContain('Done. This computer is now your super-host.');
      expect(out.join('\n')).not.toContain(code);
    });

    it('linger is turned on without asking; a refusal prints the command to run later and setup still finishes; already on says nothing about it', async () => {
      const w = await world(); const m = machine();
      const { code } = await w.screen.openPairingViaRelay();
      const refused = async (cmd: string, args: string[]) => (cmd === 'loginctl' && args[0] === 'enable-linger' ? { code: 1, out: '' } : m.run(cmd, args));
      const o1: string[] = [];
      const done = runCli(['setup'], { ...w.cli, run: refused, startBackend: w.start }, typist([code], o1));
      await approve(w.screen);
      expect(await done).toBe(0);
      expect(o1).toContain('To do it later, run: loginctl enable-linger u');
      expect(o1[o1.length - 1]).toBe('Done. This computer is now your super-host.');
      const w2m = machine({ linger: 'yes' }); const out: string[] = [];
      expect(await runCli(['setup'], { ...w.cli, run: w2m.run, startBackend: w.start }, typist([], out))).toBe(0);
      expect(w2m.calls.some((c) => c.includes('enable-linger'))).toBe(false);
      expect(out.join('\n')).not.toContain('nobody is logged in');
    });

    it('running it again on a set-up box starts nothing new, pairs nothing and still ends done', async () => {
      const w = await world(); const m = machine({ linger: 'yes' });
      const { code } = await w.screen.openPairingViaRelay();
      const first = runCli(['setup'], { ...w.cli, run: m.run, startBackend: w.start }, typist([code], []));
      await approve(w.screen); expect(await first).toBe(0);
      await w.open();                                                             // the unit has started it, as systemd would
      const before = w.counts(); const out: string[] = [];
      expect(await runCli(['setup'], { ...w.cli, run: m.run, startBackend: w.start }, typist([], out))).toBe(0);
      expect(w.counts()).toEqual(before);
      expect(out.join('\n')).not.toContain('Type the code');
      expect(out[out.length - 1]).toBe('Done. This computer is now your super-host.');
    });

    it('when systemctl cannot enable the unit it says so with the exact command and exits 1', async () => {
      const w = await world(); const m = machine({ enableCode: 1 });
      const { code } = await w.screen.openPairingViaRelay(); const out: string[] = [];
      const done = runCli(['setup'], { ...w.cli, run: m.run, startBackend: w.start }, typist([code], out));
      await approve(w.screen);
      expect(await done).toBe(1);
      expect(out.join('\n')).toContain(`systemctl --user enable --now ${UNIT_NAME}`);
      expect(w.counts().starts).toBe(2);                                          // it was brought back up so the box is not left dead
    });

    it('refuses other systems by name before starting anything', async () => {
      const w = await world(); const out: string[] = [];
      expect(await runCli(['setup'], { ...w.cli, platform: 'darwin', startBackend: w.start }, typist([], out))).toBe(1);
      expect(w.counts().starts).toBe(0);
      expect(fs.existsSync(path.join(w.p.userData, 'mesh-switch.json'))).toBe(false);
    });

    it('status and stop talk to the running box, and say so plainly when it is not running', async () => {
      const w = await world(); const m = machine(); const out: string[] = [];
      expect(await runCli(['status'], { ...w.cli, run: m.run }, typist([], out))).toBe(1);
      expect(out.join('\n')).toContain('The super-host is not running.');
      await w.open();
      out.length = 0;
      expect(await runCli(['status'], { ...w.cli, run: m.run }, typist([], out))).toBe(0);
      expect(out).toContain('This computer is not in a set yet. Run: youcoded-superhost setup');
      expect(out).toContain('It cannot update itself: its own copy of YouCoded is missing.');   // the fake setup never made one
      expect(await runCli(['stop'], { ...w.cli, run: m.run }, typist([], out))).toBe(0);
      expect(m.calls).toContain(`systemctl --user stop ${UNIT_NAME}`);
      await until(() => w.counts().quits === 1, 'the quit is carried out');
    });
  });
});
