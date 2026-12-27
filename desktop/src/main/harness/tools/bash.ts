// PTY-less exec: the ConPTY paste machinery is a CC-TUI constraint and does not apply.
import { canRunPrograms } from '../../headless/host-bridge';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
// Static import (no types published) so tests can module-mock it and unit-test
// gitBashCandidates() off Windows.
// @ts-ignore
import * as which from 'which';
import { z } from 'zod';
import { defineTool } from './registry';
import { copyBeforeDelete, namedDeleteTargets, safetyCopyNote } from './delete-safety-copy';
import * as os from 'os';
import { workspaceRootMissHint } from './guards';
import { spillDirFor, sweepOldSpillFilesOnce, writeSpillCapped } from './spill-paths';
import { takeHeadLines, takeTailLines } from './truncate';
import type { ToolResultPayload } from './types';
import { spawnDetached, killTree, formatElapsed, MAX_EXPLICIT_RUNNING } from '../shell-registry';
import { groupAlive } from '../shell-sidecar';
import { CWD_SENTINEL, ENV_SENTINEL, stripAnsi, stripSentinelLines } from './shell-text';
import { forgetOnCallExit } from '../askpass/admin-forget';
import { getSettledAdminCapability } from '../admin-capability';
import { ADMIN_WORK_GUIDANCE } from '../prompts/admin-work-guidance';
import { adminRefusedModelLine } from '../../../shared/admin-password-copy';
import { scrubAppOnlyEnv } from '../../child-env';
// Re-exported: callers import stripAnsi from here.

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;

/** Vars that change on EVERY command and would drown real exports as "new state".
 *  PWD/OLDPWD: ctx.shellCwd owns directory persistence. */
const ENV_PERSIST_DENYLIST = new Set([
  'PWD', 'OLDPWD', 'SHLVL', '_', 'RANDOM', 'SECONDS', 'LINENO', 'PPID', 'BASH', 'BASHPID',
  // Never persisted: an `export` of these must not redirect a LATER call's admin askpass.
  'SUDO_ASKPASS', 'YOUCODED_ASKPASS_SOCKET', 'YOUCODED_ASKPASS_RUNTIME',
]);

/** After the shell exits, how long its output may stay open before something is taken to be left running. */
const LEFTOVER_GRACE_MS = 1_000;

/** A leading `sleep` is never handed to the background: it just times out. */
const LEADING_SLEEP = /^\s*sleep\b/;

/** Used to subtract the probe's sentinel lines from the reported line total. */
function countNewlines(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}

export interface ShellInfo { cmd: string; args: string[]; label: string }

/** Every place Git Bash might live, best first: user-scope and other-drive installs are
 *  outside Program Files. */
function gitBashCandidates(): string[] {
  const out: string[] = [];
  // Claude Code's own override variable.
  if (process.env.CLAUDE_CODE_GIT_BASH_PATH) out.push(process.env.CLAUDE_CODE_GIT_BASH_PATH);
  // From git.exe on PATH: <root>\cmd\git.exe -> <root>\bin\bash.exe. Covers non-default installs.
  const git = resolveOnPath('git');
  if (git) {
    // path.win32 so tests can exercise Windows path shapes on Linux/macOS.
    const root = path.win32.dirname(path.win32.dirname(git));
    out.push(path.win32.join(root, 'bin', 'bash.exe'));
    out.push(path.win32.join(root, 'usr', 'bin', 'bash.exe'));
  }
  out.push('C:/Program Files/Git/bin/bash.exe', 'C:/Program Files (x86)/Git/bin/bash.exe');
  // NEVER System32\bash.exe: that is WSL, which runs inside a Linux VM where every
  // Windows path is wrong.
  const onPath = resolveOnPath('bash');
  if (onPath && !/[\\/]system32[\\/]/i.test(onPath)) out.push(onPath);
  return out;
}

/** Returns null (not the bare name) so callers can tell "found" from "guessing". */
function resolveOnPath(cmd: string): string | null {
  try {
    // Static import: require() escapes module mocking.
    return (which as any).sync(cmd, { nothrow: true }) || null;
  } catch {
    return null;
  }
}

/** Windows: Git Bash when present, else PowerShell; the tool DESCRIPTION says which. */
export function detectShell(): ShellInfo {
  // iPhone: no program can start, so commands run in the app's built-in shell. The label must
  // start with "bash" (cwd tracking keys on it); `-c` keeps the command as the LAST argument,
  // where spawnDetached looks for it.
  if (!canRunPrograms()) return { cmd: 'built-in', args: ['-c'], label: 'bash (built-in)' };
  if (process.platform !== 'win32') return { cmd: '/bin/bash', args: ['-c'], label: 'bash' };
  const gitBash = gitBashCandidates().find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  if (gitBash) return { cmd: gitBash, args: ['-c'], label: 'bash (Git Bash)' };
  // Loud: PowerShell means no cwd persistence and a poor fit for bash-shaped commands.
  console.warn(
    '[harness/bash] Git Bash not found — falling back to PowerShell. ' +
      '`cd` will NOT persist between calls. Install Git for Windows, or set ' +
      'CLAUDE_CODE_GIT_BASH_PATH to your bash.exe.',
  );
  return { cmd: 'powershell.exe', args: ['-NoProfile', '-Command'], label: 'PowerShell' };
}

// Resolved on first USE, not at import: first-run installs git AFTER the app starts, and
// an early answer pins a new Windows user to PowerShell for the whole session.
let cachedShell: ShellInfo | null = null;
export function getShell(): ShellInfo {
  if (!cachedShell) cachedShell = detectShell();
  return cachedShell;
}
/** Test-only: drop the memo so a test can re-detect under a different platform. */
export function resetShellCache(): void {
  cachedShell = null;
}

