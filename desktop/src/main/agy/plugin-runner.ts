// The one place a short `agy ...` command is started: `agy plugin` (skills sync, reporter plugin) and `agy usage`.
import { spawn } from 'node:child_process';
import { shouldUseShell } from '../prerequisite-installer';
import { killTree } from './kill-tree';

export interface RunOutcome { code: number | null; stdout: string; stderr: string }
/** What went wrong, in the command's own first line. */
export const firstLine = (r: RunOutcome): string => (r.stderr || r.stdout).trim().split('\n')[0] || 'failed';
/** An `agy` command that failed. `message` may be shown to the person; the log gets only the command and how it ended (helpers.ts failureKind). */
export class AgyCommandError extends Error {
  readonly exitCode: number | null;
  constructor(readonly command: string, done: RunOutcome) { super(`agy ${command}: ${firstLine(done)}`); this.name = 'AgyCommandError'; this.exitCode = done.code; }
}
export type AgyRunner = (program: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number, stop?: AbortSignal) => Promise<RunOutcome>;

/** cmd.exe quoting for one word: wrap in double quotes, double any inside. (Our args are paths and fixed words, never user prose.) */
const quoteForCmd = (word: string): string => `"${word.replace(/"/g, '""')}"`;

/**
 * The same for an argument, with every `%` kept literal. WHY (final review M8): cmd expands %NAME% even inside double quotes, so a
 * folder such as "C:\Users\100%USERPROFILE%" would be mangled. Each `%` is written outside the quotes, escaped: `"a"^%"b"`. cmd's
 * variable pass then sees a name ending in `^`, which no variable has, so it leaves the text alone; its next pass removes the `^`; the
 * program gets `a%b` once the quoted pieces are joined (Windows' usual argument rules). The `.cmd` shim's own `%*` does not expand
 * what it substitutes, and finds no `^` left.
 */
const quoteArgForCmd = (word: string): string => quoteForCmd(word).replace(/%/g, '"^%"');

/**
 * What to hand to spawn. WHY quoting only when a shell runs a `.cmd`/`.bat` shim: Node then JOINS the arguments with spaces into one
 * command line, so a staging path under "C:\Users\Some One\" would split in two. Without the shell, spawn passes each argument whole.
 */
export function planSpawn(program: string, args: string[], platform: NodeJS.Platform): { file: string; args: string[]; shell: boolean } {
  if (!shouldUseShell(program, platform)) return { file: program, args, shell: false };
  return { file: quoteForCmd(program), args: args.map((a) => (/[\s"&|<>^%()]/.test(a) ? quoteArgForCmd(a) : a)), shell: true };
}

const MAX_OUTPUT = 1024 * 1024;
const KILL_GRACE_MS = 3000;

/**
 * Run one command. Hard timeout kills the whole process tree (agy's own children included), output is bounded, never rejects.
 * WHY not execFile's timeout: it sends SIGTERM to the direct child only; a wedged agy ignores it and a Windows shell leaves the
 * real process behind. `stop` (the app is closing) ends the command the same way, at once.
 */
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
    // WHY a second limit: a process that survives even a kill must not hold the sync (and so a chat start) for ever.
    hardCap = setTimeout(() => finish(1), KILL_GRACE_MS);
    hardCap.unref?.();
  }, timeoutMs);
  stop?.addEventListener('abort', onStop, { once: true });
  child.stdout?.on('data', (c: Buffer) => { if (out.length < MAX_OUTPUT) out += c.toString('utf8'); });
  child.stderr?.on('data', (c: Buffer) => { if (err.length < MAX_OUTPUT) err += c.toString('utf8'); });
  child.on('error', (e) => { err += String(e); finish(1); });
  child.on('close', (code) => finish(code));
});

/** WHY one at a time: `agy plugin` commands all rewrite the same files in ~/.gemini/config, and the skills sync and the reporter plugin both run them.
 *  Only those: a limits read (usage.ts) touches none of them, and a slow one must not hold up a chat's start. */
let queue: Promise<unknown> = Promise.resolve();
export const runAgyPlugin: AgyRunner = (...args) => {
  const run = queue.then(() => runAgyCommand(...args));
  queue = run;
  return run;
};
