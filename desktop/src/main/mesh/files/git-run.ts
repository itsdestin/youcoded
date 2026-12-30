// Mesh project files (design 5.7 "Bounds", threat model G-12 / G-14): the ONE way the mesh carrier runs git.
//
// WHY a runner of its own: the carrier reads history that a paired device wrote. Git will run programs named in
// config (a pager, an external diff, a file-watcher, hooks, a custom ssh), in attributes (merge drivers, filters) and
// in the user's global or system config. Every carrier call therefore:
//   - ignores the user's global and system config and attributes (GIT_CONFIG_GLOBAL / GIT_CONFIG_NOSYSTEM / GIT_ATTR_NOSYSTEM),
//   - neutralises each program-starting key on the command line (command line beats the repository's own config),
//   - never runs gc by itself, never prompts, never uses a pager or editor,
//   - has a wall-clock limit (a stuck git is killed, not waited on),
//   - is ASYNC (the main process has one thread; tests/main-blocking-calls.test.ts).
// `git submodule`, `git lfs` and `git merge` are never called by the carrier (a guard in git-run.test.ts reads this folder).
import os from 'os';
import path from 'path';
import { runProcess } from '../../proc-runner/proc-runner';
import { gitWouldOpenInstallWindow } from '../../git/mac-git-stub';
import { SAFE_GIT_OVERRIDES } from '../../sync-spaces/git-transport';

/**
 * The oldest git that has every option used here (`GIT_CONFIG_GLOBAL`, `rev-list --no-commit-header`); Ubuntu 22.04 ships it.
 * WHY not the version that fixed CVE-2024-32002: that attack needs submodules or links, which no incoming history may hold
 * (inbound.ts, core.symlinks=false), and Linux systems fix it without raising the number, so a number check refused patched gits.
 */
export const MIN_GIT_VERSION: readonly [number, number, number] = [2, 34, 0];

/** Keys that start a program or change how files are read, forced to a harmless value on EVERY carrier call.
 *  A test plants each one in the repository's config and asserts no program starts. */
export const NEUTRALISED_KEYS: readonly string[] = [
  'core.hooksPath', 'core.fsmonitor', 'core.sshCommand', 'protocol.ext.allow', // (from SAFE_GIT_OVERRIDES)
  'core.pager', 'core.editor', 'core.askPass', 'core.attributesFile', 'core.excludesFile',
  'diff.external', 'core.autocrlf', 'core.symlinks', 'gc.auto', 'maintenance.auto',
  'core.fsync', 'core.fsyncMethod', 'transfer.fsckObjects', 'fetch.fsckObjects', 'receive.fsckObjects', 'core.untrackedCache',
];

const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
// "No file" for git. WHY not os.devNull: on Windows it is `\\.\nul`, which Git for Windows cannot open, so every call failed. It translates `/dev/null` itself.
const NO_FILE = '/dev/null';

// WHY a switch here: a phone that cannot start a program (the iPhone) must never reach `spawn('git')`. Every carrier call funnels through CarrierGit.bytes, so one
// check there covers project history, copies and the audit. Process-wide because the carrier is built in six places and the answer belongs to the device, not the call.
// The Mesh service sets it from its `canRunPrograms` option at start and puts it back at stop; the default (true) is today's behaviour.
let programsAllowed = true;
export const setCarrierPrograms = (allowed: boolean): void => { programsAllowed = allowed; };
export const carrierProgramsAllowed = (): boolean => programsAllowed;
/** The typed refusal: git was not run because this device cannot start programs. `code` is a plain machine name for logs and states. */
export class CarrierProgramsRefused extends Error {
  readonly code = 'cannot-run-programs';
  constructor() { super('git was not run: this device cannot start programs'); this.name = 'CarrierProgramsRefused'; }
}

export interface GitResult { code: number; out: string; err: string; /** stopped at the caller's own `maxStdout` */ tooBig?: boolean }
export interface GitBytesResult { code: number; out: Buffer; err: string; tooBig?: boolean }
export interface RunOpts {
  /** Stop the program once it has printed this much, and say so (`tooBig`). */
  maxStdout?: number;
  /** Bytes for stdin. */
  input?: string | Buffer;
  /** Extra environment (author and date for commit-tree, GIT_INDEX_FILE). Never passes through the user's environment otherwise. */
  env?: Record<string, string>;
  /** A non-zero exit is an answer, not an error. */
  ok?: boolean;
  /** Also set GIT_WORK_TREE (only the calls that touch the user's folder). */
  workTree?: string;
  timeoutMs?: number;
  /** Stop the call (kill git) when this fires: the call then ends as a stopped one (code 124), never as a success. WHY: a copy of a project that the person cancels must not wait for a long git call. */
  signal?: AbortSignal;
}

export class CarrierGitError extends Error {
  constructor(readonly args: string[], readonly code: number, readonly stderr: string) {
    // The command name only: arguments can hold file names, which are the user's business and not for logs.
    super(`git ${args.find((a) => !a.startsWith('-') && !a.includes('=')) ?? '?'} failed (${code}): ${stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`);
    this.name = 'CarrierGitError';
  }
}

