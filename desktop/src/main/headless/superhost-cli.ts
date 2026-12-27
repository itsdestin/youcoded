// The super-host's command line (everything EXCEPT `start`, which boots the whole backend and lives in superhost-main.ts):
//   setup                                         the one command: start, pair, turn super-host on, start at login (talks to the running backend over its local socket)
//   status | stop                                 is it running / stop the running one
//   pair                                          type the code a screen device shows
// WHY a separate, plain module: none of this needs Electron, the app's data or the network, so it loads and tests without booting anything.
// Everything that touches the machine (starting the backend, systemctl, loginctl) comes in through CliEnv, so tests run with fakes and never touch a real one.
import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { installUnit, uninstallUnit, UNIT_NAME } from './superhost-unit';
import { pairWithoutScreen, type PairIo } from './superhost-pair';
import { dataFolderInUse } from './superhost-lock';
import { START_LIMIT_MS } from './superhost-health';
import { compareVersions } from '../update-manifest-verify';
import { socketTarget, type PairTarget } from './superhost-control';
import { holdLinger, releaseLinger } from './superhost-linger';
import { AppImageDownloadError, appImageLayout, defaultDownloadDir, downloadOfficialAppImage, installAppImageFile, keptIsProven, readSkippedVersion, realSourceDeps, writePreStart, type AppImageLayout } from './superhost-appimage';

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
export interface Started { kill(force?: boolean): void; /** Has that process ended? */ done?(): boolean }
export interface StartCommand { exec: string; args: string[]; env: Record<string, string> }
/** This program's own version (the app's package.json beside dist/), or '0.0.0' when it cannot be read. */
function ownVersion(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- one startup read of a JSON file, as electron-headless.ts does
  try { return (require(path.resolve(__dirname, '..', '..', '..', 'package.json')) as { version: string }).version; } catch { return '0.0.0'; } // benign: an unreadable version means no floor, never a refused setup
}
/** Is there a terminal this process belongs to? */
const hasTerminal = (): Promise<boolean> => fs.promises.open('/dev/tty', 'r').then((f) => f.close().then(() => true), () => false /* benign: none, or it was hung up, which is the answer */);

/** WHY a look and not a signal (VM test): a dropped connection signals only the terminal's first process, which for `ssh -t box '... setup'` is the waiting parent
 *  (superhost-entry.ts) that stays alive on purpose. Nothing tells us, so we look. Returns the way to stop looking. */
export function onTerminalGone(fn: () => void, there: () => Promise<boolean> = hasTerminal, everyMs = 500): () => void {
  let t: ReturnType<typeof setInterval> | null = null; let stopped = false;
  void there().then((had) => {
    if (!had || stopped) return;
    t = setInterval(() => { void there().then((still) => { if (still || stopped) return; stopped = true; clearInterval(t!); fn(); }); }, everyMs);
    t.unref?.();
  });
  return () => { stopped = true; if (t) clearInterval(t); };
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
    let ended = false; child.once('exit', () => { ended = true; }); child.once('error', () => { ended = true; });
    child.unref();
    await fd.close();
    return { kill: (force) => { child.kill(force ? 'SIGKILL' : 'SIGTERM'); }, done: () => ended };
  },
  onInterrupt: (fn) => {
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    // WHY waited for (review F4): tidying up runs commands (switching it back off), which must finish before this process goes
    const on = (): void => { void Promise.resolve(fn()).finally(() => process.exit(130)); };
    for (const s of signals) process.on(s, on);
    const stopLooking = onTerminalGone(on);
    return () => { stopLooking(); for (const s of signals) process.off(s, on); };
  },
});

/** The folders a super-host uses: its own data (never the desktop app's), the control socket inside it, and the owner's user-unit config folder. Pure: creates nothing. */
export function superHostPaths(c: CliEnv): { userData: string; socket: string; configDir: string; log: string } {
  const userData = c.env.YOUCODED_USER_DATA || path.join(c.env.XDG_DATA_HOME || path.join(c.home, '.local', 'share'), 'youcoded-superhost');
  return { userData, socket: path.join(userData, 'superhost', 'control.sock'), configDir: c.env.XDG_CONFIG_HOME || path.join(c.home, '.config'), log: path.join(userData, 'superhost', 'superhost.log') };
}


