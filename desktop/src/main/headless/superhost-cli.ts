// The super-host's command line (everything EXCEPT `start`, which boots the whole backend and lives in superhost-main.ts):
//   setup                                         the one command: start, pair, turn super-host on, start at login (talks to the running backend over its local socket)
//   status | stop                                 is it running / stop the running one
//   install-unit [--config-dir DIR] [--dry-run]   write the start-at-login unit (never runs systemctl; prints what to run)
//   uninstall-unit [--config-dir DIR] [--dry-run]
//   pair                                          type the code a screen device shows
// WHY a separate, plain module: none of this needs Electron, the app's data or the network, so it loads and tests without booting anything.
// Everything that touches the machine (starting the backend, systemctl, loginctl) comes in through CliEnv, so tests run with fakes and never touch a real one.
import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { installUnit, uninstallUnit, UNIT_NAME } from './superhost-unit';
import { pairWithoutScreen, type PairIo } from './superhost-pair';
import { socketTarget, type PairTarget } from './superhost-control';

export interface RunResult { code: number; out: string }
export interface CliEnv {
  env: NodeJS.ProcessEnv; home: string; nodePath: string; launcherPath: string;
  platform?: NodeJS.Platform;
  /** Run a program and wait (systemctl, loginctl). Never a shell. */
  run?: (cmd: string, args: string[]) => Promise<RunResult>;
  /** Start the windowless backend detached from this terminal; its words go to `logFile`. */
  startBackend?: (logFile: string) => Promise<void>;
  /** Replaceable so tests can talk to a fake instead of a socket. */
  target?: (socket: string) => PairTarget;
}
export const realCliEnv = (launcherPath: string): CliEnv => ({
  env: process.env, home: os.homedir(), nodePath: process.execPath, launcherPath, platform: process.platform,
  run: (cmd, args) => new Promise((res) => execFile(cmd, args, { timeout: 30_000 }, (err, out, errOut) => res({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0, out: `${out}${errOut}` }))),
  startBackend: async (logFile) => {
    await fs.promises.mkdir(path.dirname(logFile), { recursive: true, mode: 0o700 });
    const fd = await fs.promises.open(logFile, 'a', 0o600);
    // WHY the same program and launcher file with `start`: a copy that behaves exactly like the one the start-at-login unit runs
    const child = spawn(process.execPath, [ownLauncher(), 'start'], { detached: true, stdio: ['ignore', fd.fd, fd.fd], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    child.unref();
    await fd.close();
  },
});
function ownLauncher(): string { return process.argv[1] ?? __filename; }

/** The folders a super-host uses: its own data (never the desktop app's), the control socket inside it, and the owner's user-unit config folder. Pure: creates nothing. */
export function superHostPaths(c: CliEnv): { userData: string; socket: string; configDir: string; log: string } {
  const userData = c.env.YOUCODED_USER_DATA || path.join(c.env.XDG_DATA_HOME || path.join(c.home, '.local', 'share'), 'youcoded-superhost');
  return { userData, socket: path.join(userData, 'superhost', 'control.sock'), configDir: c.env.XDG_CONFIG_HOME || path.join(c.home, '.config'), log: path.join(userData, 'superhost', 'superhost.log') };
}

function flag(argv: string[], name: string): string | undefined { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; }

const REASONS: Record<string, string> = {
  'no-chat-store': 'The chat store is not on.',
  'not-in-set': 'This computer is not in your set yet.',
  phone: 'A phone cannot be the super-host.',
  'no-secret-store': 'The key store is not ready.',
};
const MAX_START_WAIT = 120; // x 500 ms

/** The AppImage is a loose file that mounts itself somewhere temporary on each run: a start-at-login unit cannot point at it. */
const isAppImage = (c: CliEnv): boolean => !!c.env.APPIMAGE || /\/\.mount_[^/]+\//.test(c.nodePath);

/** The Mesh is off by default in every data folder; running setup is the deliberate act that turns it on in THIS super-host folder (never the desktop app's). Same file the app reads (mesh/config.ts). */
async function switchMeshOnHere(userData: string): Promise<void> {
  const file = path.join(userData, 'mesh-switch.json');
  await fs.promises.mkdir(userData, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify({ enabled: true }), { mode: 0o600 });
  await fs.promises.rename(tmp, file);
}

/** Can the windowless super-host install its own updates? NOT YET, on any install: it has no update service of its own, and a package install would also need an administrator password.
 *  WHY said out loud: an always-on box that never updates is a security risk, so `status` must not let it look fine. When the box gains its own updater this returns true for the installs that can use it and the lines below go quiet. */
export function superHostCanUpdateItself(): boolean { return false; }
export function selfUpdateLines(c: CliEnv): string[] {
  if (superHostCanUpdateItself()) return [];
  return isAppImage(c)
    ? ['It cannot update itself. Replace the AppImage with the new version yourself.']
    : ['It cannot update itself: installing an update needs an administrator password.', 'When a new version comes out, install it yourself.'];
}

async function isUp(c: CliEnv, sock: string): Promise<PairTarget | null> {
  const t = (c.target ?? socketTarget)(sock);
  try { await t.status(); return t; } catch { return null; /* benign: nothing is listening, which is the answer */ }
}

async function setup(c: CliEnv, io: PairIo): Promise<number> {
  const p = superHostPaths(c); const run = c.run!; const platform = c.platform ?? process.platform;
  if (platform !== 'linux') { io.print('Setup only works on Linux for now.'); return 1; }
  if (isAppImage(c)) { io.print('Setup needs the installed app (the .deb, .rpm or Arch package), not the AppImage. The AppImage cannot start itself at login.'); return 1; }
  let target = await isUp(c, p.socket); let weStarted = false;
  if (!target) {
    io.print('Starting the super-host on this computer...');
    await switchMeshOnHere(p.userData);
    try { await c.startBackend!(p.log); } catch { io.print(`Could not start it. Look at ${p.log}.`); return 1; }
    weStarted = true;
    for (let i = 0; i < MAX_START_WAIT && !target; i++) { await io.sleep(500); target = await isUp(c, p.socket); }
    if (!target) { io.print(`It did not start. Look at ${p.log}.`); return 1; }
  }
  const t = target;
  const st = await t.status();
  if (!st.inSet || st.alone) {
    if ((await pairWithoutScreen(t, io)) !== 'paired') return 1;
  }
  if (!(await t.status()).keeper) {
    const r = await t.makeSuperHost();
    if (!r.ok) { io.print(`Could not make this computer the super-host. ${REASONS[r.reason ?? ''] ?? 'Try again.'}`); return 1; }
  }
  // start at login: the unit owns the process from here on, so a copy we started ourselves steps aside first (two copies on one folder would clash)
  const unit = await installUnit(p.configDir, { nodePath: c.nodePath, launcherPath: c.launcherPath, userDataDir: p.userData });
  if (weStarted) {
    await t.quit().catch(() => ({ ok: false }));
    for (let i = 0; i < 40 && (await isUp(c, p.socket)); i++) await io.sleep(250);
  }
  const reload = await run('systemctl', ['--user', 'daemon-reload']);
  const enable = reload.code === 0 ? await run('systemctl', ['--user', 'enable', '--now', UNIT_NAME]) : reload;
  if (enable.code !== 0) {
    if (weStarted) await c.startBackend!(p.log).catch(() => undefined /* benign: the message below already tells the person it is not set up */);
    io.print('This computer is the super-host, but it could not be set to start at login.');
    io.print(`To do it yourself, run: systemctl --user enable --now ${UNIT_NAME}`);
    return 1;
  }
  io.print(`Start at login is on (${unit.file}).`);
  const linger = await run('loginctl', ['show-user', c.env.USER ?? os.userInfo().username, '--property=Linger', '--value']);
  if (linger.code === 0 && linger.out.trim() !== 'yes') {
    // WHY no question (owner, 2026-12-19): a super-host that stops when nobody is logged in is not a super-host. A refusal (permission) is told plainly and setup carries on.
    const who = c.env.USER ?? os.userInfo().username;
    const r = await run('loginctl', ['enable-linger', who]);
    io.print(r.code === 0 ? 'Turned on running with nobody logged in.' : `To do it later, run: loginctl enable-linger ${who}`);
  }
  // WHY a tip here: the box can run commands for Claude, so what it holds matters (wording to be edited by the owner)
  io.print('Tip: Claude can run commands on this computer. Use a computer or account that holds nothing sensitive.');
  io.print('Done. This computer is now your super-host.');
  return 0;
}

/** Runs setup / status / stop / install-unit / uninstall-unit / pair. Returns the process exit code (0 fine, 1 failed, 2 not understood). */
export async function runCli(argv: string[], c: CliEnv, io: PairIo): Promise<number> {
  const full: CliEnv = { ...c, run: c.run ?? realCliEnv(c.launcherPath).run, startBackend: c.startBackend ?? realCliEnv(c.launcherPath).startBackend };
  const [cmd] = argv; const p = superHostPaths(full);
  const dryRun = argv.includes('--dry-run');
  const configDir = flag(argv, '--config-dir') ?? p.configDir;
  if (cmd === 'setup') return setup(full, io);
  if (cmd === 'status') {
    const t = await isUp(full, p.socket);
    if (!t) { io.print('The super-host is not running. To set it up, run: youcoded-superhost setup'); return 1; }
    const s = await t.status();
    io.print('The super-host is running.');
    io.print(s.inSet && !s.alone ? (s.keeper ? 'This computer is your super-host.' : 'This computer is in your set, but is not the super-host.') : 'This computer is not in a set yet. Run: youcoded-superhost setup');
    const en = await full.run!('systemctl', ['--user', 'is-enabled', UNIT_NAME]);
    io.print(en.code === 0 ? 'It starts at login.' : 'It does not start at login.');
    for (const l of selfUpdateLines(full)) io.print(l);
    return 0;
  }
  if (cmd === 'stop') {
    const act = await full.run!('systemctl', ['--user', 'stop', UNIT_NAME]);
    const t = await isUp(full, p.socket);
    if (t) await t.quit().catch(() => ({ ok: false }));
    const en = await full.run!('systemctl', ['--user', 'is-enabled', UNIT_NAME]);
    io.print(act.code === 0 || t ? (en.code === 0 ? 'Stopped. It will start again at your next login.' : 'Stopped.') : 'The super-host was not running.');
    return 0;
  }
  if (cmd === 'install-unit') {
    const plan = await installUnit(configDir, { nodePath: c.nodePath, launcherPath: c.launcherPath, userDataDir: p.userData }, { dryRun });
    io.print(dryRun ? `Would write ${plan.file}:` : `Wrote ${plan.file}:`);
    for (const l of plan.text.trimEnd().split('\n')) io.print(`  ${l}`);
    io.print(dryRun ? 'Then you would run (nothing was changed):' : 'Nothing is switched on yet. To start it at login, run:');
    for (const l of plan.nextSteps) io.print(`  ${l}`);
    return 0;
  }
  if (cmd === 'uninstall-unit') {
    const r = await uninstallUnit(configDir, { dryRun });
    io.print(r.removed ? `Removed ${r.file}.` : dryRun ? `Would remove ${r.file} (nothing was changed).` : `Nothing to remove at ${r.file}.`);
    for (const l of r.nextSteps) io.print(`  ${l}`);
    return 0;
  }
  if (cmd === 'pair') {
    try { return (await pairWithoutScreen(socketTarget(p.socket), io)) === 'paired' ? 0 : 1; }
    catch { io.print('The super-host is not running. Start it first (youcoded-superhost start), then pair.'); return 1; }
  }
  io.print('Usage: youcoded-superhost setup | status | stop | start | pair | install-unit [--dry-run] [--config-dir DIR] | uninstall-unit [--dry-run] [--config-dir DIR]');
  return 2;
}
