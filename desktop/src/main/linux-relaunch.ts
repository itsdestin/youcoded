// linux-relaunch.ts — how the app starts itself again after a restart (card #370), and the one-time heads-up for a
// copy that an OLDER version restarted the broken way.
//
// WHY not plain app.relaunch() on Linux: Electron starts the new copy through a helper process, and Chromium marks that
// helper "no new privileges". The mark is permanent and inherited, so the restarted app and everything it runs (chats,
// sudo, pkexec, the next in-app update) can never ask for the person's password again until the app is quit and opened
// fresh. Upstream: electron/electron#55528, open when this was written; drop this file once a fixed Electron ships.
// Windows and Mac have no such mark and keep app.relaunch().
import { app } from 'electron';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import { log } from './logger';

/**
 * Waits for the app ($1) to be completely gone, then becomes the new copy. FIXED text: pid, program and arguments ride
 * as positional arguments, so a space or a quote in a path cannot change what runs. Its steps, and why:
 * - Close everything inherited except standard input/output. Electron leaves dozens of its own files and connections
 *   open in whatever Node starts (seen: 35 on the first restart, more on each one after). Kept, they would hold the old
 *   copy's windows, ports and locks, and pile up with every restart. Electron's own restart closes them too.
 * - `read`: a restart can be armed long before the quit happens (a package update whose quit is then held for unsaved
 *   files). Standard input is a pipe only the app holds, so this sleeps at no cost until the app ends, instead of
 *   checking ten times a second for hours.
 * - The loop: the pipe closes a moment before the process is gone, and the new copy must not meet the old one's ports.
 * WHY bash and not /bin/sh: Debian and Ubuntu's sh cannot close a file numbered above 9. Every Linux we package for has
 * bash (the AppImage's own start script needs it); without it we fall back to the built-in restart.
 */
const WAIT_THEN_START = [
  'for f in /proc/$$/fd/*; do n="${f##*/}"; if [ "$n" -gt 2 ]; then eval "exec $n>&-"; fi; done',
  'pid="$1"; shift; read -r _',
  'while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done',
  'exec "$@" </dev/null',
].join('\n');

/** The folder-list settings an AppImage's start script prepends its own temporary folder to. */
const APPIMAGE_PATH_VARS = ['PATH', 'XDG_DATA_DIRS', 'LD_LIBRARY_PATH', 'GSETTINGS_SCHEMA_DIR'];

export interface RestartCommand { command: string; args: string[]; env: NodeJS.ProcessEnv }

/** What to start, and with which environment. */
export function linuxRestartCommand(execPath: string, argv: string[], env: NodeJS.ProcessEnv): RestartCommand {
  const args = argv.slice(1);
  const { APPIMAGE: image, APPDIR: mount } = env;
  // WHY the execPath check: another program's AppImage passes these two settings on to whatever it starts, so a
  // package-installed YouCoded opened from such a program would otherwise "restart" as that other program.
  if (!image || !mount || !execPath.startsWith(mount + path.sep)) return { command: execPath, args, env };
  // WHY the image file and not execPath: an AppImage runs from a temporary folder that disappears with the old copy,
  // and after an update only the image file holds the new version.
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const name of APPIMAGE_PATH_VARS) {
    const value = clean[name];
    if (value === undefined) continue;
    // Otherwise every restart adds one more set of folders that no longer exist.
    const kept = value.split(':').filter((p) => p !== mount && !p.startsWith(mount + '/')).join(':');
    if (kept) clean[name] = kept; else delete clean[name];
  }
  return { command: image, args, env: clean };
}

export interface RelaunchDeps {
  platform: NodeJS.Platform;
  /** False in the phone's backend, which the Android app restarts itself. */
  electron: boolean;
  pid: number;
  execPath: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
  spawn: typeof spawn;
  builtin: () => void;
}

let waiting: ChildProcess | null = null;

/** Start the app again once this copy has exited. Call it only when a restart is wanted; the caller does the quitting. */
export function relaunchApp(overrides: Partial<RelaunchDeps> = {}): void {
  const d: RelaunchDeps = {
    platform: process.platform, electron: !!process.versions.electron, pid: process.pid, execPath: process.execPath,
    argv: process.argv, env: process.env, spawn, builtin: () => app.relaunch(), ...overrides,
  };
  if (d.platform !== 'linux' || !d.electron) { d.builtin(); return; }
  // One waiting starter is enough: a second (an update retried after a held quit) would open the app twice.
  if (waiting && waiting.exitCode === null && waiting.signalCode === null) return;
  try {
    const { command, args, env } = linuxRestartCommand(d.execPath, d.argv, d.env);
    // -p: ignore a start-up script or functions the person's own settings would otherwise slip into bash.
    const child = d.spawn('bash', ['-p', '-c', WAIT_THEN_START, 'bash', String(d.pid), command, ...args], {
      env, detached: true, stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.on('error', (e: Error) => log('WARN', 'restart', 'restart helper error', { error: String(e) }));
    child.stdin?.on('error', () => { /* the helper went away; nothing is ever written to it */ });
    // WHY pid, not the error event: this can run as the app exits, when a later event would never arrive.
    if (child.pid === undefined) throw new Error('restart helper did not start');
    child.unref();
    waiting = child;
  } catch (e) {
    // Reopening without password prompts beats not reopening at all.
    log('WARN', 'restart', 'using the built-in restart', { error: String(e) });
    d.builtin();
  }
}

// ─── The one-time heads-up ──────────────────────────────────────────────────

/** Does /proc/<pid>/status say this process may never gain privileges (so no password prompt can work)? */
export function hasNoNewPrivs(status: string): boolean {
  return /^NoNewPrivs:\s*1\s*$/m.test(status);
}

let noticeAsked = false;

/**
 * True once ever per install, and only when this copy cannot ask for the password. It exists for the update that
 * BRINGS this fix: that restart is still done by the old version, so its copy is marked one last time.
 * WHY once ever: someone who runs the app inside a locked-down sandbox carries the mark on purpose, and reopening will
 * not clear it; they must not be told on every start.
 */
export async function takePasswordBlockedNotice(o: { platform?: NodeJS.Platform; statusPath?: string; markerPath?: string } = {}): Promise<boolean> {
  if ((o.platform ?? process.platform) !== 'linux' || noticeAsked) return false;
  noticeAsked = true; // a second window or a reload does not repeat it
  try {
    if (!hasNoNewPrivs(await fs.promises.readFile(o.statusPath ?? '/proc/self/status', 'utf8'))) return false;
    // 'wx' = create only: it fails if the marker is already there, which means "already told".
    await fs.promises.writeFile(o.markerPath ?? path.join(app.getPath('userData'), 'password-blocked-notice-shown'), '', { flag: 'wx' });
    return true;
  } catch { return false; }
}

/** Tests only. */
export function resetLinuxRelaunchForTests(): void { waiting = null; noticeAsked = false; }
