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
import { compareVersions } from '../update-manifest-verify';
import { socketTarget, type PairTarget } from './superhost-control';
import { AppImageDownloadError, appImageLayout, defaultDownloadDir, downloadOfficialAppImage, installAppImageFile, readSkippedVersion, realSourceDeps, writePreStart, type AppImageLayout } from './superhost-appimage';

export interface RunResult { code: number; out: string }
export interface CliEnv {
  env: NodeJS.ProcessEnv; home: string; nodePath: string; launcherPath: string;
  platform?: NodeJS.Platform;
  /** Run a program and wait (systemctl, loginctl). Never a shell. */
  run?: (cmd: string, args: string[], timeoutMs?: number) => Promise<RunResult>;
  /** Start the windowless backend detached from this terminal; its words go to `logFile`. `cmd` is exactly what the start-at-login unit runs. The answer ends that one process. */
  startBackend?: (logFile: string, cmd: StartCommand) => Promise<Started | void>;
  /** Call `fn` if the person presses Ctrl+C or the connection drops; returns the way to stop listening. */
  onInterrupt?: (fn: () => void | Promise<void>) => () => void;
  /** Who is running this (0 = root or sudo), and the computer's ordinary users. */
  uid?: number;
  normalUsers?: () => Promise<string[]>;
  /** The processor type (process.arch). */
  arch?: string;
  /** The version of the app this command runs from: the floor for the first AppImage download. */
  appVersion?: string;
  /** Get the super-host's own AppImage in place and extracted (see prepareAppImage). Replaceable so tests do not download or extract. */
  prepareAppImage?: (c: CliEnv, layout: AppImageLayout, io: PairIo) => Promise<boolean>;
  /** Replaceable so tests can talk to a fake instead of a socket. */
  target?: (socket: string) => PairTarget;
  /** Test seam for the download (network, folder). */
  appImageSource?: Partial<import('./superhost-appimage').AppImageSourceDeps>;
}
export interface Started { kill(): void }
export interface StartCommand { exec: string; args: string[]; env: Record<string, string> }
/** This program's own version (the app's package.json beside dist/), or '0.0.0' when it cannot be read. */
function ownVersion(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- one startup read of a JSON file, as electron-headless.ts does
  try { return (require(path.resolve(__dirname, '..', '..', '..', 'package.json')) as { version: string }).version; } catch { return '0.0.0'; } // benign: an unreadable version means no floor, never a refused setup
}
export const realCliEnv = (launcherPath: string): CliEnv => ({
  env: process.env, home: os.homedir(), nodePath: process.execPath, launcherPath, platform: process.platform, appVersion: ownVersion(),
  uid: process.getuid?.(),
  normalUsers: async () => (await fs.promises.readFile('/etc/passwd', 'utf8').catch(() => '' /* benign: unreadable means none found, and root is refused either way */))
    .split('\n').map((line) => line.split(':')).filter((f) => Number(f[2]) >= 1000 && Number(f[2]) < 65534 && !/(nologin|false)$/.test(f[6] ?? '')).map((f) => f[0]),
  run: (cmd, args, timeoutMs) => new Promise((res) => execFile(cmd, args, { timeout: timeoutMs ?? 30_000 }, (err, out, errOut) => res({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0, out: `${out}${errOut}` }))),
  startBackend: async (logFile, cmd) => {
    await fs.promises.mkdir(path.dirname(logFile), { recursive: true, mode: 0o700 });
    const fd = await fs.promises.open(logFile, 'a', 0o600);
    // WHY the same program, launcher and settings as the start-at-login unit: a copy that behaves exactly like the one the unit runs
    const child = spawn(cmd.exec, cmd.args, { detached: true, stdio: ['ignore', fd.fd, fd.fd], env: { ...process.env, ...cmd.env } });
    child.unref();
    await fd.close();
    return { kill: () => { child.kill('SIGTERM'); } };
  },
  onInterrupt: (fn) => {
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    // WHY waited for (review F4): tidying up runs commands (switching it back off), which must finish before this process goes
    const on = (): void => { void Promise.resolve(fn()).finally(() => process.exit(130)); };
    for (const s of signals) process.on(s, on);
    return () => { for (const s of signals) process.off(s, on); };
  },
});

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
const UNPACK_MS = 15 * 60_000;
// WHY longer than systemd's own 90 s: it may take that long to end a stuck process, and giving up sooner reported a failure that was not one (review F7)
const STOP_MS = 150_000;

