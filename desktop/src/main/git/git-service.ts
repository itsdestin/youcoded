// Git operations for the user's real repo. Every function is projectRoot-scoped; the IPC handlers add the
// known-root gate and broadcasting.
import fs from 'fs';
import path from 'path';
import { shell } from 'electron';
import { execGit, resolveRepoRoot, MAX_BUFFER } from './git-exec';
import {
  parsePorcelainV2, parseNumstat, parseLogRecords, parseUnifiedDiff,
  countsFromHunks, synthesizeAddHunk, parseCachedNameStatus,
} from './porcelain';
import type {
  GitFileStatusResult, GitFileReviewResult, GitCommitFileDiffResult,
  GitOpResult, GitUncommitted, GitFileCounts,
} from '../../shared/git-types';

export const LOG_PAGE = 20;
// A commit runs the project's own checks (hooks: tests, linting), which can take far longer than a git command.
const COMMIT_TIMEOUT_MS = 10 * 60_000;
// The patch is parsed: the person's colour, external-diff and textconv settings would empty or garble it.
const PLAIN_PATCH = ['--no-color', '--no-ext-diff', '--no-textconv'];
const MAX_UNTRACKED_BYTES = 1024 * 1024; // beyond this, show as binary-style stub

// WHY: NUL-delimit metadata as well as --numstat paths; control characters
// such as 0x1e/0x1f are legal in filenames and commit subjects.
const LOG_FORMAT = '%x00%H%x00%s%x00%aI%x00';

interface Located {
  repoRoot: string;
  abs: string;
  rel: string; // repo-relative, posix separators
  // Canonicalized project root (see locate()), for making log paths project-relative.
  realProject: string;
}

function fail<T extends { ok: boolean; error?: string }>(base: Omit<T, 'ok' | 'error'>, error: string): T {
  return { ...(base as object), ok: false, error } as T;
}

function errText(r: { code: number; stderr: string }): string {
  return r.stderr.trim() || `git exited with code ${r.code}`;
}

async function locate(projectRoot: string, relPath: string): Promise<Located | 'outside' | null> {
  // git answers with the canonical path, so an alias of projectRoot (macOS /var symlink, Windows 8.3 names)
  // would make path.relative produce `../../…`. A missing path falls through to git's "not a repository".
  const realProject = await fs.promises.realpath(projectRoot).catch(() => projectRoot);
  const abs = path.resolve(realProject, relPath);
  const inProject = path.relative(realProject, abs);
  // Defense in depth under the IPC known-root gate: an artifact path may never
  // escape its project root.
  if (inProject.startsWith('..') || path.isAbsolute(inProject)) return 'outside';
  // From the file's folder, not the project root: a project can hold nested repos (a gitignored worktree)
  // that the outer repo can never see. A deleted folder has no git to ask, so go up to one that exists.
  let dir = path.dirname(abs);
  while (dir.length > realProject.length && !(await fs.promises.stat(dir).then(() => true, () => false))) dir = path.dirname(dir);
  const repoRoot = await resolveRepoRoot(dir);
  if (!repoRoot) return null;
  const rel = path.relative(repoRoot, abs).split(path.sep).join('/');
  return { repoRoot, abs, rel, realProject };
}

/** The repo this file belongs to, which may be nested in the project. */
export async function repoRootOfFile(projectRoot: string, relPath: string): Promise<string | null> {
  const at = await locate(projectRoot, relPath);
  return at && at !== 'outside' ? at.repoRoot : null;
}

const NOT_REPO: Omit<GitFileStatusResult, 'ok' | 'error'> = {
  isRepo: false, branch: null, counts: null, hasHistory: false, staged: false, conflicted: false,
};

// A file HEAD has no copy of (untracked / staged-new / unborn HEAD): its whole content is the addition.
// null where there are no lines to show: not a regular file, oversized, binary or unreadable.
async function readNewText(abs: string): Promise<string | null> {
  try {
    // lstat, not stat: an untracked symlink must not have its target's content read
    // (see write-authorization.ts).
    const stat = await fs.promises.lstat(abs);
    if (!stat.isFile() || stat.size > MAX_UNTRACKED_BYTES) return null;
    const bytes = await fs.promises.readFile(abs);
    // git's own test for binary.
    return bytes.subarray(0, 8000).includes(0) ? null : bytes.toString('utf8');
  } catch { return null; }
}