// Which sudo sentence the description shows comes from `admin-capability.ts`, settled before
// any session is created. This file only states the outcome.

/** Only bash shells get cwd tracking; the PowerShell fallback stays stateless (and the
 *  description says so). */
function tracksCwdFor(s: ShellInfo): boolean {
  return s.label.startsWith('bash');
}

/** Wraps the command so the shell prints its final $PWD without clobbering the exit code.
 *  Newline-separated, so a trailing `&`, `#` comment or heredoc is not a syntax error.
 *  `captureEnv`: also dumps exported vars to a temp file announced via ENV_SENTINEL.
 *  - `mktemp` runs INSIDE bash: a Node-made Windows path would not survive Git Bash.
 *  - NUL-delimited via printf: values may hold newlines, and macOS `env` has no `-0`. */
function withCwdProbe(command: string, captureEnv: boolean): string {
  // `cygpath -w` when present: Git Bash's /tmp is a virtual mount Node cannot open by that
  // name. Elsewhere the `||` keeps the raw path.
  const envPart = captureEnv
    ? `__yc_envfile=$(mktemp 2>/dev/null || printf '/tmp/yc-env-%s' "$$")\n` +
      `{ for __yc_v in $(compgen -e); do printf '%s=%s\\0' "$__yc_v" "\${!__yc_v}"; done; } > "$__yc_envfile" 2>/dev/null\n` +
      `printf '\\n${ENV_SENTINEL}%s\\n' "$(cygpath -w "$__yc_envfile" 2>/dev/null || printf '%s' "$__yc_envfile")"\n`
    : '';
  // The TRAILING newline is load-bearing: a `cmd &` writer can flush after the sentinel and
  // would otherwise glue onto the path. `pwd -W` gives a Windows-style path under Git Bash
  // (/c/Users would resolve wrongly); elsewhere `|| pwd` takes over.
  return `${command}\n__yc_rc=$?\nprintf '\\n${CWD_SENTINEL}%s\\n' "$(pwd -W 2>/dev/null || pwd)"\n${envPart}exit $__yc_rc`;
}

/** Splits the sentinel off the output. cwd is null when the command ended before printing it. */
function extractCwd(out: string): { text: string; cwd: string | null } {
  const at = out.lastIndexOf(`\n${CWD_SENTINEL}`);
  if (at === -1) return { text: out, cwd: null };
  const after = out.slice(at + 1 + CWD_SENTINEL.length);
  const nl = after.indexOf('\n');
  const reported = (nl === -1 ? after : after.slice(0, nl)).trim();
  const rest = nl === -1 ? '' : after.slice(nl + 1);
  return { text: out.slice(0, at) + rest, cwd: reported || null };
}

/** Canonical form, so two spellings of one directory compare equal. .native FIRST: only it
 *  expands Windows 8.3 short names. */
function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    /* not on disk (yet) — fall back */
  }
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** The reported cwd in the SPELLING the model was given (`pwd` prints the physical path),
 *  or null when it is not inside `root`.
 *
 *  The containment check MUST run before the rebase: path.join would pull a `..` path back
 *  inside the root and silently disable the scope guard. */
export function rebaseReportedCwd(root: string, reported: string): string | null {
  const realRoot = realPath(root);
  const realReported = realPath(reported);
  if (realReported !== realRoot && !realReported.startsWith(realRoot + path.sep)) return null;
  const rel = path.relative(realRoot, realReported);
  return rel ? path.join(root, rel) : root;
}

/** Like extractCwd for the env file's marker. MUST run BEFORE extractCwd: it is printed last. */
function extractEnvFile(out: string): { text: string; envFile: string | null } {
  const at = out.lastIndexOf(`\n${ENV_SENTINEL}`);
  if (at === -1) return { text: out, envFile: null };
  const after = out.slice(at + 1 + ENV_SENTINEL.length);
  const nl = after.indexOf('\n');
  const filePath = (nl === -1 ? after : after.slice(0, nl)).trim();
  const rest = nl === -1 ? '' : after.slice(nl + 1);
  return { text: out.slice(0, at) + rest, envFile: filePath || null };
}

