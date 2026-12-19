// linux-relaunch.ts — how the app starts itself again after a restart (card #370).
//
// WHY not plain app.relaunch() on Linux: Electron starts the new copy through a helper process, and Chromium marks that
// helper "no new privileges". The mark is permanent and inherited, so the restarted app and everything it runs (chats,
// sudo, pkexec, the next in-app update) can never ask for the person's password again until the app is quit and opened
// fresh. Upstream: electron/electron#55528, open when this was written; drop this file once a fixed Electron ships.
// Windows and Mac have no such mark and keep app.relaunch().
import { app } from 'electron';
import { spawn, type ChildProcess } from 'child_process';
import path from 'path';
import { log } from './logger';

/**
 * Waits for the app ($1) to be completely gone, then becomes the new copy. FIXED text: every value rides as a positional
 * argument, so a space or a quote in a path cannot change what runs. Its steps, and why:
 * - Close everything inherited except standard input/output. Electron leaves dozens of its own files and connections
 *   open in whatever Node starts (seen: 35 on the first restart, more on each one after). Kept, they would hold the old
 *   copy's windows, ports and locks, and pile up with every restart. Electron's own restart closes them too.
 * - Wait while the process exists. A finished process its starter never collected (state Z) still "exists" to kill -0
 *   but holds nothing, so it counts as gone; otherwise the app would never reopen.
 * - `read -t 2` is the pause between looks: a restart can be armed hours before the quit (a package update whose quit
 *   is held for unsaved files). Standard input is a pipe the app holds, so the pause ends at once when the app ends, and
 *   otherwise costs one look every 2 s. It is only a pause: should anything else hold the pipe, the looks still decide.
 * - $2, when set, is the folder an unpacked AppImage deletes just after it ends. The new copy unpacks into the same
 *   place, so let that finish first (5 s at most).
 * WHY bash and not /bin/sh: Debian and Ubuntu's sh cannot close a file numbered above 9. Every Linux we package for has
 * bash (the AppImage's own start script needs it); without it we fall back to the built-in restart.
 */
const WAIT_THEN_START = [
  // eslint-disable-next-line no-template-curly-in-string -- bash fills this in, not JavaScript
  'for f in /proc/$$/fd/*; do n="${f##*/}"; if [ "$n" -gt 2 ]; then eval "exec $n>&-"; fi; done',
  'pid="$1"; unpacked="$2"; shift 2',
  String.raw`running() { kill -0 "$pid" 2>/dev/null && [[ "$(cat "/proc/$pid/status" 2>/dev/null)" != *$'\nState:\tZ'* ]]; }`,
  'while running; do read -r -t 2 _; if [ $? -le 128 ]; then sleep 0.1; fi; done',
  'if [ -n "$unpacked" ]; then for ((i = 0; i < 50; i++)); do [ -e "$unpacked" ] || break; sleep 0.1; done; fi',
  'exec "$@" </dev/null',
].join('\n');

/** The folder-list settings an AppImage's start script prepends its own temporary folder to. */
const APPIMAGE_PATH_VARS = ['PATH', 'XDG_DATA_DIRS', 'LD_LIBRARY_PATH', 'GSETTINGS_SCHEMA_DIR'];

export interface RestartCommand {
  command: string; args: string[]; env: NodeJS.ProcessEnv;
  /** The unpacked folder to see gone before starting (an AppImage run without mounting). */
  unpacked?: string;
}

/** What to start, and with which environment. */
export function linuxRestartCommand(execPath: string, argv: string[], env: NodeJS.ProcessEnv): RestartCommand {
  const args = argv.slice(1);
  const { APPIMAGE: image, APPDIR: mount } = env;
  // WHY the execPath check: another program's AppImage passes these two settings on to whatever it starts, so a
  // package-installed YouCoded opened from such a program would otherwise "restart" as that other program.
  if (!image || !mount || !execPath.startsWith(mount + '/')) return { command: execPath, args, env };
  // WHY the image file and not execPath: an AppImage runs from a temporary folder that disappears with the old copy, and
  // after an update only the image file holds the new version. (Electron's own restart uses that folder, so it never
  // reopened an AppImage at all: seen on Electron 44.10.0, 2026-12-19. If the person moved the file, nothing can.)
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const name of APPIMAGE_PATH_VARS) {
    const value = clean[name];
    if (value === undefined) continue;
    // Otherwise every restart adds one more set of folders that no longer exist.
    const kept = value.split(':').filter((p) => p !== mount && !p.startsWith(mount + '/')).join(':');
    if (kept) clean[name] = kept; else delete clean[name];
  }
  // A computer that cannot mount AppImages runs them unpacked, asked for by a switch the AppImage keeps to itself: it is
  // not in our arguments, so without this the new copy would try to mount and fail to open.
  if (path.posix.basename(mount).startsWith('appimage_extracted_')) {
    return { command: image, args, env: { ...clean, APPIMAGE_EXTRACT_AND_RUN: '1' }, unpacked: mount };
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
    const { command, args, env, unpacked } = linuxRestartCommand(d.execPath, d.argv, d.env);
    // -p: ignore a start-up script or functions the person's own settings would otherwise slip into bash.
    const child = d.spawn('bash', ['-p', '-c', WAIT_THEN_START, 'bash', String(d.pid), unpacked ?? '', command, ...args], {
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

/** Tests only. */
export function resetLinuxRelaunchForTests(): void { waiting = null; }
