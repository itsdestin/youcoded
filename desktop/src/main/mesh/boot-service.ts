// Linux: a super-host turned on in the app also comes back after a restart with nobody signed in (owner: the app does what the
// typed setup does). A systemd user unit runs the windowless super-host ON THE APP'S OWN DATA until somebody opens the app.
//
// NEVER TWO AT ONCE, because both would write the same Mesh data as the same device: the app stops the unit and takes the data
// folder's lock before its Mesh starts, and holds it until it exits; a unit started meanwhile finds the lock and tries later.
// The unit is only ENABLED, never started from here: it first runs at the next restart, so quitting the app still quits.
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { installUnit, UNIT_NAME, uninstallUnit } from '../headless/superhost-unit';
import { holdDataFolder } from '../headless/superhost-lock';
import { writePreStart } from '../headless/superhost-appimage';
import { holdLinger, releaseLinger } from '../headless/superhost-linger';
import { reportFailure } from '../report-failure';

/** WHY its own name: the typed `--super-host setup` has its own unit and its own data folder; neither may replace the other. */
export const APP_UNIT = 'youcoded-superhost-app.service';
export type Run = (cmd: string, args: string[]) => Promise<{ code: number; out?: string }>;
export interface BootServiceInput { userData: string; configDir: string; execPath: string; launcherPath: string; appImage?: string; user: string; run: Run }

const realRun: Run = (cmd, args) => new Promise((res) => execFile(cmd, args, { timeout: 100_000 }, (err, out) => res({ code: err ? 1 : 0, out: String(out) })));
export const bootServiceInput = (userData: string): BootServiceInput => ({
  userData, configDir: process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), execPath: process.execPath,
  launcherPath: path.join(__dirname, '../headless/superhost-main.js'), appImage: process.env.APPIMAGE, user: os.userInfo().username, run: realRun,
});
const userUnits = (i: BootServiceInput): string => path.join(i.configDir, 'systemd', 'user');
const exists = (p: string): Promise<boolean> => fs.promises.lstat(p).then(() => true, () => false /* benign: not there */);

/** Is the typed command's super-host (its own data, the same chats) set to start on this account? The app then leaves its own Mesh off. */
export const typedSuperHostIsOn = (i: BootServiceInput): Promise<boolean> => exists(path.join(userUnits(i), 'default.target.wants', UNIT_NAME));

/** Before the app's Mesh starts. False: the windowless copy could not be stopped, so the app's Mesh must not start. */
export async function takeOverFromBootService(i: BootServiceInput): Promise<boolean> {
  if (!(await exists(path.join(userUnits(i), APP_UNIT)))) return true;
  await i.run('systemctl', ['--user', 'stop', APP_UNIT]);
  return (await holdDataFolder(i.userData)) !== null;
}

let refused = false;
/** The role is on here and the computer would not set it to start after a restart (the Devices screen says so). */
export const restartSettingRefused = (): boolean => refused;

/** Turn starting after a restart on or off. Returns false when the computer would not do it (the role itself is unaffected). */
export async function setBootService(i: BootServiceInput, on: boolean): Promise<boolean> {
  const ok = await applyBootService(i, on).catch((cause: unknown) => { reportFailure({ what: 'set the super-host to start after a restart', cause, where: 'mesh.boot-service' }); return false; });
  refused = on && !ok;
  return ok;
}

async function applyBootService(i: BootServiceInput, on: boolean): Promise<boolean> {
  if (!on) {
    if (!(await exists(path.join(userUnits(i), APP_UNIT)))) { await releaseLinger(i); return true; }
    await i.run('systemctl', ['--user', 'disable', '--now', APP_UNIT]);
    await uninstallUnit(i.configDir, { name: APP_UNIT });
    // the unpacked copy this made (hundreds of MB); nothing else uses it
    for (const p of [path.join(i.userData, 'app'), path.join(i.userData, 'pre-start.sh')]) await fs.promises.rm(p, { recursive: true, force: true });
    await i.run('systemctl', ['--user', 'daemon-reload']);
    await releaseLinger(i);
    return true;
  }
  const appDir = path.join(i.userData, 'app');
  // WHY an unpacked copy for an AppImage: its mounted files are gone once the app exits. The script only unpacks here (nothing counts failures, so it never puts an older file back).
  const appImage = i.appImage
    ? { file: i.appImage, appDir, exec: path.join(appDir, 'youcoded'), launcher: path.join(appDir, 'resources', 'app.asar', 'dist', 'main', 'headless', 'superhost-main.js'), preStart: path.join(i.userData, 'pre-start.sh'), appOwned: true }
    : undefined;
  if (appImage) await writePreStart(appImage.preStart);
  await installUnit(i.configDir, { nodePath: i.execPath, launcherPath: i.launcherPath, userDataDir: i.userData, appImage, forApp: true }, { name: APP_UNIT });
  await i.run('systemctl', ['--user', 'daemon-reload']);
  const enabled = (await i.run('systemctl', ['--user', 'enable', APP_UNIT])).code === 0;
  const lingers = await holdLinger(i);
  return enabled && lingers;
}