/** Parses the NUL-delimited dump. Malformed entries are skipped, not guessed at. */
function parseEnvDump(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const eq = entry.indexOf('=');
    if (eq === -1) continue;
    out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

/** Only vars NEW or CHANGED against `baseline` (the env this child was spawned with) carry
 *  over. Security: an ambient credential inherited from process.env is unchanged, so it never
 *  reaches `shellEnv`. Persisted vars the command unset are dropped. */
function diffPersistableEnv(
  dump: Record<string, string>,
  baseline: Record<string, string | undefined>,
  prevPersisted: Record<string, string>,
): Record<string, string> {
  const next: Record<string, string> = { ...prevPersisted };
  for (const [name, value] of Object.entries(dump)) {
    if (ENV_PERSIST_DENYLIST.has(name)) continue;
    if (baseline[name] !== value) next[name] = value;
  }
  for (const name of Object.keys(prevPersisted)) {
    if (!(name in dump)) delete next[name];
  }
  return next;
}

/** Best-effort regex for "this export/source will be gone next call"; it under-warns rather
 *  than fire on correct usage.
 *  - `export FOO=` warns only if FOO is never referenced in the same call.
 *  - `source x` / `. x` warns only as the LAST statement. `./x` is not a source. */
function unpersistedEnvCulprits(command: string): string[] {
  const culprits: string[] = [];
  const exportRe = /\bexport\s+([A-Za-z_][A-Za-z0-9_]*)=/g;
  let m: RegExpExecArray | null;
  // Collected once: rescanning the command per name takes seconds with thousands of exports.
  const used = new Set([...command.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((found) => found[1]));
  while ((m = exportRe.exec(command))) {
    const name = m[1];
    if (!used.has(name)) culprits.push(`export ${name}`);
  }
  const statements = command
    .split(/\n|;|&&|\|\|/)
    .map((s) => s.trim())
    .filter(Boolean);
  const last = statements[statements.length - 1];
  if (last && /^(?:source|\.)\s+\S/.test(last)) {
    culprits.push(last.length > 60 ? `${last.slice(0, 57)}...` : last);
  }
  return culprits;
}

/** Built per read so it names the lazily resolved shell (getShell). */
function bashDescription(): string {
  const s = getShell();
  return (
    `Run a shell command (${s.label} on this machine). ` +
    (tracksCwdFor(s)
      ? 'The working directory PERSISTS between calls: a `cd` carries to your next Bash call. ' +
        'Changing directory outside the workspace root is reverted (you get a reset notice). ' +
        // Its own labeled sentence: models miss this when it is buried.
        'ASYMMETRY: only the working directory persists. Environment variables, aliases, ' +
        'and shell functions do NOT carry to your next call (e.g. `export FOO=bar` here is ' +
        (canRunPrograms()
          ? 'gone by your next call, unless you pass `persistent_env: true` to carry exported ' +
            'vars — not aliases/functions — forward) — every call is a fresh shell that inherits '
          // iPhone refuses persistent_env, so the description must not offer it.
          : 'gone by your next call — put the export and the command that needs it in one call) — ' +
            'every call is a fresh shell that inherits ') +
        'your `cd` and nothing else. ' +
        'Note that the other tools (Read/Edit/Write/Glob/Grep) resolve relative paths from the ' +
        'workspace root, NOT from this shell directory — prefer absolute paths with them. '
      : 'Each call starts fresh in the workspace directory — `cd` does NOT carry to the next call, ' +
        'so use absolute paths or chain with `cd X && ...` in one command. Environment variables ' +
        'never carry over either. ') +
    // Plain `bash -c`, so the LAST command decides the exit code; models report this as a bug.
    'No `set -e`: a multi-command chain (`a; b; c`) reports the LAST command\'s exit code, ' +
    'so an earlier failure in the middle can be silently absorbed — use `&&` between commands, ' +
    'or check intermediate results yourself, when that matters. ' +
    // Small visible slice; the full output is saved to disk on overflow. Name BOTH caps: the
    // line cap usually fires first, and a model told only about chars reads a cut result as whole.
    'Output over ~4,000 chars OR ~100 lines shows only the first and last ~50 lines — ' +
    'whichever cap trips first, so a 120-line result is truncated even when it is short ' +
    '(both caps shrink for a small context window). ' +
    'The FULL output is then always saved to a file, with its path in the result — Read ' +
    'that file rather than guessing from the truncated preview; do not just re-run the ' +
    'same command hoping for more. ' +
    // Never advise `cmd | tail`: with no pipefail it reports tail's exit 0 and hides failures.
    'If you must re-run it, redirect to a file and print the exit code ' +
    `(\`cmd > out.txt 2>&1; echo exit=${tracksCwdFor(s) ? '$?' : '$LASTEXITCODE'}\`) — ` +
    'there is no `pipefail`, so `cmd | tail` reports tail\'s exit 0 and hides a failure. ' +
    // Dedicated tools are asked for so reads and edits stay reviewable (and Edit requires a Read).
    'Prefer the dedicated tools for files — Read (not cat/head/tail), Grep (not grep/rg), ' +
    'Glob (not find/ls), Edit (not sed/awk) — they are reviewable and permission-aware, ' +
    'and Edit only accepts files seen via Read. ' +
    // A time limit hands the command to the background; only a leading `sleep` times out.
    'Long commands: pass `run_in_background: true` to start a command and return at once with a ' +
    'shell id — for servers, long builds, anything over a couple of minutes. You are told when it ' +
    'finishes; BashOutput reads its new output (or lists your background commands); KillShell stops it. ' +
    'A foreground command still running at its timeout (default 2 minutes, max 10 via `timeout`) is ' +
    'handed off to the background the same way instead of being killed — except a leading `sleep`, ' +
    'which simply times out. Only a foreground command changes your working directory; a background ' +
    'or handed-off command never changes it and never carries `persistent_env`. ' +
    // A prompting command sits until hand-off and is never answered.
    'A command that might prompt for input hangs: pass its non-interactive flag ' +
    '(`-y`, `--yes`, `--non-interactive`, or the tool\'s equivalent) whenever a command could ask a question. ' +
    // What the model is told about sudo on THIS machine comes from the settled AdminCapability.
    // It changes only the model's expectations, never behavior.
    ADMIN_WORK_GUIDANCE + ' ' +
    // iPhone has no sudo; describe the built-in shell instead.
    (canRunPrograms()
      ? adminSudoSentence() + '`doas`, `su`, `pkexec`, and `run0` are refused; use `sudo` instead.'
      : IPHONE_SHELL_PARAGRAPH)
  );
}

/** iPhone only. Every claim is checked by ios/runtime/shell/conformance.json in the simulator job. */
export const IPHONE_SHELL_PARAGRAPH =
  'THIS SHELL IS BUILT INTO THE APP, not a computer\'s: it runs inside YouCoded on an iPhone. It has about 80 common ' +
  'commands (ls, cat, grep, sed, awk, jq, find, sort, tar, zip, unzip, diff, curl and more) with GNU-style flags, and a built-in ' +
  '`git` (clone, commit, diff, log, branch, merge, push). `curl` and `git` can reach the internet. ' +
  // Name the network commands: a model otherwise tries `arp -a`, finds nothing and gives up.
  'Network: `netscan` lists the devices on the home Wi-Fi with names and kinds (`arp -a` and `ip neigh` run it too), ' +
  'plus `ping`, `nslookup`/`dig`, `ifconfig` and `nc -z HOST PORT`. It sees only the app\'s ' +
  'Documents folder (your home) and a temp folder. `node FILE` and `node -e CODE` run JavaScript (Node\'s built-in ' +
  'modules only). `python FILE` and `python -c CODE` run Python: it sees only the current folder, and imports ' +
  'numpy, pandas and most plain-Python packages by fetching them (no pip). There is no npm, sudo, compiler or installer, ' +
  'and nothing can be installed: do not ask the person to run commands for you. Output arrives all at once when the ' +
  'command finishes. Searching a big folder is faster with the Grep tool than with grep here.';

function adminSudoSentence(): string {
  const capability = getSettledAdminCapability();
  if (capability === 'card') {
    return '`sudo` works: the user types their admin password in a card inside the app itself, never in this ' +
      'output — do not pass a password, `-S`, or `-A`, and do not set `SUDO_ASKPASS` yourself. ';
  }
  if (capability === 'windows') {
    return '`sudo`, if enabled on this PC, opens Windows\' own permission window for the user; it never asks ' +
      'for a password here. ';
  }
  return '`sudo` only works here when the command needs no password (NOPASSWD) — this computer can\'t show ' +
    'a password card, so a `sudo` that asks for one will fail or hang with no further explanation. ';
}

// Spill paths live in ./spill-paths so guards.ts can recognize one without importing this file.

export const BashTool = defineTool({
  name: 'Bash',
  // Placeholder: the getter installed below resolves the shell on first read.
  description: '',
  // For small local models. A static string: it names no shell.
  shortDescription: 'Run a shell command and return its output. ' + ADMIN_WORK_GUIDANCE,
  inputSchema: z.object({
    command: z.string(),
    timeout: z.number().int().optional().describe('Timeout in milliseconds'),
    description: z.string().optional().describe('One line: what this command does'),
    // Off by default: each call normally starts with a fresh environment.
    persistent_env: z
      .boolean()
      .optional()
      .describe('Carry this call\'s exported env vars (not aliases/functions) to your next Bash call. Default off.'),
    // Returns at once with a shell id.
    run_in_background: z
      .boolean()
      .optional()
      .describe('Start the command and return at once with a shell id; you are told when it finishes. For servers, long builds, anything over a couple of minutes.'),
  }).strict(), // .strict(): an unknown parameter is an error the model can fix, never silently dropped
  caps: { maxChars: 30_000, fitsWindow: true },
  // For the rare case the 30k pipeline cap fires though `truncated` is false (a very long
  // workspace path). No pipe advice: it hides exit codes.
  moreHint: 'Read the saved full-output file; if you must re-run, redirect to a file and print the exit code (cmd > out.txt 2>&1; echo exit=$?)',
  permissionSubject: (a) => a.command,
  async execute(args, ctx) {
    // 0 or negative would fire the timer at once; use the default.
    const timeout = Math.min(
      args.timeout !== undefined && args.timeout > 0 ? args.timeout : DEFAULT_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    );
    // A tracked dir can be deleted under us; fall back to the root rather than hit ENOENT.
    const tracked = ctx.shellCwd;
    const startCwd =
      tracked && tracked !== ctx.cwd && fs.existsSync(tracked) && fs.statSync(tracked).isDirectory() ? tracked : ctx.cwd;
    // No probe after a trailing `\`, `&&`, `||` or `|`: it would swallow the probe's first
    // line and a FAILED command would exit 0.
    const shell = getShell();
    const probe = tracksCwdFor(shell) && !/(\\|&&|\|\||\|)\s*$/.test(args.command);
    // `captureEnv`, not the request flag, also gates the warning below, so an unhonoured
    // request still gets "won't persist".
    const captureEnv = probe && args.persistent_env === true;
    // iPhone: the built-in shell cannot do this; refuse before anything runs.
    if (!canRunPrograms() && args.persistent_env) {
      return { text: 'Bash rejected: persistent_env is not available on this iPhone (the built-in shell cannot carry variables between calls). Put the export and the command that needs it in one call.', isError: true };
    }
    // Also the diff baseline in finish(): only changes FROM this are persisted.
    const shellEnvIn = ctx.shellEnv ?? {};
    const spawnEnv: NodeJS.ProcessEnv = { ...process.env, ...shellEnvIn, NO_COLOR: '1', FORCE_COLOR: '0' };
    // ELECTRON_RUN_AS_NODE would turn any Electron app the command starts into plain node.
    // NODE_OPTIONS / NODE_REPL_EXTERNAL_MODULE are the user's own settings and are KEPT.
    delete spawnEnv.ELECTRON_RUN_AS_NODE;
    scrubAppOnlyEnv(spawnEnv); // WHY: super-host-only settings (APPIMAGE, YOUCODED_SUPERHOST_*, YOUCODED_USER_DATA) are not the person's shell's business (child-env.ts)
    // Must be '' not deleted: under coverage, Node re-adds this variable when it is absent.
    spawnEnv.NODE_V8_COVERAGE = '';
    // Applied AFTER shellEnvIn so a persisted value can never point askpass elsewhere. A command
    // may override them for itself; then the app is just never asked. Ambient values are
    // removed: a parent session's helper is not this call's password channel.
    delete spawnEnv.SUDO_ASKPASS;
    delete spawnEnv.YOUCODED_ASKPASS_SOCKET;
    delete spawnEnv.YOUCODED_ASKPASS_RUNTIME;
    if (ctx.adminPasswordEnv) Object.assign(spawnEnv, ctx.adminPasswordEnv);
    // Every "nothing was spawned" return must wipe a held up-front password.
    const wipeAdminUpfront = () => ctx.adminPasswordService?.wipeUpfront(ctx.toolCallId ?? 'unknown');
    // Depends only on the command text, so computed up front.
    const envCulprits = captureEnv ? [] : unpersistedEnvCulprits(args.command);
    const envNotice = envCulprits.length
      ? `\nNote: ${envCulprits.join(', ')} won't persist to your next Bash call (env resets each call) — ${canRunPrograms() ? 'pass persistent_env: true to carry it forward, or use it' : 'use it'} in this same command.`
      : '';
    // Explicit background start: no cwd probe or env capture; the registry closes stdin.
    if (args.run_in_background) {
      if (args.persistent_env) {
        wipeAdminUpfront();
        return { text: 'Bash rejected: persistent_env cannot be combined with run_in_background — a background command never reports its environment back. Drop one of the two.', isError: true };
      }
      if (!ctx.shells) {
        wipeAdminUpfront();
        return { text: 'Bash rejected: background execution is not available in this session.', isError: true };
      }
      const started = ctx.shells.start({
        toolUseId: ctx.toolCallId ?? 'unknown', command: args.command, description: args.description, cwd: startCwd,
        shellCmd: shell.cmd, shellArgs: shell.args, env: spawnEnv,
      });
      if (!started.ok) {
        wipeAdminUpfront(); // nothing was spawned — ShellRegistry never got a chance to
        if (started.reason === 'cap') {
          return { text: `${MAX_EXPLICIT_RUNNING} background commands are already running (${started.running.join(', ')}). Stop one with KillShell before starting another.`, isError: true };
        }
        return { text: `Failed to start shell: ${started.detail} (shell=${shell.cmd}; cwd=${startCwd})`, isError: true };
      }
      // Started: the registry now holds the up-front password until this run exits.
      return {
        text: `Started in the background (shell id ${started.run.shellId}). You'll be told when it finishes. BashOutput reads new output (or lists runs); KillShell stops it. Running now: ${started.runningExplicit} of ${MAX_EXPLICIT_RUNNING}.`,
      };
    }

    // A copy of what the command names for deletion, taken before it runs. A background command is left
    // out: nothing says when its files go, so nothing could be listed.
    const versions = ctx.services?.fileVersions;
    const doomed = versions?.recordDeleted ? namedDeleteTargets(args.command, { cwd: startCwd, home: os.homedir() }) : [];
    const safety = doomed.length > 0
      ? await copyBeforeDelete(doomed, async (file, bytes) => (await versions!.keep(file, bytes, ctx.sessionId, 'deleted')) === true)
      : null;
    if (safety && ctx.signal.aborted) {
      wipeAdminUpfront(); // nothing was spawned
      return { text: 'Stopped before the command ran.', isError: true };
    }

    const ran = new Promise<ToolResultPayload>((resolve) => {
      // spawn() throws SYNCHRONOUSLY on a non-directory path prefix, before 'error' can attach.
      // Real start time, for the hand-off's "still running after N".
      const startedAt = Date.now();
      let child;
      try {
        // Own process GROUP, so an interrupt reaches everything the command started.
        child = spawnDetached(shell.cmd, [...shell.args, probe ? withCwdProbe(args.command, captureEnv) : args.command], {
          cwd: startCwd,
          // spawnEnv asks tools for plain output, keeping byte counts honest.
          env: spawnEnv,
          // No input: with a pipe, `rg word` or `cat` waits on it until the time limit and then "finds nothing".
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e: any) {
        wipeAdminUpfront(); // nothing was spawned
        resolve({ text: `Failed to start shell: ${e?.message ?? e} (shell=${shell.cmd}; cwd=${startCwd})`, isError: true });
        return;
      }
      // A hand-off re-registers this pid through ctx.shells.adopt() and removes the listeners
      // below; a FAILED adopt keeps them, so the kill that follows unregisters normally.
      if (ctx.runningCalls && child.pid) {
        void ctx.runningCalls.registerPid(child.pid, { sessionId: ctx.sessionId, toolCallId: ctx.toolCallId ?? 'unknown' });
      }
      // Bounded head + rolling tail + an unconditional byte counter, so the reported total is
      // true. The two buffers are independent: the tail is fed even while the head fills,
      // because the LINE budget can truncate output that fits under the char cap.
      // The visible slice follows the model's context window; floors keep a small model's readable.
      const scale = ctx.outputScale ?? 1;
      const HEAD_CHARS_TARGET = Math.max(1_000, Math.round(2_000 * scale));
      const HEAD_LINES_TARGET = Math.max(30, Math.round(50 * scale));
      const TAIL_CHARS_TARGET = HEAD_CHARS_TARGET;
      const TAIL_LINES_TARGET = HEAD_LINES_TARGET;
      // Twice the visible target, so a line-aware trim always has real lines to choose from and an
      // output under both targets is held whole.
      const HEAD_RETAIN_CHARS = HEAD_CHARS_TARGET * 2;
      const TAIL_RETAIN_CHARS = TAIL_CHARS_TARGET * 2;
      let headBuf = '';
      let tailBuf = '';
      let totalChars = 0;
      let totalNewlines = 0;
      // Separate 4KB tail for the cwd sentinel, so huge output cannot push it out.
      let probeTail = '';
      // Full-output spill, started the MOMENT headBuf fills: later, the middle is already gone.
      let spillStream: fs.WriteStream | null = null;
      let spillPath: string | null = null;
      let spillError: string | null = null;
      const startSpill = () => {
        try {
          const dir = spillDirFor(ctx.sessionId);
          fs.mkdirSync(dir, { recursive: true });
          sweepOldSpillFilesOnce();
          spillPath = path.join(dir, `bash-${Date.now()}-${randomUUID()}.txt`);
          spillStream = fs.createWriteStream(spillPath);
          spillStream.on('error', (e) => {
            spillError = e.message;
          });
          // Backfill: headBuf is still gap-free at this instant.
          spillStream.write(stripAnsi(headBuf));
        } catch (e: any) {
          spillError = e?.message ?? String(e);
          spillStream = null;
          spillPath = null;
        }
      };
      const cap = (s: string) => {
        totalChars += s.length;
        for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) totalNewlines++;
        if (headBuf.length < HEAD_RETAIN_CHARS) {
          const room = HEAD_RETAIN_CHARS - headBuf.length;
          if (s.length <= room) {
            headBuf += s;
          } else {
            headBuf += s.slice(0, room);
            // headBuf just filled: the last moment the whole output is still in memory.
            if (!spillStream && !spillError) startSpill();
            // Capped, so a runaway command cannot fill the disk.
            if (spillStream) writeSpillCapped(spillStream, stripAnsi(s.slice(room)));
          }
        } else {
          if (!spillStream && !spillError) startSpill();
          if (spillStream) writeSpillCapped(spillStream, stripAnsi(s));
        }
        tailBuf = (tailBuf + s).slice(-TAIL_RETAIN_CHARS);
        if (probe) probeTail = (probeTail + s).slice(-4096);
      };
      const onStdout = (d: string) => cap(d);
      const onStderr = (d: string) => cap(d);
      // setEncoding, not String(chunk): a multi-byte character split across chunks would
      // become replacement marks.
      child.stdout!.setEncoding('utf8');
      child.stderr!.setEncoding('utf8');
      child.stdout!.on('data', onStdout);
      child.stderr!.on('data', onStderr);
      let done = false;
      let leftoverTimer: NodeJS.Timeout | undefined;
      /** Set once the registry adopts this process on timeout. */
      let handedOffTo: string | null = null;
      // A timeout reports exit 124, a typed flag and prose.
      const finish = (prefix: string, isError: boolean, code?: number | null, timedOut?: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(leftoverTimer);
        ctx.signal.removeEventListener('abort', onAbort);

        const totalLines = totalNewlines + 1;
        // Arithmetic, not a heuristic: past head+tail budgets, something is elided.
        const truncated = totalChars > HEAD_CHARS_TARGET + TAIL_CHARS_TARGET || totalLines > HEAD_LINES_TARGET + TAIL_LINES_TARGET;

        let notice = '';
        // Probe sentinel bytes are subtracted from the reported total.
        let sentinelOverhead = 0;
        /** The same, in lines. */
        let sentinelLineOverhead = 0;
        let reportedCwd: string | null = null;
        let resetTo: string | null = null;

        // A handed-off command is still running: do not apply its cwd or env (strip the
        // sentinels for display only). The timer can fire just as the command finishes.
        if (probe && handedOffTo) {
          headBuf = stripSentinelLines(headBuf);
          tailBuf = stripSentinelLines(tailBuf);
        } else if (probe) {
          // The sentinel is printed last: tailBuf when truncated, else headBuf (which then holds
          // everything).
          const sentinelSource = truncated ? tailBuf : headBuf;
          // Env sentinel is nearer the tail, so extract it first.
          let working = sentinelSource;
          let envFileFromStream: string | null = null;
          if (captureEnv) {
            const envParsed = extractEnvFile(working);
            working = envParsed.text;
            envFileFromStream = envParsed.envFile;
          }
          const parsed = extractCwd(working);
          sentinelOverhead = sentinelSource.length - parsed.text.length;
          // Sentinel lines are plumbing too.
          sentinelLineOverhead = countNewlines(sentinelSource) - countNewlines(parsed.text);
          if (truncated) tailBuf = parsed.text;
          else headBuf = parsed.text;
          const reported = parsed.cwd ?? extractCwd(probeTail).cwd;
          const envFilePath = captureEnv ? envFileFromStream ?? extractEnvFile(probeTail).envFile : null;
          if (reported) {
            // Rebase FIRST, compare after, so only a real `cd` registers, not another spelling.
            const rebased = rebaseReportedCwd(ctx.cwd, reported);
            if (rebased === null) {
              // Scope guard: the session may not wander outside the workspace, and the model is
              // TOLD. The notice shows the raw path: an outside path has no relative spelling.
              ctx.setShellCwd?.(ctx.cwd);
              resetTo = ctx.cwd;
              notice = `\nShell cwd was reset to ${ctx.cwd} (${reported} is outside the workspace).`;
            } else if (rebased !== startCwd) {
              reportedCwd = rebased;
              ctx.setShellCwd?.(reportedCwd);
            }
          }
          // Read the env dump from its file, not the output stream. Delete it at once: it holds
          // the full environment.
          if (captureEnv && envFilePath) {
            try {
              const dump = parseEnvDump(fs.readFileSync(envFilePath, 'utf8'));
              ctx.setShellEnv?.(diffPersistableEnv(dump, spawnEnv, shellEnvIn));
            } catch {
              // Unreadable: nothing new persists; not worth failing the command.
            } finally {
              try {
                fs.unlinkSync(envFilePath);
              } catch {
                /* best-effort cleanup */
              }
            }
          }
        }

        const trueTotal = totalChars - sentinelOverhead;
        // The only line total reported below: minus sentinel lines and the trailing-newline
        // overcount. Reporting only; `truncated` uses the raw counts.
        const trailingBlank = (truncated ? tailBuf : headBuf).endsWith('\n') ? 1 : 0;
        const trueLines = Math.max(1, totalLines - sentinelLineOverhead - trailingBlank);
        let body: string;
        // Measured before ANSI stripping, the same currency as `totalChars`.
        let preAnsiShown: number;
        // Truncation trips on chars OR lines, so report both.
        let shownLines: number;
        let outputPath: string | undefined;
        let moreHintText: string | undefined;

        if (truncated) {
          const headResult = takeHeadLines(headBuf, HEAD_CHARS_TARGET, HEAD_LINES_TARGET);
          const tailResult = takeTailLines(tailBuf, TAIL_CHARS_TARGET, TAIL_LINES_TARGET);
          preAnsiShown = headResult.chars + tailResult.chars;
          shownLines = headResult.lines + tailResult.lines;
          const elidedLines = Math.max(0, trueLines - headResult.lines - tailResult.lines);
          body = `${stripAnsi(headResult.text)}\n[...]\n${stripAnsi(tailResult.text)}`;

          if (spillPath && (spillStream || handedOffTo)) {
            outputPath = spillPath;
          } else if (!spillError) {
            // The LINE budget alone tripped, so the stream never started; headBuf/tailBuf are
            // complete here.
            try {
              const dir = spillDirFor(ctx.sessionId);
              fs.mkdirSync(dir, { recursive: true });
              sweepOldSpillFilesOnce();
              const p = path.join(dir, `bash-${Date.now()}-${randomUUID()}.txt`);
              fs.writeFileSync(p, stripAnsi(tailBuf));
              outputPath = p;
            } catch (e: any) {
              spillError = e?.message ?? String(e);
            }
          }

          // Never claim a save that failed: name the path, or say why there is none.
          const linesPart = `${elidedLines} line${elidedLines === 1 ? '' : 's'} elided`;
          // No pipe advice: it hides the real exit code.
          moreHintText = outputPath
            ? `${linesPart} — full output saved to ${outputPath}. Read that file (e.g. with the Read tool); if you must re-run, redirect to a file and print the exit code (cmd > out.txt 2>&1; echo exit=$?) rather than piping through tail.`
            : `${linesPart} — full output could NOT be saved to disk (${spillError ?? 'unknown error'}); re-run redirected to a file (cmd > out.txt 2>&1; echo exit=$?) and Read that file instead.`;
        } else {
          preAnsiShown = headBuf.length;
          shownLines = totalLines;
          body = stripAnsi(headBuf);
          // Nothing was elided, so there is no spill file.
        }

        // ONE metadata line, always. The cwd matters: the file tools resolve from the workspace
        // root, Bash from its own persistent cwd.
        const effectiveCwd = resetTo ?? reportedCwd ?? startCwd;
        // A handed-off call has no exit yet: name the growing log instead.
        const meta = [`cwd: ${effectiveCwd}`, handedOffTo ? `still running in the background · log: ${spillPath}` : `exit ${code ?? '?'}`];
        // "chars" (UTF-16 units), not bytes. Lines are mentioned only when LINES caused the trim:
        // one huge line would read "showing 0 lines".
        if (truncated) {
          const lineCapped = totalLines > HEAD_LINES_TARGET + TAIL_LINES_TARGET;
          meta.push(lineCapped
            ? `${trueTotal} chars / ${trueLines} lines output, showing ${preAnsiShown} chars / ${shownLines} lines`
            : `${trueTotal} chars output, showing ${preAnsiShown}`);
        }
        // A silent command must still say "(no output)", not start with a blank line.
        const combined = `${prefix}${body}`.trim() || '(no output)';
        // A `cd` several calls ago can make a plain relative path miss with no clue why. Fires
        // only on a real non-zero exit whose stderr names a missing path in the coreutils shape
        // AND that path exists under the workspace root.
        let shellCwdMiss = '';
        if (code != null && code !== 0 && !timedOut) {
          const missingPathLine = /^[\w./-]+: ([^\n:]+): No such file or directory$/m.exec(combined);
          if (missingPathLine) {
            shellCwdMiss = workspaceRootMissHint(missingPathLine[1], startCwd, ctx, (p) => fs.existsSync(p));
          }
        }
        // The cwd-reset notice LEADS: it changes how everything below reads.
        const leadNotice = notice ? notice.replace(/^\n/, '') + '\n\n' : '';
        // A refused password request must be said in the result; the card matches this line.
        const refusedReason = ctx.adminPasswordService?.takeRefusal?.(ctx.toolCallId ?? 'unknown');
        const refusedNote = refusedReason ? `\n${adminRefusedModelLine(refusedReason)}` : '';
        const text = (leadNotice + combined + shellCwdMiss + envNotice + refusedNote).trim() + `\n[${meta.join(' · ')}]`;
        const payload: ToolResultPayload & { truncated: boolean; outputPath?: string; timedOut: boolean; handedOffTo?: string } = {
          text,
          isError,
          truncated,
          outputPath,
          timedOut: !!timedOut,
          ...(handedOffTo ? { handedOffTo } : {}),
          bounds: truncated
            ? {
                shown: preAnsiShown,
                total: trueTotal,
                unit: 'chars' as const,
                moreHint: moreHintText!,
              }
            : undefined,
        };
        // Flush before resolving so the model can Read the path at once. After a hand-off the
        // REGISTRY owns the stream; ending it here would truncate a live log.
        if (spillStream && !handedOffTo && !(spillStream as fs.WriteStream).destroyed) {
          (spillStream as fs.WriteStream).end(() => resolve(payload));
        } else {
          resolve(payload);
        }
      };
      const timer = setTimeout(() => {
        // The time limit means HAND OFF, not kill: the same process is adopted. It is still
        // killed when there is no registry, or for a leading `sleep`.
        if (done) return; // A close/abort that won the deadline retains its result.
        if (!ctx.shells || LEADING_SLEEP.test(args.command)) {
          killTree(child, { graceMs: 0 });
          finish(
            `Command timed out after ${timeout}ms. The process was force-killed (SIGKILL) — if it was mid-write to a file, that write may be incomplete.\n`,
            true,
            124,
            true,
          );
          return;
        }
        // adopt() can throw before ownership transfers: keep our listeners until it succeeds,
        // then remove only OURS.
        let run;
        try {
          run = ctx.shells.adopt({
            toolUseId: ctx.toolCallId ?? 'unknown', command: args.command, description: args.description, cwd: startCwd, child, startedAt,
            seedLog: spillStream ? null : headBuf,
            recent: tailBuf, logPath: spillPath, logStream: spillStream, captureEnv,
          });
        } catch (e: any) {
          // A failed handoff must neither hang the promise nor leave an untracked command.
          if (child.exitCode === null && child.signalCode === null) killTree(child, { graceMs: 0 });
          finish(`Failed to hand off background command: ${e?.message ?? e}. Cleanup was attempted; process exit was not confirmed.\n`, true);
          return;
        }
        child.stdout!.off('data', onStdout);
        child.stderr!.off('data', onStderr);
        child.off('close', onClose);
        child.off('error', onError);
        child.off('exit', onExit);
        clearTimeout(leftoverTimer);
        if (done) {
          // An abort settled during adoption: the registry owns the run, so stop it there.
          void ctx.shells.kill(run.shellId, 'user').catch(() => {});
          return;
        }
        handedOffTo = run.shellId;
        spillPath = run.logPath;
        finish(
          // Real elapsed, not the configured limit.
          `Still running after ${formatElapsed(Date.now() - startedAt)} — handed off to the background (shell id ${run.shellId}). You'll be told when it finishes. Output so far:\n`,
          false,
          undefined,
          false,
        );
      }, timeout);
      // Interrupt resolves NOW: on Windows a surviving grandchild holds the pipe open and
      // 'close' never fires.
      const onAbort = () => {
        // Kill the family; the SIGTERM→SIGKILL escalation runs after we return.
        killTree(child);
        finish('Canceled: the user interrupted this operation.\n', true);
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      // An already-aborted signal does not replay.
      if (ctx.signal.aborted) onAbort();
      // Removed by the hand-off once adopt() succeeds, so this cleanup never runs twice.
      const onCallExit = () => {
        if (ctx.runningCalls && child.pid) {
          ctx.runningCalls.unregister(child.pid);
          forgetOnCallExit(ctx.runningCalls, ctx.toolCallId ?? 'unknown');
        }
        wipeAdminUpfront();
        // A foreground command registers no ShellRun, so this is its only clear.
        ctx.shells?.clearAccepted(ctx.toolCallId ?? 'unknown');
      };
      // Name the shell and cwd used, not just `spawn <cmd> <CODE>`.
      const onError = (err: Error) => {
        onCallExit();
        finish(`Failed to start shell: ${err.message} (shell=${shell.cmd}; cwd=${startCwd})\n`, true);
      };
      child.on('error', onError);
      // No exit-code prefix: the metadata line states `exit N`.
      const onClose = (code: number | null) => {
        onCallExit();
        finish('', code !== 0, code);
      };
      child.on('close', onClose);
      // `server &`: the shell exits but what it left holds the output open, so 'close' never comes. Waiting for
      // it looked stuck until the time limit, then called the command finished with the server still running.
      const onExit = (code: number | null) => {
        leftoverTimer = setTimeout(() => {
          if (done) return;
          // Windows has no process groups to follow: there the call just ends.
          const stillRunning = process.platform !== 'win32' && !!child.pid && groupAlive(child.pid);
          // With no registry nothing could stop it later, so keep waiting: the time limit kills the group.
          if (stillRunning && !ctx.shells) return;
          // The output is still held open, so say so even where it cannot be followed (Windows, or a
          // process that left the command's group).
          let note = 'Something this command started may still be running; it cannot be followed or stopped from here.\n';
          if (stillRunning) {
            try {
              const run = ctx.shells!.adopt({
                toolUseId: ctx.toolCallId ?? 'unknown', command: args.command, description: args.description, cwd: startCwd, child, startedAt,
                seedLog: null, recent: tailBuf, logPath: null, logStream: null, captureEnv: false, leftover: true,
              });
              note = `Something this command started is still running in the background (shell id ${run.shellId}). KillShell stops it; you'll be told when it ends. Closing the chat does not stop it.\n`;
            } catch {
              return; // not registered: our listeners stay, and the time limit ends it
            }
          }
          // The command is over either way: a held administrator password must not wait for what it left.
          onCallExit();
          child.stdout!.off('data', onStdout);
          child.stderr!.off('data', onStderr);
          child.off('close', onClose);
          child.off('error', onError);
          // Keep draining, or whatever still holds the pipe blocks on a full buffer.
          child.stdout!.resume();
          child.stderr!.resume();
          finish(note, code !== 0, code);
        }, LEFTOVER_GRACE_MS);
      };
      child.once('exit', onExit);
    });
    if (!safety) return ran;
    const payload = await ran;
    const copies = await safety.settle();
    const listed = copies.deleted.length === 0 || await versions!.recordDeleted!(ctx.cwd, copies.deleted, ctx.sessionId);
    const note = safetyCopyNote(copies, listed);
    if (!note) return payload;
    // Before the bracketed last line, which stays last.
    const at = payload.text.lastIndexOf('\n[');
    return { ...payload, text: at === -1 ? `${payload.text}\n${note}` : `${payload.text.slice(0, at)}\n${note}${payload.text.slice(at)}` };
  },
});

// Installed AFTER defineTool: its spread would evaluate a getter at import and defeat the
// lazy shell detection.
Object.defineProperty(BashTool, 'description', {
  get: bashDescription,
  enumerable: true,
  configurable: true,
});
