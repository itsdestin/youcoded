// Which program on this computer starts a page's program file, and why one cannot. Split from page-program.ts so the
// approval card can be told BEFORE the person allows a program that this computer has nothing to run it with.
import { execFile } from 'node:child_process';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- `which` ships no types
const which = require('which') as (command: string, options: { nothrow: true }) => Promise<string | null>;
import { detectShell } from '../harness/tools/bash';

/** Git Bash on Windows, or null. WHY the harness's finder: a bare "bash" there is often WSL's, a Linux inside
 *  Windows where none of the page's paths exist. WHY not `getShell()`: it keeps its first answer for the whole
 *  session, and the page list is read at start, when first-run setup may still be installing Git. */
let gitBash: string | null = null;
function gitBashPath(): string | null {
  if (!gitBash) {
    const shell = detectShell();
    if (shell.label === 'bash (Git Bash)') gitBash = shell.cmd;
  }
  return gitBash;
}

/** null = this computer has nothing to start the file with. Node scripts run on the app's own bundled Node
 *  (`ELECTRON_RUN_AS_NODE`), so a computer without a system Node still runs them. */
export function interpreterFor(
  file: string, platform: NodeJS.Platform = process.platform, gitBash: () => string | null = gitBashPath,
): { command: string; env: Record<string, string> } | null {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.mjs' || ext === '.js' || ext === '.cjs') return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
  if (ext === '.py') return { command: platform === 'win32' ? 'python' : 'python3', env: {} };
  if (ext === '.sh') {
    if (platform !== 'win32') return { command: 'bash', env: {} };
    const found = gitBash();
    return found ? { command: found, env: {} } : null;
  }
  return null;
}

/** Why `file` cannot be started at all, whatever computer this is. */
export function unrunnableReason(file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.sh') return 'Git for Windows was not found on this computer, so this program cannot run.';
  return `A ${ext || 'file without a type'} file cannot be run. Programs can be .mjs, .js, .cjs, .py or .sh files.`;
}

export interface InterpreterHost {
  platform: NodeJS.Platform;
  find(command: string): Promise<string | null>;
  runs(command: string, args: string[]): Promise<boolean>;
  gitBash(): string | null;
}

/** WHY kept briefly: the page list is re-read on every change under Pages/, and each question starts a process. */
const answers = new Map<string, { at: number; ok: Promise<boolean> }>();
const ANSWER_MS = 30_000;

const realHost: InterpreterHost = {
  platform: process.platform,
  find: async (c) => (await which(c, { nothrow: true })) || null,
  runs: (c, args) => {
    const key = [c, ...args].join('\0');
    const had = answers.get(key);
    if (had && Date.now() - had.at < ANSWER_MS) return had.ok;
    const ok = new Promise<boolean>((resolve) => { execFile(c, args, { timeout: 5000, windowsHide: true }, (err) => resolve(!err)); });
    answers.set(key, { at: Date.now(), ok });
    return ok;
  },
  gitBash: gitBashPath,
};

const NO_PYTHON = 'Python was not found on this computer, so this program cannot run.';

/** Null when this computer can run the file; otherwise the sentence the approval card shows. */
export async function programProblem(file: string, host: InterpreterHost = realHost): Promise<string | null> {
  const interp = interpreterFor(file, host.platform, () => host.gitBash());
  if (!interp) return unrunnableReason(file);
  if (path.extname(file).toLowerCase() !== '.py') return null;
  const found = await host.find(interp.command);
  if (!found) return NO_PYTHON;
  // WHY the two checks: both systems ship a stand-in that is not Python. Windows: a Store shortcut that only prints
  // "Python was not found". A Mac without Apple's developer tools: /usr/bin/python3 opens an install window, so it
  // is never run to find out.
  if (host.platform === 'win32' && /[\\/]WindowsApps[\\/]/i.test(found) && !(await host.runs(found, ['--version']))) return NO_PYTHON;
  if (host.platform === 'darwin' && found === '/usr/bin/python3' && !(await host.runs('xcode-select', ['-p']))) return NO_PYTHON;
  return null;
}