async function worktreeAddCounts(abs: string): Promise<GitFileCounts> {
  const text = await readNewText(abs);
  return text === null ? { added: 0, removed: 0 } : countsFromHunks([synthesizeAddHunk(text)]);
}

const hasConflictMarkers = (text: string) => /^(<<<<<<<|>>>>>>>)/m.test(text);

// A both-changed file whose markers are gone was resolved by hand, so including it is safe. But only if git
// wrote markers at all: for a `-merge` or `binary` file, a binary other side or a failed merge driver it leaves
// your own version untouched, and committing that would silently drop theirs. AUTO_MERGE is the file exactly as
// git left it. Anything that cannot be checked (binary, oversized, unreadable, no AUTO_MERGE) stays in conflict.
async function resolvedByHand(repoRoot: string, rel: string, abs: string): Promise<boolean> {
  try {
    const stat = await fs.promises.lstat(abs);
    if (!stat.isFile() || stat.size > MAX_BUFFER) return false;
    const bytes = await fs.promises.readFile(abs);
    if (bytes.subarray(0, 8000).includes(0) || hasConflictMarkers(bytes.toString('utf8'))) return false;
    const asGitLeftIt = await execGit(repoRoot, ['cat-file', 'blob', `AUTO_MERGE:${rel}`]);
    return asGitLeftIt.code === 0 && hasConflictMarkers(asGitLeftIt.stdout);
  } catch { return false; }
}

// One run at a time per file: an answer costs three git processes, and spawning them blocks the main process.
// Requests during a run share ONE follow-up, so a burst costs at most two runs and still sees every change.
const fileStatusRuns = new Map<string, { running: Promise<GitFileStatusResult>; next?: Promise<GitFileStatusResult> }>();

export function gitFileStatus(projectRoot: string, relPath: string): Promise<GitFileStatusResult> {
  const key = `${projectRoot}\0${relPath}`;
  const slot = fileStatusRuns.get(key);
  if (!slot) return startFileStatusRun(key, projectRoot, relPath);
  // benign: the current run's error already reaches ITS caller through `running`; here it only gates when the follow-up starts.
  slot.next ??= slot.running.catch(() => undefined).then(() => startFileStatusRun(key, projectRoot, relPath));
  return slot.next;
}

function startFileStatusRun(key: string, projectRoot: string, relPath: string): Promise<GitFileStatusResult> {
  const running = computeGitFileStatus(projectRoot, relPath);
  fileStatusRuns.set(key, { running });
  const settle = () => { if (fileStatusRuns.get(key)?.running === running && !fileStatusRuns.get(key)?.next) fileStatusRuns.delete(key); };
  running.then(settle, settle);
  return running;
}

