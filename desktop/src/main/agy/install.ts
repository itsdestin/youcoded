// install.ts — installing Antigravity with Google's own installer, and finding it where that installer puts it.
//
// WHY Google's installer, run unchanged: it is the official, scriptable way (https://antigravity.google/docs/getting-started), needs no
// admin rights (read from the script: it writes under the person's own folders; Google's pages do not say), and YouCoded never ships or
// alters Google's program (Terms §6 allow running the unmodified CLI behind another interface; nothing there limits a scripted install).
// Its SHA-512 check comes from the same server as the program, so it guards against a broken download only; that the program is Google's
// rests on HTTPS, as for Claude Code's install. The script is downloaded whole (HTTPS only) and then run, so a cut connection runs nothing.
// WHY every system Google ships an installer for (inAppInstallHere): each was run for real, unchanged, through this file on GitHub's
// Windows, macOS (Apple silicon) and Linux runners (tests/agy-install-real.test.ts, workflow agy-install-check; docs/agy-dependencies.md).
//
// Where it puts the program (Google's getting-started and troubleshooting pages, and the install scripts themselves, read 2026-12-18):
//   macOS / Linux: ~/.local/bin/agy           Windows: %LOCALAPPDATA%\agy\bin\agy.exe
// It then runs `agy install`, which adds that folder to the shell profiles / the user PATH. A running app keeps the PATH it started
// with, so the folder is also looked in directly (findAgyProgram): an install made while the app is open is found without a restart.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPowerShellPath, isSpawnEnoent, resolveCommand } from '../prerequisite-installer';
import { killTree } from './kill-tree';
import type { AgyInstallResult } from '../../shared/agy-notice';

export const AGY_INSTALL_SCRIPT_POSIX = 'https://antigravity.google/cli/install.sh';
export const AGY_INSTALL_SCRIPT_WINDOWS = 'https://antigravity.google/cli/install.ps1';
/** Google's script downloads one program of some tens of MB; the same limit as Claude Code's installer. */
const INSTALL_TIMEOUT_MS = 5 * 60_000;

export type { AgyInstallResult };

/** Where YouCoded installs Antigravity itself: wherever Google's installer runs. Elsewhere it links Google's install page. */
export function inAppInstallHere(platform: NodeJS.Platform): boolean { return platform === 'linux' || platform === 'darwin' || platform === 'win32'; }

/** The program's full path in the folder Google's installer uses by default (only the default: `--dir` installs are found on PATH). */
export function agyInstallPaths(platform: NodeJS.Platform, env: Record<string, string | undefined>, home: string): string[] {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
    return [path.win32.join(local, 'agy', 'bin', 'agy.exe')];
  }
  return [path.posix.join(home, '.local', 'bin', 'agy')];
}

/**
 * `agy` on the app's PATH, else Google's install folder when the program is there; the bare name when neither.
 * WHY never another name (e.g. `antigravity`): Google's Antigravity editor installs a launcher by that name, which is not the CLI.
 */
export async function findAgyProgram(opts: { resolveCommand?: (c: string) => string; platform?: NodeJS.Platform; env?: Record<string, string | undefined>; home?: string } = {}): Promise<string> {
  const onPath = (opts.resolveCommand ?? resolveCommand)('agy');
  if (path.isAbsolute(onPath)) return onPath;
  for (const file of agyInstallPaths(opts.platform ?? process.platform, opts.env ?? process.env, opts.home ?? os.homedir())) {
    if (await fs.promises.access(file, fs.constants.X_OK).then(() => true, () => false)) return file;
  }
  return 'agy';
}

/** Google's documented install command for this system, or null where Google offers none. */
export function agyInstallerCommand(platform: NodeJS.Platform): { file: string; args: string[] } | null {
  if (platform === 'win32') {
    // -ExecutionPolicy Bypass for this one process only (as for Claude Code): a per-user "Restricted" policy would block `iex`.
    return { file: getPowerShellPath(), args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `irm ${AGY_INSTALL_SCRIPT_WINDOWS} | iex`] };
  }
  if (platform === 'darwin' || platform === 'linux') {
    // WHY wget as well: minimal Linux installs may have no curl (Google's script itself accepts either). WHY to a file, then run: piped,
    // bash runs each line as it arrives, so a connection cut short would already have run the first part. HTTPS only, redirects included.
    return {
      file: 'bash',
      args: ['-c', `set -e; url=${AGY_INSTALL_SCRIPT_POSIX}; f=$(mktemp); trap 'rm -f "$f"' EXIT; ` +
        `if command -v curl >/dev/null 2>&1; then curl --proto '=https' --tlsv1.2 -fsSL -o "$f" "$url"; ` +
        'elif command -v wget >/dev/null 2>&1; then wget --https-only -qO "$f" "$url"; ' +
        'else echo "Neither curl nor wget is installed. Install one with your package manager, then try again." >&2; exit 1; fi; ' +
        'bash "$f"'],
    };
  }
  return null;
}

export type InstallRun = (file: string, args: string[], opts: { timeout: number; stop?: AbortSignal }) => Promise<{ stdout: string; stderr: string }>;

const MAX_OUTPUT = 256 * 1024;

/**
 * WHY not execFile's timeout: it ends only the outer bash, and its curl, the script and `agy install` would go on, so Try again would start
 * a second installer beside the first. Here the installer is its own process group (Windows: taskkill /T) and the WHOLE group is ended at
 * the time limit or when the app closes (`stop`); the answer comes only once it has really ended ('close').
 */
