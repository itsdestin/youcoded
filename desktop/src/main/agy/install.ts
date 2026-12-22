// Runs Google's own installer, unchanged, and finds the program where it puts it: ~/.local/bin/agy, or
// %LOCALAPPDATA%\agy\bin\agy.exe on Windows. It needs no admin rights. Its SHA-512 check only catches a broken download;
// authenticity rests on HTTPS. The script is downloaded whole, then run. A running app keeps its old PATH, so findAgyProgram also
// looks in that folder. Real runs: tests/agy-install-real.test.ts, docs/agy-dependencies.md.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPowerShellPath, isSpawnEnoent, resolveCommand } from '../prerequisite-installer';
import { killTree } from './kill-tree';
import type { AgyInstallResult } from '../../shared/agy-notice';

export const AGY_INSTALL_SCRIPT_POSIX = 'https://antigravity.google/cli/install.sh';
export const AGY_INSTALL_SCRIPT_WINDOWS = 'https://antigravity.google/cli/install.ps1';
/** Same limit as Claude Code's installer. */
const INSTALL_TIMEOUT_MS = 5 * 60_000;

export type { AgyInstallResult };

/** Elsewhere we link Google's install page. */
export function inAppInstallHere(platform: NodeJS.Platform): boolean { return platform === 'linux' || platform === 'darwin' || platform === 'win32'; }

/** Google's default folder only; `--dir` installs are found on PATH. */
export function agyInstallPaths(platform: NodeJS.Platform, env: Record<string, string | undefined>, home: string): string[] {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
    return [path.win32.join(local, 'agy', 'bin', 'agy.exe')];
  }
  return [path.posix.join(home, '.local', 'bin', 'agy')];
}

/** PATH, then Google's folder, else the bare name. Never `antigravity`: that is the editor's launcher, not the CLI. */
export async function findAgyProgram(opts: { resolveCommand?: (c: string) => string; platform?: NodeJS.Platform; env?: Record<string, string | undefined>; home?: string } = {}): Promise<string> {
  const onPath = (opts.resolveCommand ?? resolveCommand)('agy');
  if (path.isAbsolute(onPath)) return onPath;
  for (const file of agyInstallPaths(opts.platform ?? process.platform, opts.env ?? process.env, opts.home ?? os.homedir())) {
    if (await fs.promises.access(file, fs.constants.X_OK).then(() => true, () => false)) return file;
  }
  return 'agy';
}

/** Null where Google offers no installer. */
export function agyInstallerCommand(platform: NodeJS.Platform): { file: string; args: string[] } | null {
  if (platform === 'win32') {
    // Bypass for this process only: a "Restricted" policy would block `iex`.
    return { file: getPowerShellPath(), args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `irm ${AGY_INSTALL_SCRIPT_WINDOWS} | iex`] };
  }
  if (platform === 'darwin' || platform === 'linux') {
    // wget too (minimal Linux). To a file first: piped, a cut connection would have run the first part. HTTPS only.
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

/** Not execFile's timeout, which kills only the outer bash and leaves the installer running: the whole group is killed at the time
 *  limit or app close, and the answer waits for 'close'. */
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
    // A setsid child survives the group kill and holds the pipes open, so 'close' may never come.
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

/** PowerShell error-record furniture. */
const NOISE = /^(At line:\d+|At [^:]+:\d+ char:\d+|\+)/;
/** How Google's scripts start their failure sentences. */
const FAILURE = /(Fatal:|Security Halt:|Write Error:|Extraction Error:|Error:|\[ERROR\]|Neither curl nor wget)/;

/** The installer's first failure sentence, else its last meaningful line, without colour codes or spinners. */
function installerWords(text: string, joinWrapped = false): string {
  // eslint-disable-next-line no-control-regex
  const all = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/).map((l) => l.replace(/^[\s⠀-⣿✓]+/, '').trim());
  const lines = all.filter((l) => l && !NOISE.test(l));
  const at = all.findIndex((l) => l && !NOISE.test(l) && FAILURE.test(l));
  if (at < 0) return (lines[lines.length - 1] ?? '').slice(0, 500);
  // PowerShell wraps one sentence over several lines (joinWrapped, Windows only): join until "At line:", a blank or the next failure.
  let said = all[at].slice(all[at].search(FAILURE));
  for (const next of joinWrapped ? all.slice(at + 1) : []) {
    if (!next || NOISE.test(next) || FAILURE.test(next)) break;
    said = `${said} ${next}`;
  }
  return said.slice(0, 500);
}

/** `error` is what the installer said, never a guessed cause; only when silent, the exit code or time limit. `command` is for tests. */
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
