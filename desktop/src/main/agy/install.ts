// install.ts — installing Antigravity with Google's own installer, and finding it where that installer puts it.
//
// WHY Google's installer, run unchanged: it is the official, scriptable way (https://antigravity.google/docs/getting-started), needs no
// admin rights (it writes under the person's own folders), checks the download's SHA-512 itself, and YouCoded never ships or alters
// Google's program (Terms §6 allow running the unmodified CLI behind another interface; nothing there limits a scripted install). Same
// shape as Claude Code's install (prerequisite-installer.ts runClaudeBootstrap): curl or wget piped to bash, or PowerShell `irm | iex`.
//
// Where it puts the program (Google's getting-started and troubleshooting pages, and the install scripts themselves, read 2026-12-18):
//   macOS / Linux: ~/.local/bin/agy           Windows: %LOCALAPPDATA%\agy\bin\agy.exe
// It then runs `agy install`, which adds that folder to the shell profiles / the user PATH. A running app keeps the PATH it started
// with, so the folder is also looked in directly (findAgyProgram): an install made while the app is open is found without a restart.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPowerShellPath, isSpawnEnoent, resolveCommand } from '../prerequisite-installer';

export const AGY_INSTALL_SCRIPT_POSIX = 'https://antigravity.google/cli/install.sh';
export const AGY_INSTALL_SCRIPT_WINDOWS = 'https://antigravity.google/cli/install.ps1';
/** Google's script downloads one program of some tens of MB; the same limit as Claude Code's installer. */
const INSTALL_TIMEOUT_MS = 5 * 60_000;

export interface AgyInstallResult { success: boolean; error?: string }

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
    // WHY wget as well: minimal Linux installs may have no curl (Google's script itself accepts either). pipefail so a failed download
    // is not hidden behind bash exiting 0 on empty input.
    return {
      file: 'bash',
      args: ['-c', `set -o pipefail; url=${AGY_INSTALL_SCRIPT_POSIX}; ` +
        '{ if command -v curl >/dev/null 2>&1; then curl -fsSL "$url"; ' +
        'elif command -v wget >/dev/null 2>&1; then wget -qO- "$url"; ' +
        'else echo "Neither curl nor wget is installed. Install one with your package manager, then try again." >&2; exit 1; fi; } | bash'],
    };
  }
  return null;
}

export type InstallRun = (file: string, args: string[], opts: { timeout: number }) => Promise<{ stdout: string; stderr: string }>;

const defaultRun: InstallRun = (file, args, opts) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: opts.timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
    if (error) reject(Object.assign(error, { stdout, stderr }));
    else resolve({ stdout, stderr });
  });
});

/** The installer's last line that says something: no colour codes, spinner glyphs or blank lines. */
function lastWords(text: string): string {
  // eslint-disable-next-line no-control-regex
  const lines = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/).map((l) => l.replace(/^[\s⠀-⣿✓]+/, '').trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? '').slice(0, 500);
}

/**
 * Run Google's installer once. The answer's `error` is what the installer itself said (its last line), never a guessed cause
 * (docs/error-message-standards.md); only when it said nothing are the exit code or the time limit named.
 * `command` replaces Google's command in tests (a fake installer); never set in the app.
 */
export async function runAgyInstaller(opts: { platform?: NodeJS.Platform; run?: InstallRun; command?: { file: string; args: string[] } } = {}): Promise<AgyInstallResult> {
  const platform = opts.platform ?? process.platform;
  const command = opts.command ?? agyInstallerCommand(platform);
  if (!command) return { success: false, error: `Google's Antigravity installer doesn't support this system (${platform}).` };
  try {
    await (opts.run ?? defaultRun)(command.file, command.args, { timeout: INSTALL_TIMEOUT_MS });
    return { success: true };
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { killed?: boolean; stderr?: string; stdout?: string; code?: number | string };
    if (isSpawnEnoent(e)) {
      return { success: false, error: platform === 'win32' ? 'PowerShell was not found on this computer.' : 'bash was not found on PATH. Install bash with your package manager, then try again.' };
    }
    const said = lastWords(e.stderr ?? '') || lastWords(e.stdout ?? '');
    if (said) return { success: false, error: said };
    if (e.killed) return { success: false, error: "Antigravity's installer didn't finish within 5 minutes." };
    return { success: false, error: `Antigravity's installer stopped${typeof e.code === 'number' ? ` (exit code ${e.code})` : ''}.` };
  }
}
