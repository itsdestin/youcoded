// Thin runner for the user's real repo. Deliberately NOT GitTransport
// (sync-spaces/git-transport.ts): that class pins GIT_DIR to the hidden
// .youcoded/sync.git and must never touch the user's own .git. Here we run
// plain `git` with cwd only — the repo is whatever the user's project is.
import { gitWouldOpenInstallWindow, noGitError } from './mac-git-stub';
import { execFileViaRunner } from '../proc-runner/proc-runner';
import { scrubAppOnlyEnv } from '../child-env';

// WHY the runner (card #377): the git panel asks for status on every file switch; starting each git inside the main process stalls the window
const execFileP = execFileViaRunner;

const GIT_TIMEOUT_MS = 60_000;
export const MAX_BUFFER = 16 * 1024 * 1024; // large diffs; UnifiedDiff paginates client-side

export interface GitExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The output did not fit in MAX_BUFFER, so there is none. */
  tooLarge?: boolean;
  /** Stopped for running past its limit. */
  timedOut?: boolean;
}

export async function execGit(cwd: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<GitExecResult> {
  try {
    // Strip inherited GIT_DIR etc.: they silently retarget every call away from `cwd`.
    // GIT_LITERAL_PATHSPECS: a name like `[id]` would otherwise match as a pattern, and
    // Discard/Stage would hit (and lose edits in) another file.
    // GIT_OPTIONAL_LOCKS=0: `git status` would otherwise take .git/index.lock just to refresh the index. Our own
    // watcher sees that and asks again, forever, and a commit running at the same moment fails on the lock.
    const env: NodeJS.ProcessEnv = scrubAppOnlyEnv({
      ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0',
    });
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    if (await gitWouldOpenInstallWindow()) throw noGitError();
    const { stdout, stderr } = await execFileP('git', [
      // Git otherwise C-quotes non-ASCII names, which then match no path we compare.
      '-c', 'core.quotepath=false',
      ...args,
    ], {
      cwd,
      timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      // Never let git prompt: a hung credential prompt would wedge the handler.
      env,
    });
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string; killed?: boolean };
    if (typeof e.code === 'number') {
      // git ran and exited nonzero — pass its real stderr through untouched
      return { code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
    // spawn failure (git not installed, ENOENT) or timeout kill
    return {
      code: -1, stdout: '', stderr: e.stderr || e.message || String(err),
      ...(e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? { tooLarge: true } : e.killed ? { timedOut: true } : {}),
    };
  }
}

// dir -> repo toplevel. Cached because the footer asks often; cleared wholesale on git:changed.
const rootCache = new Map<string, string | null>();

export async function resolveRepoRoot(dir: string): Promise<string | null> {
  const hit = rootCache.get(dir);
  if (hit !== undefined) return hit;
  const r = await execGit(dir, ['rev-parse', '--show-toplevel']);
  const root = r.code === 0 ? r.stdout.trim() : null;
  // Never cache "not a repo": git init or a failed lookup would leave the git panel
  // stuck, since no watcher exists to clear it.
  if (root !== null) rootCache.set(dir, root);
  return root;
}

export function invalidateRepoRootCache(): void {
  rootCache.clear();
}
