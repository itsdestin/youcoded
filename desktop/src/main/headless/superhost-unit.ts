// Start at login on Linux: a systemd USER unit for the super-host (design 5.10 "start at login").
//
// WHAT THIS FILE NEVER DOES: call systemctl, enable or start anything, or touch the real ~/.config on its own (superhost-cli.ts `setup` is the one place that runs systemctl, because the person asked for setup). installUnit() writes ONE file under the
// configDir the CALLER names (setup passes the owner's XDG config folder; every test passes a temp folder) and
// RETURNS the commands the person would run to turn it on; uninstallUnit() removes only that one file. dryRun writes nothing and returns the same text.
// The unit holds no secret: the secret-store key reaches the process through the provider the owner chooses (superhost-key.ts), never through this file.
import fs from 'fs';
import path from 'path';

export const UNIT_NAME = 'youcoded-superhost.service';

export interface UnitInput {
  /** Absolute path of the program that runs the launcher: process.execPath. In the installed app that is the app's own binary (started as plain Node with ELECTRON_RUN_AS_NODE, below), because the installed app has no `node` of its own. */
  nodePath: string;
  /** Absolute path of the compiled launcher (dist/main/headless/superhost-main.js; inside app.asar when installed). */
  launcherPath: string;
  /** The app's data folder this super-host uses (kept separate from the desktop app's own). */
  userDataDir: string;
  /** The unit runs on the desktop app's own data (mesh/boot-service.ts), not the typed super-host's. */
  forApp?: boolean;
  /** The super-host's own AppImage copy (superhost-appimage.ts). When given, the unit runs the EXTRACTED copy, re-extracts before every start, tells the update code where the
   *  AppImage lives (APPIMAGE) and restarts after ANY exit, because an update replaces the file and then exits so the new one starts. */
  appImage?: { file: string; exec: string; launcher: string; preStart: string; appDir: string; /** the file is the desktop app's own (mesh/boot-service.ts): the app updates it, so this run never updates or rolls it back */ appOwned?: boolean };
}

/** systemd splits ExecStart on spaces and expands % (and $ in ExecStart): quote the word, double the %, escape the quote characters. Control characters and relative paths are refused (a newline could add a line to the file). */
function quote(s: string, dollar: boolean): string {
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new Error('unit-path-not-allowed');
  const q = s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${dollar ? q.replace(/\$/g, '$$$$') : q}"`;
}
function absWord(s: string): string {
  if (!path.isAbsolute(s)) throw new Error('unit-path-not-allowed');
  return quote(s, true);
}

export function unitText(i: UnitInput): string {
  if (!path.isAbsolute(i.userDataDir)) throw new Error('unit-path-not-allowed');
  return [
    '[Unit]',
    'Description=YouCoded super-host (keeps your devices current while they sleep)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    // WHY: unpacking the app before a start can take a few minutes on a small computer; systemd's default would give up after 90 seconds
    'TimeoutStartSec=15min',
    // WHY these three variables: the launcher names this a Linux keeper and gives it its own data folder; none of them is a secret.
    // WHY ELECTRON_RUN_AS_NODE: the installed app is one Electron binary and no `node` exists on the box; this makes the binary run the launcher as a plain program (the app's fuse for it stays on, see electron-builder.yml). Harmless under a real node.
    'Environment=ELECTRON_RUN_AS_NODE=1',
    'Environment=YOUCODED_HEADLESS_PLATFORM=linux',
    `Environment=${quote(`YOUCODED_USER_DATA=${i.userDataDir}`, false)}`,
    ...(i.forApp ? ['Environment=YOUCODED_SUPERHOST_APP=1'] : []),
    ...(i.appImage ? [
      `Environment=${quote(`APPIMAGE=${i.appImage.file}`, false)}`,
      // WHY: switches on the super-host's own update service (update-service.ts updatesPackaged); nothing else reads it
      ...(i.appImage.appOwned ? [] : ['Environment=YOUCODED_SUPERHOST_UPDATES=1']),
      `ExecStartPre=/bin/sh ${absWord(i.appImage.preStart)} ${absWord(i.appImage.file)} ${absWord(i.appImage.appDir)}`,
      `ExecStart=${absWord(i.appImage.exec)} ${absWord(i.appImage.launcher)} start`,
      // WHY: only systemd knows HOW it ended (a crash or a deliberate stop); the start script counts real failures from this. The leading '-' keeps a problem here from marking the unit failed.
      ...(i.appImage.appOwned ? [] : [`ExecStopPost=-/bin/sh ${absWord(i.appImage.preStart)} ${absWord(i.appImage.file)} ${absWord(i.appImage.appDir)} stopped`]),
    ] : [`ExecStart=${absWord(i.nodePath)} ${absWord(i.launcherPath)} start`]),
    // WHY always (with an AppImage) and on-failure otherwise: the night update replaces the AppImage and then exits cleanly so the new version starts; a crash comes back by itself too.
    // A refusal (a lost key, a damaged key file) exits with a named code and is NOT retried in a tight loop (RestartPreventExitStatus), and `systemctl stop` is a stop, not an exit.
    i.appImage && !i.appImage.appOwned ? 'Restart=always' : 'Restart=on-failure',
    'RestartSec=15',
    'RestartPreventExitStatus=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export interface UnitPlan { file: string; text: string; wrote: boolean; /** Commands for the person to run; this code never runs them. */ nextSteps: string[] }

const unitFile = (configDir: string, name = UNIT_NAME): string => path.join(configDir, 'systemd', 'user', name);

export async function installUnit(configDir: string, i: UnitInput, o: { dryRun?: boolean; name?: string } = {}): Promise<UnitPlan> {
  if (!path.isAbsolute(configDir)) throw new Error('unit-config-dir-must-be-absolute');
  const file = unitFile(configDir, o.name); const text = unitText(i);
  const nextSteps = ['systemctl --user daemon-reload', `systemctl --user enable --now ${UNIT_NAME}`, 'loginctl enable-linger "$USER"   # only if it must run while nobody is logged in'];
  if (o.dryRun) return { file, text, wrote: false, nextSteps };
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  // temp file in the same folder then rename: a kill leaves the old unit or the new one, never half of one
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.promises.writeFile(tmp, text, { mode: 0o644 });
  await fs.promises.rename(tmp, file);
  return { file, text, wrote: true, nextSteps };
}

export async function uninstallUnit(configDir: string, o: { dryRun?: boolean; name?: string } = {}): Promise<{ file: string; removed: boolean; nextSteps: string[] }> {
  if (!path.isAbsolute(configDir)) throw new Error('unit-config-dir-must-be-absolute');
  const file = unitFile(configDir, o.name);
  const nextSteps = [`systemctl --user disable --now ${UNIT_NAME}   # run this FIRST`, 'systemctl --user daemon-reload'];
  const exists = await fs.promises.lstat(file).then((s) => s.isFile(), () => false);
  if (o.dryRun || !exists) return { file, removed: false, nextSteps };
  await fs.promises.unlink(file);
  return { file, removed: true, nextSteps };
}