/** Why a project is not on this super-host: the sentences the app's own "copy this project" uses (mesh-words.ts). */
const WAITING: Record<string, string> = {
  'destination-exists': 'A project with this name is already on this device. Nothing was copied and nothing was changed.',
  'not-enough-space': 'There is not enough space on this device for the project. Nothing was copied.',
};

const REASONS: Record<string, string> = {
  'no-chat-store': 'The chat store is not on.',
  'not-in-set': 'This computer is not in your set yet.',
  phone: 'A phone cannot be the super-host.',
  'no-secret-store': 'The key store is not ready.',
};
// x 500 ms: as long as a starting copy gives itself, and a little more
const MAX_START_WAIT = START_LIMIT_MS / 500 + 120;
const SLOW_AFTER = 120;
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

const ROLE_SEND_MS = 3_000;

/** `stop`: off until someone turns it back on (owner, 2026-12-21). WHY disable and not only stop: a stopped unit that stays enabled comes back at the next
 *  restart or login. Nothing else turns it on again: the nightly update and the rollback run inside the super-host. Running while signed out is turned off only if a super-host turned it on. */
async function stopSuperHost(c: CliEnv, io: PairIo): Promise<number> {
  const p = superHostPaths(c);
  const [state, setUp] = [await unitState(c), await isSetUp(p.configDir)];
  const before = await isUp(c, p.socket);
  const running = state === 'active' || state === 'activating' || before !== null;
  // WHY the role is given up first: a stopped box that stays named is still shown as the super-host, and the others warn about it an hour later. The wait lets the word leave before the process ends.
  if (before && (await before.stopSuperHost().catch(() => ({ ok: false /* benign: it is still turned off below */ }))).ok) await io.sleep(ROLE_SEND_MS);
  // asked even when it is already off: one stopped by hand would otherwise still start at the next boot
  const off = setUp || running ? await c.run!('systemctl', ['--user', 'disable', '--now', UNIT_NAME], STOP_MS) : { code: 0 };
  const t = await isUp(c, p.socket); // one started by hand, outside systemd
  if (t) await t.quit().catch(() => ({ ok: false }));
  if (setUp && off.code !== 0) { io.print('Could not turn the super-host off.'); io.print(`To do it yourself, run: systemctl --user disable --now ${UNIT_NAME}`); return 1; }
  await releaseLinger({ configDir: p.configDir, user: c.env.USER ?? os.userInfo().username, run: c.run! });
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
  // WHY only a proven one is defended (review): a newer copy that never ran well, with nothing to replace it, would leave the computer with nothing that works
  if (!c.env.APPIMAGE || c.env.APPIMAGE === l.target || !mine || !(await keptIsProven(l.target))) return null;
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

/** Setup is no longer wanted (Ctrl+C, a dropped connection): no further change is made. */
class Unwanted extends Error {}

/** The ONE owner of what a setup run has changed. WHY (review F4): an interrupt and the flow itself each tidied up their own way, while the other carried on and
 *  started or enabled things afterwards. Every change is made through `make`, which notes how to undo it BEFORE making it, and both paths await the same `undo`. */
function setupChanges() {
  const undos: Array<() => Promise<unknown>> = [];
  let busy: Promise<unknown> = Promise.resolve();
  let undoing: Promise<void> | null = null;
  return {
    /** `finishFirst`: an undo must wait for this change to end (a systemctl command), or it could land after the undo. */
    async make<T>(undo: (() => Promise<unknown>) | null, change: () => Promise<T>, finishFirst = true): Promise<T> {
      if (undoing) throw new Unwanted();
      if (undo) undos.push(undo);
      const p = change();
      if (finishFirst) busy = p.catch(() => undefined /* benign: the caller gets the failure from `p` itself */);
      const r = await p;
      if (undoing) throw new Unwanted();
      return r;
    },
    undo(): Promise<void> {
      return (undoing ??= (async () => {
        await busy;
        for (const u of undos.splice(0).reverse()) await u().catch(() => undefined /* benign: the rest must still be undone */);
      })());
    },
    /** Leave at once when setup is no longer wanted, so a failure the cancelling itself caused is not reported as one. */
    check(): void { if (undoing) throw new Unwanted(); },
    /** Setup finished: what it changed is what the person asked for. */
    keep: (): void => { undos.length = 0; },
  };
}
type Changes = ReturnType<typeof setupChanges>;

/** Waits for a copy to answer; gives up early when the copy we started has ended. */
async function waitForUp(c: CliEnv, io: PairIo, sock: string, ended: () => boolean): Promise<PairTarget | null> {
  for (let i = 0; i < MAX_START_WAIT; i++) {
    await io.sleep(500);
    const t = await isUp(c, sock);
    if (t || ended()) return t;
    if (i === SLOW_AFTER) io.print('Still starting. On a slow computer this can take several minutes.');
  }
  return null;
}

/** Ask a copy we started to end, and wait until its process has. */
async function endOurs(c: CliEnv, io: PairIo, sock: string, ours: Started | null): Promise<void> {
  const t = await isUp(c, sock);
  if (t) await t.quit().catch(() => ({ ok: false }));
  ours?.kill();
  for (let i = 0; i < 120 && ours?.done && !ours.done(); i++) await io.sleep(250);
  if (ours?.done && !ours.done()) ours.kill(true);
  for (let i = 0; i < 40 && (await isUp(c, sock)); i++) await io.sleep(250);
}

async function setup(c: CliEnv, io: PairIo): Promise<number> {
  const platform = c.platform ?? process.platform;
  if (platform !== 'linux') { io.print('Setup only works on Linux for now.'); return 1; }
  // WHY refused up front: there is no ARM AppImage yet (the Raspberry Pi build comes later), and the Intel one would download and then not run
  if ((c.arch ?? process.arch) !== 'x64') { for (const l of downloadFailureLines(new AppImageDownloadError('unsupported-arch'))) io.print(l); return 1; }
  const tx = setupChanges();
  const stopListening = c.onInterrupt!(() => tx.undo());
  try { return await setupSteps(c, io, tx); }
  catch (e) { if (e instanceof Unwanted) return 130; throw e; }
  // every way out that did not reach `keep` puts things back; after `keep` there is nothing left to undo
  finally { await tx.undo(); stopListening(); }
}

async function setupSteps(c: CliEnv, io: PairIo, tx: Changes): Promise<number> {
  const p = superHostPaths(c); const run = c.run!;
  const layout = appImageLayout(c.env.HOME || c.home, p.userData);
  const before = `${layout.target}.before-setup`;
  const state = await unitState(c);
  const wasRunning = state === 'active' || state === 'activating';
  const wasSetUp = await isSetUp(p.configDir);
  let target = await isUp(c, p.socket);
  let ours: Started | null = null; let started = false; let turningBackOn = false;
  if (!target && wasRunning) {
    // WHY stopped and not joined (review): a service that does not answer yet may still be starting; a second copy on the same data must never start beside it
    io.print('The super-host is not answering yet. Stopping it to set it up...');
    await tx.make(() => run('systemctl', ['--user', 'start', '--no-block', UNIT_NAME]), () => run('systemctl', ['--user', 'stop', UNIT_NAME], STOP_MS));
  }
  if (!target && (await dataFolderInUse(p.userData))) {
    io.print('The super-host is still starting. Waiting for it...');
    target = await waitForUp(c, io, p.socket, () => false);
    tx.check();
    if (!target) { io.print(`It did not start. Look at ${p.log}.`); return 1; }
  }
  if (!target) {
    // WHY only when nothing is running: a super-host that is already up has its own copy and updates it itself; running setup again must not download or unpack anything
    const older = await olderThanKept(c, layout);
    if (older) io.print(`The super-host already has a newer YouCoded (${older.kept}), so this older one (${older.mine}) was not put in its place.`);
    if (older || (await canTurnBackOn(c, layout))) {
      // WHY this short way: after `stop`, nothing needs fetching or pairing again (the package route would otherwise download the whole app once more)
      turningBackOn = wasSetUp;
      if (turningBackOn) io.print('Turning the super-host back on...');
      if (!(await tx.make(null, () => unpack(c, layout, io), false))) return 1;
    } else {
      // WHY a second name for the kept copy first (review F3): a setup that fails later must not have replaced it
      if (await keptPresent(layout)) await tx.make(async () => { await fs.promises.rename(before, layout.target); await fs.promises.rm(before, { force: true }); }, async () => { await fs.promises.rm(before, { force: true }); await fs.promises.link(layout.target, before); });
      if (!(await tx.make(null, () => (c.prepareAppImage ?? prepareAppImage)(c, layout, io), false))) return 1;
    }
    if (!turningBackOn) io.print('Starting the super-host on this computer...');
    await switchMeshOnHere(p.userData);
    // WHY our own copy and not the service (review F4): nothing is enabled until everything else has worked, so any way out leaves it off
    const cmd = superHostCommand(layout, p.userData);
    try {
      ours = (await tx.make(() => endOurs(c, io, p.socket, ours), async () => (ours = (await c.startBackend!(p.log, { ...cmd, env: { ...cmd.env, YOUCODED_SUPERHOST_SETUP: '1' } })) || null))) ?? null;
    } catch (e) { if (e instanceof Unwanted) throw e; io.print(`Could not start it. Look at ${p.log}.`); return 1; }
    started = true;
    target = await waitForUp(c, io, p.socket, () => ours?.done?.() ?? false);
    tx.check();
    if (!target) { io.print(`It did not start. Look at ${p.log}.`); return 1; }
  }
  const t = target;
  let st = await t.status();
  if (!st.inSet || st.alone) {
    if ((await pairWithoutScreen(t, io)) !== 'paired') return 1;
    st = await t.status();
  }
  // WHY (review F5): a box that was off has old news. Before saying who the super-host is, wait to hear from the other devices.
  if (wasSetUp) st = await caughtUp(t, io);
  const offline = wasSetUp && st.online === false;
  let holds = st.holds ?? st.keeper;
  if (offline) io.print("Can't reach your other devices, so the super-host role was left as it was.");
  else if (!holds) {
    if (wasSetUp && st.holder && !(await askToMove(io, st.holder))) {
      await tx.undo();
      await sayHowItEnded(c, io, { keeps: st.holder });
      return 1;
    }
    const r = await t.makeSuperHost();
    if (!r.ok) { io.print(`Could not make this computer the super-host. ${REASONS[r.reason ?? ''] ?? 'Try again.'}`); return 1; }
    holds = true;
  }
  // asked while something is still running to answer; a failed look says nothing rather than guessing
  const claudeRefusal = (await t.claude().catch(() => ({ refusal: null }))).refusal;
  // the unit owns the process from here on, so a copy we started steps aside first (two copies on one folder would clash)
  if (started) await endOurs(c, io, p.socket, ours);
  if (!(await startAtLogin(c, io, tx, { layout, wasRunning: wasRunning || (!started && !!target) }))) {
    await tx.undo();
    await sayHowItEnded(c, io, 'not-at-login');
    return 1;
  }
  // WHY a moment first: a Ctrl+C or a lost terminal that arrived during the last step must still count, and it is only heard on a later turn
  await new Promise((r) => setTimeout(r, 700));
  tx.check();
  tx.keep();
  await fs.promises.rm(before, { force: true });
  // WHY a tip here: the box can run commands for Claude, so what it holds matters (wording to be edited by the owner)
  io.print('Tip: Claude can run commands on this computer. Use a computer or account that holds nothing sensitive.');
  io.print(holds ? 'Done. This computer is now your super-host.' : 'Done. The super-host is on.');
  if (claudeRefusal) io.print("Claude chats can't run here until Claude Code is installed and signed in on this computer.");
  return 0;
}

/** What to say when setup gives up, after everything has been put back. WHY one place that looks (review): a running service that setup had stopped is started
 *  again, so what setup itself started says nothing about whether it is on now. */
async function sayHowItEnded(c: CliEnv, io: PairIo, why: { keeps: string } | 'not-at-login'): Promise<void> {
  // WHY no look at the service: the move is only asked when another device holds the role, so this one does not, whether or not anything runs here
  if (why !== 'not-at-login') { io.print(`Nothing was changed. ${why.keeps} is still your super-host.`); return; }
  const state = await unitState(c);
  const on = state === 'active' || state === 'activating' || (await isUp(c, superHostPaths(c).socket)) !== null;
  if (on) { io.print('It could not be set to start at login. It is still running now, but will not come back after a restart.'); io.print(`To do it yourself, run: systemctl --user enable --now ${UNIT_NAME}`); return; }
  io.print('It could not be set to start at login, so the super-host is off.'); io.print(`To try again, run: ${await commandName(c)} setup`);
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

/** The second half of setup: the unit, start at login, staying on with nobody logged in. False when it could not be set to start. */
async function startAtLogin(c: CliEnv, io: PairIo, tx: Changes, o: { layout: AppImageLayout; wasRunning: boolean }): Promise<boolean> {
  const p = superHostPaths(c); const run = c.run!;
  const had = await isSetUp(p.configDir);
  const unit = await tx.make(had ? null : () => uninstallUnit(p.configDir), () => installUnit(p.configDir, unitInput(c, o.layout, p.userData)));
  const reload = await tx.make(null, () => run('systemctl', ['--user', 'daemon-reload']));
  if (reload.code !== 0) return false;
  const wasEnabled = (await run('systemctl', ['--user', 'is-enabled', UNIT_NAME])).code === 0;
  // how things were: off stays off, and something that was already running is not stopped
  const back = !wasEnabled ? ['disable', ...(o.wasRunning ? [] : ['--now'])] : o.wasRunning ? null : ['stop'];
  const enable = await tx.make(back ? () => run('systemctl', ['--user', ...back, UNIT_NAME], STOP_MS) : null, () => run('systemctl', ['--user', 'enable', '--now', UNIT_NAME]));
  if (enable.code !== 0) return false;
  io.print(`Start at login is on (${unit.file}).`);
  const who = c.env.USER ?? os.userInfo().username;
  const account = { configDir: p.configDir, user: who, run };
  const linger = await run('loginctl', ['show-user', who, '--property=Linger', '--value']);
  if (linger.code === 0 && linger.out.trim() !== 'yes') {
    // WHY no question (owner, 2026-12-19): a super-host that stops when nobody is logged in is not a super-host. A refusal (permission) is told plainly and setup carries on.
    const r = await tx.make(null, () => holdLinger({ ...account, known: linger.out }));
    io.print(r ? 'Turned on running with nobody logged in.' : `To do it later, run: loginctl enable-linger ${who}`);
  } else await tx.make(null, async () => undefined); // still wanted?
  return true;
}

/** Runs setup / status / stop / pair. Returns the process exit code (0 fine, 1 failed, 2 not understood). */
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
  if (cmd === 'setup') return setup(full, io);
  if (cmd === 'status') {
    const t = await isUp(full, p.socket);
    if (!t) {
      const name = await commandName(full);
      if (!(await isSetUp(p.configDir))) { io.print(`The super-host is not running. To set it up, run: ${name} setup`); return 1; }
      const state = await unitState(full);
      if (state === 'activating') { io.print('The super-host is starting. Try again in a minute.'); return 1; }
      // running but silent: a slow start, or a version staying up to fetch a fix
      if (state === 'active') { io.print('The super-host is not responding yet. It may still be starting.'); io.print(`If this lasts, look at ${p.log}.`); return 1; }
      io.print('The super-host is stopped.');
      io.print(`To turn it back on, run: ${name} setup`);
      return 1;
    }
    const s = await t.status();
    io.print('The super-host is running.');
    io.print(s.inSet && !s.alone ? (s.keeper ? 'This computer is your super-host.' : 'This computer is in your set, but is not the super-host.') : `This computer is not in a set yet. Run: ${await commandName(full)} setup`);
    const en = await full.run!('systemctl', ['--user', 'is-enabled', UNIT_NAME]);
    io.print(en.code === 0 ? 'It starts at login.' : 'It does not start at login.');
    for (const w of s.waiting ?? []) if (WAITING[w.reason]) io.print(`${w.name}: ${WAITING[w.reason]}`);
    for (const l of await selfUpdateLines(full)) io.print(l);
    return 0;
  }
  if (cmd === 'stop') return stopSuperHost(full, io);
  if (cmd === 'pair') {
    try { return (await pairWithoutScreen(socketTarget(p.socket), io)) === 'paired' ? 0 : 1; }
    catch { io.print(`The super-host is not running. To set it up, run: ${await commandName(full)} setup`); return 1; }
  }
  io.print(`Usage: ${await commandName(full)} setup | status | stop | start | pair`);
  return 2;
}
