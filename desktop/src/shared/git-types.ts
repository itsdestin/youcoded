// Git surface IPC payloads, shared main <-> renderer. Keep JSON-serializable.
import type { StructuredPatchHunk } from './types';

export interface GitFileCounts {
  added: number;
  removed: number;
}

/** Answer to git:file-status — drives the SessionDrawer footer entry. */
export interface GitFileStatusResult {
  ok: boolean;
  error?: string;
  /** false = not a git repo (or git missing) — footer renders exactly as today. */
  isRepo: boolean;
  branch: string | null;
  /** null when the file has no uncommitted changes vs HEAD. */
  counts: GitFileCounts | null;
  /** true when at least one commit touches this file. */
  hasHistory: boolean;
  /** true when this file has staged (index) changes. */
  staged: boolean;
  /** Unmerged (mid-merge conflict), so a conflicted file is not shown as clean. */
  conflicted: boolean;
}

export interface GitLogEntry {
  sha: string;
  shortSha: string;
  subject: string;
  /** ISO-8601 author date; relative time is rendered client-side. */
  authorDate: string;
  /** The file's name as of this commit (project-root relative): a diff of a commit before a rename is empty under the current
   *  name. Undefined only without a name-status line (e.g. a merge commit): use the current path. */
  pathAtCommit?: string;
  /** Only on the commit that renamed the file TO its tracked path: the old path, so the diff can pair the rename. */
  renamedFrom?: string;
  /** Lines added/removed in this commit. Null for a binary file or no numstat line. */
  counts: GitFileCounts | null;
}

export interface GitUncommitted {
  hunks: StructuredPatchHunk[];
  counts: GitFileCounts;
  staged: boolean;
  untracked: boolean;
  /** false when HEAD has no copy of this file (untracked, staged-new, or a
   *  repo with no commits yet) — discard then trashes instead of restoring. */
  inHead: boolean;
  binary: boolean;
  /** Unmerged with the choice still to make: a Conflict badge, and no Include. False once a both-changed text
   *  file holds no conflict markers. */
  conflicted: boolean;
}

/** Answer to git:file-review — one payload renders the whole review view. */
export interface GitFileReviewResult {
  ok: boolean;
  error?: string;
  isRepo: boolean;
  branch: string | null;
  uncommitted: GitUncommitted | null;
  log: GitLogEntry[];
  hasMore: boolean;
  /** Repo-wide count of files with staged changes — the commit button label. */
  stagedCount: number;
  /** Repo-relative paths still unmerged: git refuses a commit until there are none. */
  unmerged: string[];
  /** A merge with nothing left to choose or include: only its commit is missing. */
  mergeReady: boolean;
}

export interface GitCommitFileDiffResult {
  ok: boolean;
  error?: string;
  hunks: StructuredPatchHunk[];
  binary: boolean;
}

export interface GitOpResult {
  ok: boolean;
  error?: string;
  /** A commit stopped for running too long (git-service.ts COMMIT_TIMEOUT_MS). */
  timedOut?: true;
}