/** The command the person can actually type on THIS install, to put in front of `setup`, `status` or `stop`.
 *  A package has `youcoded-superhost`; an AppImage has no such command, only the file itself (the kept copy once it exists: the download may be deleted). */
export async function commandName(c: CliEnv): Promise<string> {
  const mine = c.env.APPIMAGE;
  if (!mine) return 'youcoded-superhost';
  const home = c.env.HOME || c.home;
  const kept = appImageLayout(home, superHostPaths(c).userData).target;
  const file = await fs.promises.access(kept).then(() => kept, () => mine /* benign: no kept copy yet, so the file they ran */);
  const short = file.startsWith(`${home}/`) ? `~/${file.slice(home.length + 1)}` : file;
  // a name with a space or a quote must be typed in quotes, where ~ does not work, so it is given in full
  return /^[A-Za-z0-9_./~+-]+$/.test(short) ? `${short} --super-host` : `'${file.replace(/'/g, `'\\''`)}' --super-host`;
}

/** The Mesh is off by default in every data folder; running setup is the deliberate act that turns it on in THIS super-host folder (never the desktop app's). Same file the app reads (mesh/config.ts). */
async function switchMeshOnHere(userData: string): Promise<void> {
  const file = path.join(userData, 'mesh-switch.json');
  await fs.promises.mkdir(userData, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify({ enabled: true }), { mode: 0o600 });
  await fs.promises.rename(tmp, file);
}

/** What `status` says when the super-host's own updating cannot work: its own copy of YouCoded is missing or its folder cannot be written. (Setup refuses to finish without a working copy, so this is a safety net for a copy that was deleted or a disk that changed.) Empty when all is well. */
export async function selfUpdateLines(c: CliEnv): Promise<string[]> {
  const l = appImageLayout(c.env.HOME || c.home, superHostPaths(c).userData);
  const ok = await fs.promises.access(l.target, fs.constants.X_OK).then(() => fs.promises.access(path.dirname(l.target), fs.constants.W_OK)).then(() => fs.promises.access(l.exec, fs.constants.X_OK)).then(() => true, () => false);
  const lines = ok ? [] : ['It cannot update itself: its own copy of YouCoded is missing.', `To fix it, run: ${await commandName(c)} setup`];
  // WHY (review): a newest version that kept failing to start was put back by the start-up script; the person should hear that, in plain words, not find an old version by surprise
  const back = await fs.promises.readFile(l.rolledBack, 'utf8').catch(() => '');
  const secs = Number(back.trim());
  if (Number.isFinite(secs) && secs > 0) lines.push(`The newest version kept failing to start, so the previous one was put back (${new Date(secs * 1000).toLocaleString()}).`);
  const skip = await readSkippedVersion(superHostPaths(c).userData);
  if (skip) lines.push(`It will not install version ${skip} again, only a newer one.`);
  return lines;
}

/** Say why the AppImage step failed, in plain words, and what to do. */
function downloadFailureLines(e: unknown): string[] {
  const why = e instanceof AppImageDownloadError ? e.why : 'network';
  if (why === 'unsupported-arch') return ['This computer is not supported yet.', 'The super-host needs an Intel or AMD computer for now.'];
  if (why === 'bad-signature' || why === 'bad-file') return ['The download did not pass its safety check, so it was not used.', 'Nothing was changed. Run setup again later.'];
  return ["Could not download the super-host's copy of YouCoded.", 'Check the internet connection, then run setup again.'];
}

/** Extract the kept AppImage. WHY its own step with its own long limit (review F6): on a slow computer it takes minutes, and inside the service's start it was cut off and tried again and again. */
async function unpack(c: CliEnv, l: AppImageLayout, io: PairIo): Promise<boolean> {
  await writePreStart(l.preStart);
  const r = await c.run!('/bin/sh', [l.preStart, l.target, l.appDir], UNPACK_MS);
  if (r.code === 0) return true;
  io.print('Could not unpack the super-host\'s copy of YouCoded.'); io.print(`To try again, run: ${await commandName(c)} setup`);
  return false;
}

/** Put the super-host's own AppImage in place and extract it. From an AppImage: that file is copied. From a package: the official AppImage is downloaded and checked. Prints and returns false on failure. */
export async function prepareAppImage(c: CliEnv, l: AppImageLayout, io: PairIo): Promise<boolean> {
  const p = superHostPaths(c);
  try {
    const mine = c.env.APPIMAGE;
    if (mine) await installAppImageFile(mine, l.target);
    else {
      io.print('Your installed YouCoded stays as it is. The super-host uses its own copy, which updates itself.');
      const dir = defaultDownloadDir(p.userData);
      const d = await downloadOfficialAppImage({ ...realSourceDeps({ say: (x) => io.print(x) }), currentVersion: c.appVersion ?? c.env.YOUCODED_APP_VERSION ?? '0.0.0', arch: c.arch ?? process.arch, ...(c.appImageSource ?? {}) }, dir);
      await installAppImageFile(d.file, l.target);
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
    return await unpack(c, l, io);
  } catch (e) {
    for (const x of downloadFailureLines(e)) io.print(x);
    return false;
  }
}

async function isUp(c: CliEnv, sock: string): Promise<PairTarget | null> {
  const t = (c.target ?? socketTarget)(sock);
  try { await t.status(); return t; } catch { return null; /* benign: nothing is listening, which is the answer */ }
}

/** What the start-at-login unit runs, and what setup runs for itself: the same program, launcher and settings. */
const superHostCommand = (layout: AppImageLayout, userData: string): StartCommand => ({ exec: layout.exec, args: [layout.launcher, 'start'], env: { ELECTRON_RUN_AS_NODE: '1', APPIMAGE: layout.target, YOUCODED_SUPERHOST_UPDATES: '1', YOUCODED_USER_DATA: userData } });

const unitInput = (c: CliEnv, l: AppImageLayout, userData: string): Parameters<typeof installUnit>[1] => ({ nodePath: c.nodePath, launcherPath: c.launcherPath, userDataDir: userData, appImage: { file: l.target, exec: l.exec, launcher: l.launcher, preStart: l.preStart, appDir: l.appDir } });

/** Is it set up on this computer (the unit file is there), whether or not it is running? */
const isSetUp = (configDir: string): Promise<boolean> => fs.promises.access(path.join(configDir, 'systemd', 'user', UNIT_NAME)).then(() => true, () => false /* benign: no unit file means it was never set up */);
/** systemd's word for the unit: active, activating, inactive, failed... */
const unitState = async (c: CliEnv): Promise<string> => (await c.run!('systemctl', ['--user', 'is-active', UNIT_NAME])).out.trim();

/** `stop`: off until someone turns it back on (owner, 2026-12-21). WHY disable and not only stop: a stopped unit that stays enabled comes back at the next
 *  restart or login. Nothing else turns it on again: the nightly update and the rollback run inside the super-host. Linger is left alone (other things may use it). */
async function stopSuperHost(c: CliEnv, io: PairIo): Promise<number> {
  const p = superHostPaths(c);
  const [state, setUp] = [await unitState(c), await isSetUp(p.configDir)];
  const running = state === 'active' || state === 'activating' || (await isUp(c, p.socket)) !== null;
  // asked even when it is already off: one stopped by hand would otherwise still start at the next boot
  const off = setUp || running ? await c.run!('systemctl', ['--user', 'disable', '--now', UNIT_NAME], STOP_MS) : { code: 0 };
  const t = await isUp(c, p.socket); // one started by hand, outside systemd
  if (t) await t.quit().catch(() => ({ ok: false }));
  if (setUp && off.code !== 0) { io.print('Could not turn the super-host off.'); io.print(`To do it yourself, run: systemctl --user disable --now ${UNIT_NAME}`); return 1; }
  if (!running) { io.print(setUp ? 'The super-host is already stopped.' : 'The super-host is not running.'); return 0; }
  io.print(setUp ? `Stopped. It stays off, also after a restart, until you run: ${await commandName(c)} setup` : 'Stopped.');
  return 0;
}

const keptPresent = (l: AppImageLayout): Promise<boolean> => fs.promises.access(l.target).then(() => true, () => false /* benign: no copy yet */);

/** The version of the unpacked kept copy (its own package.json, inside app.asar); '' when it cannot be read. */
const unpackedVersion = (l: AppImageLayout): Promise<string> => fs.promises.readFile(path.join(l.appDir, 'resources', 'app.asar', 'package.json'), 'utf8')
  .then((t) => String((JSON.parse(t) as { version?: unknown }).version ?? '')).catch(() => '' /* benign: unknown, so the file the person ran is used */);

/** Is the other AppImage that runs `setup` OLDER than the kept copy (review F3)? Unpacks the kept one to ask it. Null when not, or when that cannot be told. */
async function olderThanKept(c: CliEnv, l: AppImageLayout): Promise<{ kept: string; mine: string } | null> {
  const mine = c.appVersion ?? '';
  if (!c.env.APPIMAGE || c.env.APPIMAGE === l.target || !mine || !(await keptPresent(l))) return null;
  await writePreStart(l.preStart);
  if ((await c.run!('/bin/sh', [l.preStart, l.target, l.appDir], UNPACK_MS)).code !== 0) return null; // a kept copy that does not unpack is worth replacing
  const kept = await unpackedVersion(l);
  return kept && compareVersions(kept, mine) > 0 ? { kept, mine } : null;
}

/** Can `setup` simply switch it back on? Set up before, its own copy still there, and not run from a different AppImage (that one is meant to be put in place first). */
async function canTurnBackOn(c: CliEnv, layout: AppImageLayout): Promise<boolean> {
  if (c.env.APPIMAGE && c.env.APPIMAGE !== layout.target) return false;
  return (await isSetUp(superHostPaths(c).configDir)) && keptPresent(layout);
}

async function setup(c: CliEnv, io: PairIo): Promise<number> {
  const p = superHostPaths(c); const run = c.run!; const platform = c.platform ?? process.platform;
  if (platform !== 'linux') { io.print('Setup only works on Linux for now.'); return 1; }
  // WHY refused up front: there is no ARM AppImage yet (the Raspberry Pi build comes later), and the Intel one would download and then not run
  if ((c.arch ?? process.arch) !== 'x64') { for (const l of downloadFailureLines(new AppImageDownloadError('unsupported-arch'))) io.print(l); return 1; }
  const layout = appImageLayout(c.env.HOME || c.home, p.userData);
  const startCmd = superHostCommand(layout, p.userData);
  // Everything this run has changed, so that a setup that does not finish (failed, cancelled, Ctrl+C, a dropped connection) can put it back. A super-host that
  // was already running is not ours and is left exactly as it was.
  const ours: { proc: Started | null; started: boolean; enabled: boolean; replaced: boolean } = { proc: null, started: false, enabled: false, replaced: false };
  const before = `${layout.target}.before-setup`;
  const abandon = async (t: PairTarget | null): Promise<void> => {
    if (ours.enabled) { ours.enabled = false; await run('systemctl', ['--user', 'disable', '--now', UNIT_NAME], STOP_MS); }
    if (ours.started) {
      ours.started = false;
      if (t) { await t.quit().catch(() => ({ ok: false })); for (let i = 0; i < 40 && (await isUp(c, p.socket)); i++) await io.sleep(250); }
      ours.proc?.kill();
    }
    // the kept copy goes back only after the copy started from the new one has been asked to end
    if (ours.replaced) { ours.replaced = false; await fs.promises.rename(before, layout.target); await fs.promises.rm(before, { force: true }); }
  };
  let target = await isUp(c, p.socket);
  const stopListening = c.onInterrupt!(() => abandon(target));
  try {
    let turningBackOn = false;
    const wasSetUp = await isSetUp(p.configDir);
    if (!target) {
      // WHY only when nothing is running: a super-host that is already up has its own copy and updates it itself; running setup again must not download or unpack anything
      const older = await olderThanKept(c, layout);
      if (older) io.print(`The super-host already has a newer YouCoded (${older.kept}), so this older one (${older.mine}) was not put in its place.`);
      if (older || (await canTurnBackOn(c, layout))) {
        // WHY this short way: after `stop`, nothing needs fetching or pairing again (the package route would otherwise download the whole app once more)
        turningBackOn = wasSetUp;
        if (turningBackOn) io.print('Turning the super-host back on...');
        if (!(await unpack(c, layout, io))) return 1;
      } else {
        // WHY a second name for the kept copy first (review F3): a setup that fails later must not have replaced it
        if (await keptPresent(layout)) { await fs.promises.rm(before, { force: true }); await fs.promises.link(layout.target, before); ours.replaced = true; }
        if (!(await (c.prepareAppImage ?? prepareAppImage)(c, layout, io))) { await abandon(null); return 1; }
      }
      if (!turningBackOn) io.print('Starting the super-host on this computer...');
      await switchMeshOnHere(p.userData);
      // WHY our own copy and not the service (review F4): nothing is enabled until everything else has worked, so any way out leaves it off
      try { ours.proc = (await c.startBackend!(p.log, startCmd)) || null; } catch { io.print(`Could not start it. Look at ${p.log}.`); await abandon(null); return 1; }
      ours.started = true;
      for (let i = 0; i < MAX_START_WAIT && !target; i++) { await io.sleep(500); target = await isUp(c, p.socket); }
      if (!target) { io.print(`It did not start. Look at ${p.log}.`); await abandon(null); return 1; }
    }
    const t = target;
    let st = await t.status();
    if (!st.inSet || st.alone) {
      if ((await pairWithoutScreen(t, io)) !== 'paired') { await abandon(t); return 1; }
      st = await t.status();
    }
    // WHY (review F5): a box that was off has old news. Before saying who the super-host is, wait to hear from the other devices.
    if (wasSetUp) st = await caughtUp(t, io);
    const offline = wasSetUp && st.online === false;
    let holds = st.keeper;
    if (offline) io.print("Can't reach your other devices, so the super-host role was left as it was.");
    else if (!holds) {
      if (wasSetUp && st.holder && !(await askToMove(io, st.holder))) {
        const running = !ours.started;
        await abandon(t);
        io.print(running ? 'Nothing was changed.' : 'Nothing was changed. The super-host stays off.');
        return 1;
      }
      const r = await t.makeSuperHost();
      if (!r.ok) { io.print(`Could not make this computer the super-host. ${REASONS[r.reason ?? ''] ?? 'Try again.'}`); await abandon(t); return 1; }
      holds = true;
    }
    // asked while something is still running to answer; a failed look says nothing rather than guessing
    const claudeRefusal = (await t.claude().catch(() => ({ refusal: null }))).refusal;
    const code = await startAtLogin(c, io, t, ours, holds);
    if (ours.replaced && code === 0) { ours.replaced = false; await fs.promises.rm(before, { force: true }); }
    ours.started = false; ours.enabled = false; // from here the unit owns the process
    if (code === 0 && claudeRefusal === 'signed-out') io.print("Claude chats can't run here until Claude Code is installed and signed in on this computer.");
    return code;
  } catch (e) {
    await abandon(target);
    throw e;
  } finally { stopListening(); }
}

/** Waits (briefly) until this box is connected to the others and has had a moment to hear what changed while it was off. */
async function caughtUp(t: PairTarget, io: PairIo): Promise<Awaited<ReturnType<PairTarget['status']>>> {
  for (let i = 0; i < 40 && (await t.status()).online === false; i++) await io.sleep(500);
  if ((await t.status()).online !== false) await io.sleep(5_000);
  return t.status();
}

/** The same words the app uses when the role is moved. No is what Enter, a closed connection and anything but y means. */
async function askToMove(io: PairIo, holder: string): Promise<boolean> {
  io.print(`${holder} is the super-host now. This moves the role here. ${holder} stays paired and keeps its copy.`);
  return /^y(es)?$/i.test(((await io.readLine('Move it here? (y/N): ')) ?? '').trim());
}

/** The second half of setup: the unit, start at login, staying on with nobody logged in. */
async function startAtLogin(c: CliEnv, io: PairIo, t: PairTarget, ours: { started: boolean; enabled: boolean }, holds: boolean): Promise<number> {
  const weStarted = ours.started;
  const p = superHostPaths(c); const run = c.run!;
  const layout = appImageLayout(c.env.HOME || c.home, p.userData);
  const startCmd = superHostCommand(layout, p.userData);
  // start at login: the unit owns the process from here on, so a copy we started ourselves steps aside first (two copies on one folder would clash)
  const unit = await installUnit(p.configDir, unitInput(c, layout, p.userData));
  if (weStarted) {
    await t.quit().catch(() => ({ ok: false }));
    for (let i = 0; i < 40 && (await isUp(c, p.socket)); i++) await io.sleep(250);
  }
  const reload = await run('systemctl', ['--user', 'daemon-reload']);
  // WHY noted BEFORE enabling: an interrupt from here on switches it back off if it was off (review F4)
  ours.enabled = (await run('systemctl', ['--user', 'is-enabled', UNIT_NAME])).code !== 0;
  const enable = reload.code === 0 ? await run('systemctl', ['--user', 'enable', '--now', UNIT_NAME]) : reload;
  if (enable.code !== 0) {
    if (weStarted) await c.startBackend!(p.log, startCmd).catch(() => undefined /* benign: the message below already tells the person it is not set up */);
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
  io.print(holds ? 'Done. This computer is now your super-host.' : 'Done. The super-host is on.');
  return 0;
}

/** Runs setup / status / stop / install-unit / uninstall-unit / pair. Returns the process exit code (0 fine, 1 failed, 2 not understood). */
export async function runCli(argv: string[], c: CliEnv, io: PairIo): Promise<number> {
  const real = realCliEnv(c.launcherPath);
  const full: CliEnv = { ...c, run: c.run ?? real.run, startBackend: c.startBackend ?? real.startBackend, onInterrupt: c.onInterrupt ?? real.onInterrupt };
  const [cmd] = argv;
  // WHY refused (review F7): as root or with sudo this would set up root's own separate copy, and give Claude root's reach over the whole computer
  if (['setup', 'status', 'stop', 'pair'].includes(cmd) && full.uid === 0) {
    io.print((await full.normalUsers?.())?.length ? 'Run this as your own user, without sudo.' : 'Do not run this as root. Make a normal user first (adduser youcoded), log in as it, and run setup there.');
    return 1;
  }
  const p = superHostPaths(full);
  const dryRun = argv.includes('--dry-run');
  const configDir = flag(argv, '--config-dir') ?? p.configDir;
  if (cmd === 'setup') return setup(full, io);
  if (cmd === 'status') {
    const t = await isUp(full, p.socket);
    if (!t) {
      const name = await commandName(full);
      if (!(await isSetUp(p.configDir))) { io.print(`The super-host is not running. To set it up, run: ${name} setup`); return 1; }
      if ((await unitState(full)) === 'activating') { io.print('The super-host is starting. Try again in a minute.'); return 1; }
      io.print('The super-host is stopped.');
      io.print(`To turn it back on, run: ${name} setup`);
      return 1;
    }
    const s = await t.status();
    io.print('The super-host is running.');
    io.print(s.inSet && !s.alone ? (s.keeper ? 'This computer is your super-host.' : 'This computer is in your set, but is not the super-host.') : `This computer is not in a set yet. Run: ${await commandName(full)} setup`);
    const en = await full.run!('systemctl', ['--user', 'is-enabled', UNIT_NAME]);
    io.print(en.code === 0 ? 'It starts at login.' : 'It does not start at login.');
    for (const l of await selfUpdateLines(full)) io.print(l);
    return 0;
  }
  if (cmd === 'stop') return stopSuperHost(full, io);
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
    catch { io.print(`The super-host is not running. To set it up, run: ${await commandName(full)} setup`); return 1; }
  }
  io.print(`Usage: ${await commandName(full)} setup | status | stop | start | pair | install-unit [--dry-run] [--config-dir DIR] | uninstall-unit [--dry-run] [--config-dir DIR]`);
  return 2;
}