/** Parse "git version 2.56.0" or "git version 2.43.0.windows.1"; null when it does not look like one. */
export function parseGitVersion(text: string): [number, number, number] | null {
  const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}
export function versionAtLeast(v: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) { if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > min[i]; }
  return true;
}

/** Set once the installed git is known to be older than 2.36, which does not know `core.fsync`. */
let flushByOldName = false;
/** What an older git needs so that a new object is on the disk before anything names it, as `core.fsync` does from 2.36 on. Empty on newer ones, which warn about the old name. */
export const oldGitFlush = (): string[] => (flushByOldName ? ['-c', 'core.fsyncObjectFiles=true'] : []);
/** Windows stops at 260 characters of path unless git is told otherwise, and a file that deep would not sync. Every git call that reads or writes a project's files takes it. */
export const longPaths = (): string[] => (process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []);
export function noteGitVersion(v: readonly number[] | null): void { flushByOldName = v !== null && !versionAtLeast(v, [2, 36, 0]); }

export class CarrierGit {
  // WHY a `workTree` for every call of a project's history: without it git reads the folder from the repository's own config, which can name a folder that is gone (a copy is
  // built in a temporary folder; a project gets moved), and then index calls fail for good.
  constructor(private readonly o: { gitDir: string; cwd: string; workTree?: string; timeoutMs?: number; stopSignal?: (args: string[]) => AbortSignal | undefined }) {}
  get gitDir(): string { return this.o.gitDir; }

  private listings: Map<string, GitBytesResult> | null = null;
  /** While `work` runs, a file list of a version named by its full id is read once. WHY only inside one piece of work and not always: a version never changes,
   *  but a history can get damaged, and the next round must still meet that. */
  async readingListsOnce<T>(work: () => Promise<T>): Promise<T> {
    const outer = this.listings; this.listings ??= new Map();
    try { return await work(); } finally { this.listings = outer; }
  }

  /** The full argument list a call gets, exposed so a test can assert it. */
  static fullArgs(args: string[]): string[] {
    return [
      ...SAFE_GIT_OVERRIDES,
      '-c', 'core.pager=cat', '-c', 'core.editor=true', '-c', 'core.askPass=',
      '-c', `core.attributesFile=${NO_FILE}`, '-c', `core.excludesFile=${NO_FILE}`,
      '-c', 'diff.external=', '-c', 'core.autocrlf=false', '-c', 'core.symlinks=false',
      '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.untrackedCache=false',
      '-c', 'core.fsync=committed', '-c', 'core.fsyncMethod=batch', ...oldGitFlush(), ...longPaths(),
      // WHY off on Windows only: git there refuses to put a name Windows cannot write into the index at all, which would refuse the whole update again. The files are still
      // never written (skip-worktree), and the names this guard exists for (.git look-alikes) are refused by inbound.ts before git sees them.
      ...(process.platform === 'win32' ? ['-c', 'core.protectNTFS=false'] : []),
      '-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true', '-c', 'receive.fsckObjects=true',
      ...args,
    ];
  }

  /** The few variables the PHONE's app hands its backend so the bundled git can run (RuntimeInstaller.kt environment()). Empty on a computer.
   *  WHY (A6): git on the phone is the Alpine build moved into the app's folder. It finds its helper programs (pack-objects, index-pack: used by bundles and fetches)
   *  only through GIT_EXEC_PATH, its templates through GIT_TEMPLATE_DIR, and its certificates and /etc redirection through the rest. The allow-list below dropped them all,
   *  so on a phone the first call that needed a helper failed and project files never synced there. Only taken when YOUCODED_ETC is set (the phone app sets it; no computer does),
   *  so a computer's environment, and the allow-list's purpose on it, are unchanged. */
  static phoneRuntimeEnv(src: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    if (!src.YOUCODED_ETC) return {};
    const out: NodeJS.ProcessEnv = {};
    for (const k of ['YOUCODED_ETC', 'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR', 'GIT_SSL_CAINFO', 'SSL_CERT_FILE', 'LANG']) if (src[k]) out[k] = src[k];
    return out;
  }

