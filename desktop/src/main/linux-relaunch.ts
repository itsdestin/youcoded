// How the app restarts itself. Not app.relaunch() on Linux: it marks the new copy "no new privileges", so nothing it
// runs (sudo, pkexec, updates) can ask for a password (electron/electron#55528; drop this file once fixed).
import { app } from 'electron';
import { spawn, type ChildProcess } from 'child_process';
import path from 'path';
import { log } from './logger';

/**
 * Waits for the app ($1) to be completely gone, then becomes the new copy. FIXED text: every value rides as a positional
 * argument, so a space or a quote in a path cannot change what runs. Its steps, and why:
 * - Close inherited files: they would hold the old copy's ports and locks and pile up.
 * - A zombie (state Z) holds nothing and counts as gone, or the app never reopens.
 * - `read -t 2` on a pipe the app holds ends as soon as the app does (quit may be hours away).
 * - $2 is the folder an unpacked AppImage deletes on exit; let that finish (5 s at most).
 * bash, not sh: dash cannot close files numbered above 9. Without bash, the built-in restart is used.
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
  // The execPath check: another program's AppImage passes these variables on, and we would
  // "restart" as that program.
  if (!image || !mount || !execPath.startsWith(mount + '/')) return { command: execPath, args, env };
  // The image file, not execPath: the mount folder dies with the old copy, and only the
  // image holds an update.
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const name of APPIMAGE_PATH_VARS) {
    const value = clean[name];
    if (value === undefined) continue;
    // Otherwise every restart adds one more set of folders that no longer exist.
    const kept = value.split(':').filter((p) => p !== mount && !p.startsWith(mount + '/')).join(':');
    if (kept) clean[name] = kept; else delete clean[name];
  }
  // Unpacked mode is requested by a switch that is not in our arguments; without this the new
  // copy would try to mount and fail.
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
    // Check pid, not the error event: the app may exit before it arrives.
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