async function computeGitFileStatus(projectRoot: string, relPath: string): Promise<GitFileStatusResult> {
  const loc = await locate(projectRoot, relPath);
  if (loc === 'outside') return { ok: false, error: 'path-outside-project', ...NOT_REPO };
  if (!loc) return { ok: true, ...NOT_REPO };
  const { repoRoot, abs, rel } = loc;

  const status = await execGit(repoRoot, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--', rel]);
  if (status.code !== 0) return { ok: false, error: errText(status), ...NOT_REPO };
  const parsed = parsePorcelainV2(status.stdout);
  const entry = parsed.files.find((f) => f.path === rel) ?? null;

  let counts: GitFileStatusResult['counts'] = null;
  if (entry?.untracked) {
    counts = await worktreeAddCounts(abs);
  } else if (entry) {
    const num = await execGit(repoRoot, ['diff', '--numstat', '-z', 'HEAD', '--', rel]);
    if (num.code === 0) {
      const m = parseNumstat(num.stdout).get(rel);
      counts = m ? { added: m.added, removed: m.removed } : { added: 0, removed: 0 };
    } else {
      // HEAD may be unborn (fresh git init, nothing committed yet) — the file
      // is effectively all-new, so count its content as additions.
      counts = await worktreeAddCounts(abs);
    }
  }

  // Any commit touching this path? --max-count=1 keeps it O(first hit).
  const hist = await execGit(repoRoot, ['rev-list', '--max-count=1', 'HEAD', '--', rel]);
  const hasHistory = hist.code === 0 && hist.stdout.trim().length > 0;

  return {
    ok: true, isRepo: true, branch: parsed.branch, counts,
    hasHistory, staged: entry?.staged ?? false,
    // A mid-merge file must not read as clean; the counts above work for it too.
    conflicted: entry?.kind === 'conflicted',
  };
}

export async function gitFileReview(
  projectRoot: string, relPath: string, opts?: { logSkip?: number },
): Promise<GitFileReviewResult> {
  const base: Omit<GitFileReviewResult, 'ok' | 'error'> = {
    isRepo: false, branch: null, uncommitted: null, log: [], hasMore: false, stagedCount: 0,
    unmerged: [], mergeReady: false,
  };
  const loc = await locate(projectRoot, relPath);
  if (loc === 'outside') return fail<GitFileReviewResult>(base, 'path-outside-project');
  if (!loc) return { ok: true, ...base };
  const { repoRoot, abs, rel, realProject } = loc;

  // Branch and this file's entry only: a whole-repo status walks every untracked file, which in a large
  // repository (a home folder under git) is slow or never finishes.
  const status = await execGit(repoRoot, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--', rel]);
  if (status.code !== 0) return fail<GitFileReviewResult>(base, errText(status));
  const parsed = parsePorcelainV2(status.stdout);
  const entry = parsed.files.find((f) => f.path === rel) ?? null;
  // Repo-wide: the commit button counts everything a commit would include.
  const cached = await execGit(repoRoot, ['diff', '--cached', '--name-status', '-z', '-M']);
  if (cached.code !== 0) return fail<GitFileReviewResult>(base, errText(cached));
  const { stagedCount, unmerged } = parseCachedNameStatus(cached.stdout);
  // A merge resolved to what was already here has nothing staged, yet still needs its commit.
  const mergeReady = stagedCount === 0 && unmerged.length === 0
    && (await execGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0;

  let uncommitted: GitUncommitted | null = null;
  if (entry) {
    const conflicted = entry.kind === 'conflicted' && !(entry.markers && await resolvedByHand(repoRoot, rel, abs));
    // cat-file -e answers "does HEAD have a copy of this file?" — false for
    // untracked, staged-new AND unborn-HEAD repos, which all render as pure
    // additions (there is nothing to diff against).
    const inHead = !entry.untracked
      && (await execGit(repoRoot, ['cat-file', '-e', `HEAD:${rel}`])).code === 0;
    if (!inHead) {
      const text = await readNewText(abs);
      const hunks = text === null ? [] : [synthesizeAddHunk(text)];
      const binary = text === null; // shown as the "no line diff" stub
      uncommitted = { hunks, counts: countsFromHunks(hunks), staged: entry.staged, untracked: entry.untracked, inHead: false, binary, conflicted };
    } else {
      const diff = await execGit(repoRoot, ['diff', ...PLAIN_PATCH, 'HEAD', '--', rel]);
      // A diff too large to read is a "no line diff" stub: history and Revert must still be reachable.
      if (diff.code !== 0 && !diff.tooLarge) return fail<GitFileReviewResult>(base, errText(diff));
      const { hunks, binary } = diff.tooLarge ? { hunks: [], binary: true } : parseUnifiedDiff(diff.stdout);
      uncommitted = { hunks, counts: countsFromHunks(hunks), staged: entry.staged, untracked: false, inHead: true, binary, conflicted };
    }
  }

  const skip = opts?.logSkip ?? 0;
  // One extra record tells whether a next page exists. Earlier pages are sliced off here, not with --skip:
  // under --follow git counts skipped commits of ALL files, so a later page barely moves on.
  const log = await execGit(repoRoot, [
    'log', '--follow', `--max-count=${skip + LOG_PAGE + 1}`,
    `--pretty=format:${LOG_FORMAT}`, '--numstat', '-z', '--', rel,
  ]);
  // git log exits 0 with empty output for a path with no commits (e.g. untracked)
  const rawEntries = log.code === 0 ? parseLogRecords(log.stdout).slice(skip) : [];
  // Git's paths are repo-relative; the renderer wants project-relative. Deliberately not filtered for
  // escaping the project root: gitCommitFileDiff checks at fetch time.
  const toProjectRel = (p: string) => path.relative(realProject, path.resolve(repoRoot, p)).split(path.sep).join('/');
  const entries = rawEntries.map((e) => ({
    ...e,
    pathAtCommit: e.pathAtCommit !== undefined ? toProjectRel(e.pathAtCommit) : relPath,
    renamedFrom: e.renamedFrom !== undefined ? toProjectRel(e.renamedFrom) : undefined,
  }));
  const hasMore = entries.length > LOG_PAGE;

  return {
    ok: true, isRepo: true, branch: parsed.branch,
    uncommitted, log: entries.slice(0, LOG_PAGE), hasMore, stagedCount, unmerged, mergeReady,
  };
}

export async function gitCommitFileDiff(
  projectRoot: string, sha: string, relPath: string, prevPath?: string,
  /** Answer only when the paths name single files; a folder would show every file in it. */
  opts: { exactFile?: boolean } = {},
): Promise<GitCommitFileDiffResult> {
  const loc = await locate(projectRoot, relPath);
  // Keep 'outside' and no-repo distinct: a plain folder is not a path-safety violation.
  if (loc === 'outside') return { ok: false, error: 'path-outside-project', hunks: [], binary: false };
  if (!loc) return { ok: false, error: 'not-a-git-repository', hunks: [], binary: false };
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) return { ok: false, error: 'invalid-sha', hunks: [], binary: false };
  const args = ['show', ...PLAIN_PATCH, sha, '--format='];
  // -M with both paths: otherwise a rename shows as the whole file added. If prevPath does not locate, show
  // the add side rather than fail.
  let paired = false;
  const wanted = [loc.rel];
  if (prevPath !== undefined) {
    const prevLoc = await locate(projectRoot, prevPath);
    if (prevLoc !== 'outside' && prevLoc !== null) {
      args.push('-M', '--', loc.rel, prevLoc.rel);
      wanted.push(prevLoc.rel);
      paired = true;
    }
  }
  // --format= suppresses the commit header so output is pure diff.
  if (!paired) args.push('--', loc.rel);
  if (opts.exactFile) {
    const names = await execGit(loc.repoRoot, ['show', sha, '--format=', '--name-only', '-z', '--no-renames', '--', ...wanted]);
    if (names.code !== 0) return { ok: false, error: errText(names), hunks: [], binary: false };
    const touched = names.stdout.split('\0').map((n) => n.trim()).filter(Boolean);
    if (touched.some((n) => !wanted.includes(n))) return { ok: false, error: 'not-a-file', hunks: [], binary: false };
  }
  const r = await execGit(loc.repoRoot, args);
  if (r.code !== 0) return { ok: false, error: errText(r), hunks: [], binary: false };
  const { hunks, binary } = parseUnifiedDiff(r.stdout);
  // Empty hunks is a real state (merge commit, rename only), not an error.
  return { ok: true, hunks, binary };
}

async function simpleOp(projectRoot: string, relPath: string, args: (rel: string) => string[]): Promise<GitOpResult> {
  const loc = await locate(projectRoot, relPath);
  if (loc === 'outside') return { ok: false, error: 'path-outside-project' };
  if (!loc) return { ok: false, error: 'not-a-git-repository' };
  const r = await execGit(loc.repoRoot, args(loc.rel));
  return r.code === 0 ? { ok: true } : { ok: false, error: errText(r) };
}

export function gitStage(projectRoot: string, relPath: string): Promise<GitOpResult> {
  return simpleOp(projectRoot, relPath, (rel) => ['add', '--', rel]);
}

// The old name of a staged rename. Asked of the whole repo: a path-limited status cannot see it.
async function renameSource(repoRoot: string, rel: string): Promise<string | undefined> {
  const full = await execGit(repoRoot, ['status', '--porcelain=v2', '-z', '--untracked-files=no']);
  if (full.code !== 0) return undefined;
  const entry = parsePorcelainV2(full.stdout).files.find((f) => f.path === rel);
  // Not a copy: its source is a file of its own, with its own staged changes.
  return entry?.kind === 'renamed' ? entry.origPath : undefined;
}

export async function gitUnstage(projectRoot: string, relPath: string): Promise<GitOpResult> {
  const loc = await locate(projectRoot, relPath);
  if (loc === 'outside') return { ok: false, error: 'path-outside-project' };
  if (!loc) return { ok: false, error: 'not-a-git-repository' };
  // A rename is two staged changes: taking out only the new name leaves the old one's deletion to be committed.
  const origPath = await renameSource(loc.repoRoot, loc.rel);
  const first = await execGit(loc.repoRoot, ['restore', '--staged', '--', loc.rel, ...(origPath ? [origPath] : [])]);
  if (first.code === 0) return { ok: true };
  // With no commits yet, restore --staged cannot resolve HEAD; rm --cached is the equivalent. Fall back only
  // when HEAD verifiably does not resolve.
  const head = await execGit(loc.repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head.code !== 0) {
    const rm = await execGit(loc.repoRoot, ['rm', '--cached', '--force', '--', loc.rel]);
    if (rm.code === 0) return { ok: true };
  }
  return { ok: false, error: errText(first) };
}

export async function gitCommit(projectRoot: string, message: string, relPath?: string): Promise<GitOpResult> {
  if (!message.trim()) return { ok: false, error: 'empty-commit-message' };
  // With relPath, commit in the repo that contains the FILE (maybe nested), where stage put it.
  let repoRoot: string | null;
  if (relPath) {
    const loc = await locate(projectRoot, relPath);
    if (loc === 'outside') return { ok: false, error: 'path-outside-project' };
    repoRoot = loc ? loc.repoRoot : null;
  } else {
    repoRoot = await resolveRepoRoot(projectRoot);
  }
  if (!repoRoot) return { ok: false, error: 'not-a-git-repository' };
  const r = await execGit(repoRoot, ['commit', '-m', message], { timeoutMs: COMMIT_TIMEOUT_MS });
  if (r.code === 0) return { ok: true };
  return { ok: false, error: r.stderr.trim() || r.stdout.trim() || `git exited with code ${r.code}`, ...(r.timedOut ? { timedOut: true as const } : {}) };
}

export async function gitDiscard(projectRoot: string, relPath: string): Promise<GitOpResult> {
  const loc = await locate(projectRoot, relPath);
  if (loc === 'outside') return { ok: false, error: 'path-outside-project' };
  if (!loc) return { ok: false, error: 'not-a-git-repository' };
  const status = await execGit(loc.repoRoot, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--', loc.rel]);
  if (status.code !== 0) return { ok: false, error: errText(status) };
  const entry = parsePorcelainV2(status.stdout).files.find((f) => f.path === loc.rel);
  if (!entry) return { ok: true }; // nothing to discard — already clean
  const trash = async (): Promise<GitOpResult> => {
    // Recoverable OS-trash delete, never `git clean`.
    try { await shell.trashItem(loc.abs); return { ok: true }; }
    catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  };
  if (entry.untracked) return trash();
  const inHead = (await execGit(loc.repoRoot, ['cat-file', '-e', `HEAD:${loc.rel}`])).code === 0;
  if (!inHead) {
    // No committed copy (staged-new or no commits): unstage with rm --cached, then trash. A staged rename's old
    // file is restored too.
    const origPath = await renameSource(loc.repoRoot, loc.rel);
    const rm = await execGit(loc.repoRoot, ['rm', '--cached', '--force', '--', loc.rel]);
    if (rm.code !== 0) return { ok: false, error: errText(rm) };
    if (origPath) {
      const back = await execGit(loc.repoRoot, ['checkout', 'HEAD', '--', origPath]);
      if (back.code !== 0) return { ok: false, error: errText(back) };
    }
    return trash();
  }
  // Tracked with a HEAD copy: restore BOTH index and worktree copy to HEAD.
  const r = await execGit(loc.repoRoot, ['checkout', 'HEAD', '--', loc.rel]);
  return r.code === 0 ? { ok: true } : { ok: false, error: errText(r) };
}
