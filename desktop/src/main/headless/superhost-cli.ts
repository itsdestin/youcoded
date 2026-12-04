// The super-host's command line (everything EXCEPT `start`, which boots the whole backend and lives in superhost-main.ts):
//   install-unit [--config-dir DIR] [--dry-run]   write the start-at-login unit (never runs systemctl; prints what to run)
//   uninstall-unit [--config-dir DIR] [--dry-run]
//   pair                                          type the code a screen device shows (talks to the running super-host over its local socket)
// WHY a separate, plain module: none of this needs Electron, the app's data or the network, so it loads and tests without booting anything.
import os from 'os';
import path from 'path';
import { installUnit, uninstallUnit } from './superhost-unit';
import { pairWithoutScreen, type PairIo } from './superhost-pair';
import { socketTarget } from './superhost-control';

export interface CliEnv { env: NodeJS.ProcessEnv; home: string; nodePath: string; launcherPath: string }
export const realCliEnv = (launcherPath: string): CliEnv => ({ env: process.env, home: os.homedir(), nodePath: process.execPath, launcherPath });

/** The folders a super-host uses: its own data (never the desktop app's), the control socket inside it, and the owner's user-unit config folder. Pure: creates nothing. */
export function superHostPaths(c: CliEnv): { userData: string; socket: string; configDir: string } {
  const userData = c.env.YOUCODED_USER_DATA || path.join(c.env.XDG_DATA_HOME || path.join(c.home, '.local', 'share'), 'youcoded-superhost');
  return { userData, socket: path.join(userData, 'superhost', 'control.sock'), configDir: c.env.XDG_CONFIG_HOME || path.join(c.home, '.config') };
}

function flag(argv: string[], name: string): string | undefined { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; }

/** Runs install-unit / uninstall-unit / pair. Returns the process exit code (0 fine, 1 failed, 2 not understood). */
export async function runCli(argv: string[], c: CliEnv, io: PairIo): Promise<number> {
  const [cmd] = argv; const p = superHostPaths(c);
  const dryRun = argv.includes('--dry-run');
  const configDir = flag(argv, '--config-dir') ?? p.configDir;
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
  io.print('Usage: youcoded-superhost start | pair | install-unit [--dry-run] [--config-dir DIR] | uninstall-unit [--dry-run] [--config-dir DIR]');
  return 2;
}