  private env(o: RunOpts): NodeJS.ProcessEnv {
    // WHY an allow-list and not process.env: a variable such as GIT_EXTERNAL_DIFF or GIT_SSH_COMMAND in the user's environment must not reach the carrier.
    const e: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot,
      TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP,
      ...CarrierGit.phoneRuntimeEnv(process.env),
      GIT_DIR: this.o.gitDir, GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: NO_FILE, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
      LC_ALL: 'C', TZ: 'UTC',
      ...(o.env ?? {}),
    };
    const workTree = o.workTree ?? this.o.workTree;
    if (workTree) e.GIT_WORK_TREE = workTree;
    return e;
  }

  /** Run git; output as bytes. */
  async bytes(args: string[], o: RunOpts = {}): Promise<GitBytesResult> {
    const list = this.listings;
    if (!list || args[0] !== 'ls-tree' || o.input !== undefined || o.env || o.maxStdout !== undefined || !args.some((a) => /^[0-9a-f]{40}$/.test(a))) return this.start(args, o);
    const key = `${o.workTree ?? ''}\0${args.join('\0')}`;
    const had = list.get(key);
    if (had) return had;
    const r = await this.start(args, o);
    if (r.code === 0) list.set(key, r);
    return r;
  }

  private async start(args: string[], o: RunOpts): Promise<GitBytesResult> {
    const timeout = o.timeoutMs ?? this.o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    // WHY a rejected promise and not a throw out of a sync path: callers already await and handle git failures; this one is named so they can tell it from a broken git
    if (!programsAllowed) return Promise.reject(new CarrierProgramsRefused());
    // WHY through the runner (card #377): this is the call the Mesh makes hundreds of times per sync round; starting each program inside the main process stood the window still for a moment every time.
    // The limits are the ones this function always had; they are now enforced where the program runs.
    const MAX = 512 * 1024 * 1024; // output ceiling: a listing of a huge tree is the largest honest answer
    const r = await runProcess({
      file: 'git', args: CarrierGit.fullArgs(args), cwd: this.o.cwd, env: this.env(o) as Record<string, string | undefined>, stdin: 'pipe', input: o.input,
      timeoutMs: timeout, killSignal: 'SIGKILL',
      // WHY the pipes are closed too: a program git started (and that outlived it) can hold them open, and the call must still end
      destroyPipes: true,
      maxStdout: o.maxStdout ?? MAX, maxStderr: 64 * 1024, stderrOverflow: 'drop',
    }, o.signal ?? this.o.stopSignal?.(args));
    if (r.spawnError) throw Object.assign(new Error(r.spawnError.message), { code: r.spawnError.code, errno: r.spawnError.errno });
    // WHY a failure and not an answer: the program's own result is unknown, and a caller that treats a non-zero exit as an answer (`ok`) must not read this as one
    if (r.lost) throw new CarrierGitError(args, 1, 'git was not finished: the helper that runs it stopped');
    const killed = r.killed !== null;
    const stderr = r.stderr.toString('utf8') + (killed ? '\n(stopped: over the time or size limit)' : '');
    const res = { code: killed ? 124 : (r.code ?? 1), out: r.stdout, err: stderr, ...(o.maxStdout !== undefined && r.killed === 'size' ? { tooBig: true } : {}) };
    if (res.code !== 0 && !o.ok) throw new CarrierGitError(args, res.code, stderr);
    return res;
  }

  /** Run git; output as text. */
  async run(args: string[], o: RunOpts = {}): Promise<GitResult> {
    const r = await this.bytes(args, o);
    return { code: r.code, out: r.out.toString('utf8'), err: r.err, tooBig: r.tooBig };
  }
  /** Trimmed stdout of a call that must succeed. */
  async out(args: string[], o: RunOpts = {}): Promise<string> { return (await this.run(args, o)).out.trim(); }
}

/** Is there a Git to run at all? Never opens the Mac's "install developer tools" window. An old or broken one is "there": its own failure says so. */
export async function gitHere(): Promise<boolean> {
  if (!programsAllowed) return true;
  if (await gitWouldOpenInstallWindow()) return false;
  return installedGitVersion().then(() => true, (e: NodeJS.ErrnoException) => e.code !== 'ENOENT');
}

/** The installed git's version, read with the same neutral environment. */
export async function installedGitVersion(): Promise<[number, number, number] | null> {
  const g = new CarrierGit({ gitDir: path.join(os.tmpdir(), 'no-such-git-dir'), cwd: os.tmpdir() });
  // `git --version` needs no repository: GIT_DIR pointing nowhere is harmless for it.
  // WHY looked for again: on Windows a Git installed while the app runs is not on the path this process started with
  const r = await g.run(['--version'], { ok: true }).catch(async (e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    (await import('../../prerequisite-installer')).refreshPath();
    return g.run(['--version'], { ok: true });
  });
  const v = parseGitVersion(r.out);
  noteGitVersion(v);
  return v;
}

/** What `<git dir>/info/attributes` must say. WHY: that file outranks every `.gitattributes` in the project's tree, which is written by whoever
 *  sent the files. Without it a crafted `.gitattributes` could name a `filter`, `diff` or `merge` driver; git runs such a driver only if the
 *  repository's own config defines it (a config this app guards, repo-trust.ts), but one line here removes the whole class. `-text` is what
 *  GitTransport already writes (byte-faithful files). */
const HARDENED_ATTRIBUTES = '* -text -filter -diff -merge -ident -working-tree-encoding\n';
export async function writeHardenedAttributes(gitDir: string): Promise<void> {
  const fs = await import('fs');
  await fs.promises.mkdir(path.join(gitDir, 'info'), { recursive: true });
  await fs.promises.writeFile(path.join(gitDir, 'info', 'attributes'), HARDENED_ATTRIBUTES);
}