/** After a kill, how long the answer waits for the installer's output to close before it is given anyway. */
const KILL_GRACE_MS = 3000;

const defaultRun: InstallRun = (file, args, opts) => new Promise((resolve, reject) => {
  let out = '';
  let err = '';
  let killed = false;
  let done = false;
  let hardCap: NodeJS.Timeout | undefined;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(file, args, { windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { reject(e); return; }
  let spawnError: Error | null = null;
  const settle = (code: number | null) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearTimeout(hardCap);
    opts.stop?.removeEventListener('abort', end);
    if (spawnError) reject(Object.assign(spawnError, { stdout: out, stderr: err }));
    else if (code === 0 && !killed) resolve({ stdout: out, stderr: err });
    else reject(Object.assign(new Error('installer failed'), { code: code ?? undefined, killed, stdout: out, stderr: killed ? '' : err }));
  };
  const end = () => {
    if (killed || done) return;
    killed = true;
    killTree(child);
    // WHY a second limit (task-26 review; as plugin-runner.ts runAgyCommand): 'close' needs every holder of the output pipes gone, and a
    // child that left the process group (setsid) survives the group kill while keeping them open. Without this the card would say
    // "Installing…" until a restart, and quitting would wait on it.
    hardCap = setTimeout(() => settle(null), KILL_GRACE_MS);
    hardCap.unref?.();
  };
  const timer = setTimeout(end, opts.timeout);
  if (opts.stop?.aborted) end(); else opts.stop?.addEventListener('abort', end, { once: true });
  child.stdout?.on('data', (c: Buffer) => { if (out.length < MAX_OUTPUT) out += c.toString('utf8'); });
  child.stderr?.on('data', (c: Buffer) => { if (err.length < MAX_OUTPUT) err += c.toString('utf8'); });
  child.on('error', (e) => { spawnError = e; });
  child.on('close', (code) => settle(code));
});

/** Lines that hold nothing to show: PowerShell's error-record furniture ("At line:", "+ …" lines). */
const NOISE = /^(At line:\d+|At [^:]+:\d+ char:\d+|\+)/;
/** Google's scripts start their failure sentences with these (install.sh / install.ps1 / install.cmd, read 2026-12-18). */
const FAILURE = /(Fatal:|Security Halt:|Write Error:|Extraction Error:|Error:|\[ERROR\]|Neither curl nor wget)/;

/**
 * What the installer said: its first failure sentence when it wrote one (cut from where it starts, so PowerShell's "Invoke-Install : " or
 * "Write-Error: " prefix goes), else its last line that says something. No colour codes, spinner glyphs or blank lines.
 */
function installerWords(text: string, joinWrapped = false): string {
  // eslint-disable-next-line no-control-regex
  const all = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/).map((l) => l.replace(/^[\s⠀-⣿✓]+/, '').trim());
  const lines = all.filter((l) => l && !NOISE.test(l));
  const at = all.findIndex((l) => l && !NOISE.test(l) && FAILURE.test(l));
  if (at < 0) return (lines[lines.length - 1] ?? '').slice(0, 500);
  // WHY the following lines too, on Windows only (joinWrapped): PowerShell wraps an error record at the console width, so Google's one sentence arrives cut over
  // several lines (seen on GitHub's Windows runner: "…manifest from" / "https://…json. Network or DNS" / "issue?"). They run until
  // the record's "At line:" furniture, a blank line, or the next failure sentence. On macOS/Linux each line is one the script wrote.
  let said = all[at].slice(all[at].search(FAILURE));
  for (const next of joinWrapped ? all.slice(at + 1) : []) {
    if (!next || NOISE.test(next) || FAILURE.test(next)) break;
    said = `${said} ${next}`;
  }
  return said.slice(0, 500);
}

/**
 * Run Google's installer once. The answer's `error` is what the installer itself said (its last line), never a guessed cause
 * (docs/error-message-standards.md); only when it said nothing are the exit code or the time limit named.
 * `command` replaces Google's command in tests (a fake installer); never set in the app.
 */
export async function runAgyInstaller(opts: { platform?: NodeJS.Platform; run?: InstallRun; command?: { file: string; args: string[] }; timeoutMs?: number; stop?: AbortSignal } = {}): Promise<AgyInstallResult> {
  const platform = opts.platform ?? process.platform;
  const command = opts.command ?? agyInstallerCommand(platform);
  if (!command) return { success: false, error: `Google's Antigravity installer doesn't support this system (${platform}).` };
  try {
    await (opts.run ?? defaultRun)(command.file, command.args, { timeout: opts.timeoutMs ?? INSTALL_TIMEOUT_MS, stop: opts.stop });
    return { success: true };
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { killed?: boolean; stderr?: string; stdout?: string; code?: number | string };
    if (isSpawnEnoent(e)) {
      return { success: false, error: platform === 'win32' ? 'PowerShell was not found on this computer.' : 'bash was not found on PATH. Install bash with your package manager, then try again.' };
    }
    if (opts.stop?.aborted) return { success: false, error: 'YouCoded closed before the installer finished.' };
    if (e.killed) return { success: false, error: "Antigravity's installer didn't finish within 5 minutes." };
    const said = installerWords(e.stderr ?? '', platform === 'win32') || installerWords(e.stdout ?? '', platform === 'win32');
    if (said) return { success: false, error: said };
    return { success: false, error: `Antigravity's installer stopped${typeof e.code === 'number' ? ` (exit code ${e.code})` : ''}.` };
  }
}
