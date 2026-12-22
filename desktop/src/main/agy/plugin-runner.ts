// Where short `agy ...` commands are started (`agy plugin`, `agy usage`).
import { spawn } from 'node:child_process';
import { shouldUseShell } from '../prerequisite-installer';
import { killTree } from './kill-tree';

export interface RunOutcome { code: number | null; stdout: string; stderr: string }
/** What went wrong, in the command's own first line. */
export const firstLine = (r: RunOutcome): string => (r.stderr || r.stdout).trim().split('\n')[0] || 'failed';
/** `message` may be shown; the log gets only the kind (failureKind). */
export class AgyCommandError extends Error {
  readonly exitCode: number | null;
  constructor(readonly command: string, done: RunOutcome) { super(`agy ${command}: ${firstLine(done)}`); this.name = 'AgyCommandError'; this.exitCode = done.code; }
}
export type AgyRunner = (program: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number, stop?: AbortSignal) => Promise<RunOutcome>;

/** cmd.exe quoting for one word (our args are paths and fixed words). */
const quoteForCmd = (word: string): string => `"${word.replace(/"/g, '""')}"`;

/** Also keeps `%` literal: cmd expands %NAME% even inside quotes, so each is written outside them as ^%. */
const quoteArgForCmd = (word: string): string => quoteForCmd(word).replace(/%/g, '"^%"');

/** Quote only when a shell runs a `.cmd`/`.bat`: Node then joins args with spaces. */
export function planSpawn(program: string, args: string[], platform: NodeJS.Platform): { file: string; args: string[]; shell: boolean } {
  if (!shouldUseShell(program, platform)) return { file: program, args, shell: false };
  return { file: quoteForCmd(program), args: args.map((a) => (/[\s"&|<>^%()]/.test(a) ? quoteArgForCmd(a) : a)), shell: true };
}

const MAX_OUTPUT = 1024 * 1024;
const KILL_GRACE_MS = 3000;

/** Never rejects; bounded output; the hard timeout (or `stop`) kills the whole tree, which execFile's timeout would not. */
export const runAgyCommand: AgyRunner = (program, args, env, cwd, timeoutMs, stop) => new Promise((resolve) => {
  if (stop?.aborted) { resolve({ code: 1, stdout: '', stderr: 'stopped' }); return; }
  const plan = planSpawn(program, args, process.platform);
  let out = '';
  let err = '';
  let timedOut = false;
  let done = false;
  const finish = (code: number | null) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearTimeout(hardCap);
    stop?.removeEventListener('abort', onStop);
    resolve({ code: timedOut ? 1 : code ?? 1, stdout: out, stderr: timedOut ? `timed out after ${timeoutMs} ms` : err.slice(0, 2000) });
  };
  let hardCap: NodeJS.Timeout | undefined;
  let child: ReturnType<typeof spawn>;
  const onStop = () => { killTree(child); finish(1); };
  try {
    child = spawn(plan.file, plan.args, { env, cwd, shell: plan.shell, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { resolve({ code: 1, stdout: '', stderr: String(e) }); return; }
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
    // A process that survives the kill must not hold up a chat start.
    hardCap = setTimeout(() => finish(1), KILL_GRACE_MS);
    hardCap.unref?.();
  }, timeoutMs);
  stop?.addEventListener('abort', onStop, { once: true });
  child.stdout?.on('data', (c: Buffer) => { if (out.length < MAX_OUTPUT) out += c.toString('utf8'); });
  child.stderr?.on('data', (c: Buffer) => { if (err.length < MAX_OUTPUT) err += c.toString('utf8'); });
  child.on('error', (e) => { err += String(e); finish(1); });
  child.on('close', (code) => finish(code));
});

/** `agy plugin` commands rewrite the same ~/.gemini/config files, so they run one at a time; `agy usage` does not queue. */
let queue: Promise<unknown> = Promise.resolve();
export const runAgyPlugin: AgyRunner = (...args) => {
  const run = queue.then(() => runAgyCommand(...args));
  queue = run;
  return run;
};
