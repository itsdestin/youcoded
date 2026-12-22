// desktop/src/main/sync-spaces/git-transport.ts
// SyncTransport implementation over a HIDDEN git repo.
//
// CRITICAL MECHANISM: we do NOT use `git init --separate-git-dir` — that writes
// a `.git` FILE into the worktree, which would collide with a developer's own
// .git in the same project. Instead every git call runs with GIT_DIR pointing
// at <root>/.youcoded/sync.git and GIT_WORK_TREE at <root>. The user's tree
// never contains any git artifact of ours; their own repo is untouched.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileViaRunner, execFileBufferViaRunner, runProcess } from '../proc-runner/proc-runner';
import { DEFAULT_IGNORES, MAX_SYNC_FILE_BYTES, conflictCopyName, isNeverSyncPath } from './guards';
import { nextGcCounter } from './gc-policy';
import { GITHUB_AUTH_ERROR_CODE } from '../github-client';
import { matchGitCorruption, isNetworkFailureStderr, stderrTail, REPO_CORRUPT_ERROR_CODE } from '../sync-error-classifier';
import { deleteZeroByteObjects, brokenBackupName, pruneBrokenBackups } from './repair';
import { mapLimit } from '../map-limit';
import { inspectSyncRepo, untrustedRepoError } from './repo-trust';
import { takeBackFromMesh } from '../mesh/files/mesh-roots';

// Serialises info/exclude updates per file (see unstageOversize).
const excludeQueues = new Map<string, Promise<void>>();
import { BACKUP_PUSH_REJECTED_CODE, isBackupBranch } from './backup-lane';
import type { PushOnlyOptions, PullResult, PushResult, RepairOutcome, SpaceVersion, SyncSpace, SyncTransport } from './types';


// ---------------------------------------------------------------------------
// Credential injection (Phase 2, 2026-07-22 sync-setup overhaul)
// ---------------------------------------------------------------------------

/**
 * Inline git credential helper (the `!`-prefixed form runs under git's own sh —
 * bundled with Git for Windows too, so this is cross-platform). It answers
 * `get` with the app token read FROM THE CHILD ENV; store/erase are no-ops.
 *
 * WHY a credential.helper and not GIT_ASKPASS: git consults credential HELPERS
 * before askpass, so askpass could never take precedence over a stale system
 * helper (e.g. an expired gh login). Prepending `credential.helper=` (empty)
 * resets git's helper list, so when the app HAS a token it wins outright; when
 * it has none we pass nothing and the system's configured helper keeps working
 * exactly as today (the "no forced migration" guarantee).
 *
 * TOKEN HYGIENE: the token rides ONLY in the env var — this helper string (and
 * therefore argv) never contains it, and nothing is written to any git config.
 */
// WHY host-checked (security hardening 2026-10-30): the old helper printed the token for
// ANY host git asked about, so a repo whose remote pointed elsewhere got the GitHub token.
// Now it reads git's own request (protocol=/host= lines on stdin) and answers only for
// https://github.com. It is also registered under credential.https://github.com.helper
// (see credentialedGitInvocation), so git does not even call it for other hosts.
export const GIT_CREDENTIAL_HELPER =
  // eslint-disable-next-line no-template-curly-in-string -- these are SHELL expansions inside the helper script, not JS templates
  '!f() { [ "$1" = "get" ] || return 0; h=; p=; while IFS= read -r l; do case "$l" in host=*) h=${l#host=};; protocol=*) p=${l#protocol=};; esac; done; ' +
  '[ "$h" = "github.com" ] && [ "$p" = "https" ] && printf "username=x-access-token\\npassword=%s\\n" "$YOUCODED_GIT_TOKEN"; return 0; }; f';

/** Only this URL prefix ever receives the app token. */
export const GIT_CREDENTIAL_SCOPE = 'credential.https://github.com.helper';

// WHY (security hardening 2026-10-30): passed on EVERY sync git call so that even a
// repo folder that slipped past the trust check cannot run programs through git:
// - core.hooksPath -> a folder that never exists, so no hook script can run;
// - core.fsmonitor=false -> git never launches a "file watcher" program from config;
// - core.sshCommand=ssh -> a repo-supplied replacement for ssh is ignored;
// - protocol.ext.allow=never -> `ext::` remotes (which run commands) are refused.
const NO_HOOKS_DIR = path.join(os.homedir(), '.youcoded', 'no-git-hooks');
export const SAFE_GIT_OVERRIDES = [
  '-c', `core.hooksPath=${NO_HOOKS_DIR}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'core.sshCommand=ssh',
  '-c', 'protocol.ext.allow=never',
];

/** Pure: build the argv+env for one git call. No token → untouched passthrough
 *  (system credential helpers keep working). With a token → our helper wins,
 *  the token rides env-only, and GIT_TERMINAL_PROMPT=0 stops git from ever
 *  hanging on a TTY prompt we can't answer. */
export function credentialedGitInvocation(
  args: string[],
  env: NodeJS.ProcessEnv,
  token: string | null,
): { args: string[]; env: NodeJS.ProcessEnv } {
  if (!token) return { args, env };
  return {
    args: ['-c', 'credential.helper=', '-c', `${GIT_CREDENTIAL_SCOPE}=${GIT_CREDENTIAL_HELPER}`, ...args],
    env: { ...env, YOUCODED_GIT_TOKEN: token, GIT_TERMINAL_PROMPT: '0' },
  };
}

/**
 * Pure: recognize a git auth failure in stderr and translate it to the
 * plain-language error the panel shows verbatim (never raw git jargon — see
 * docs/error-message-standards.md). `tokenUsed` picks the accurate message:
 * a failure WITH our token means the sign-in expired/was revoked; a failure
 * with NO credentials at all means the device was never connected. Returns
 * null for every non-auth failure so offline handling stays untouched.
 */
export function classifyGitAuthFailure(
  stderr: string,
  tokenUsed: boolean,
): { message: string; code: string } | null {
  const s = (stderr || '').toLowerCase();
  const authy =
    s.includes('authentication failed') ||
    s.includes('invalid credentials') ||
    s.includes('could not read username') ||
    s.includes('could not read password') ||
    /returned error: 40[13]/.test(s);
  if (!authy) return null;
  return {
    code: GITHUB_AUTH_ERROR_CODE,
    message: tokenUsed
      ? 'GitHub sign-in expired — reconnect your GitHub account in the Sync settings'
      : 'Not connected to GitHub — connect your GitHub account in the Sync settings',
  };
}

/** Throw the classified auth failure as a coded error (engine copies
 *  syncErrorCode onto the 'error' event so the UI can offer Reconnect). */
function throwAuthFailure(auth: { message: string; code: string }): never {
  const e: any = new Error(auth.message);
  e.syncErrorCode = auth.code;
  throw e;
}

/** Throw the corruption as a coded error. The engine matches the CODE (never
 *  prose) to trigger repair(); the message still carries the real git line per
 *  docs/error-message-standards.md. */
function throwRepoCorrupt(spaceId: string, op: string, detail: string): never {
  const e: any = new Error(`Sync data for ${spaceId} needs repair (git ${op}: ${detail})`);
  e.syncErrorCode = REPO_CORRUPT_ERROR_CODE;
  throw e;
}

const GIT_TIMEOUT = 5 * 60 * 1000; // mirrors sync-service.ts GIT_TIMEOUT

// WHY (2026-10-05 Z13 power loss): git does NOT flush loose objects to disk by
// default, so a power cut seconds after a sync left empty object files — the
// poison repair() exists for (third such crash on this machine). `committed`
// makes git fsync every object and ref it writes; `batch` does it with one
// flush per operation, so a big `add -A` stays fast. Passed per call, so every
// existing repo gets it without a config migration; git older than 2.36
// ignores unknown core.* keys.
const DURABLE_WRITES = ['-c', 'core.fsync=committed', '-c', 'core.fsyncMethod=batch'];

// WHY a fetch has no fixed time limit (2026-10-05): the 5-minute exec timeout
// killed a 2.6 GB first download 49 times in a row — every attempt restarts
// from zero, so it could never finish, and each left a dead partial pack. A
// fetch now runs as long as data keeps arriving and is stopped only after this
// long with NO output (git --progress reports at least once a second while
// receiving).
const FETCH_IDLE_MS = 2 * 60 * 1000;
// A dead fetch's partial download (objects/pack/tmp_*) older than this is
// removed. An hour, not lockStaleMs: a live fetch in a SECOND app copy can sit
// quietly resolving deltas for minutes after its last write.
const TMP_PACK_STALE_MS = 60 * 60 * 1000;
// git --progress lines ("Receiving objects: 40% …") — noise in an error message.
const PROGRESS_LINE = /^(remote: )?(Enumerating|Counting|Compressing|Receiving|Resolving|Unpacking|Total|Checking)\b/;
const FETCH_STDERR_KEEP = 64 * 1024;
const DEFAULT_GC_INTERVAL = 50;    // run a local git gc every 50th successful sync
// Bound the recursive size walk so a pathological repo can never hang the probe.
// Both a total-entry cap AND a depth cap (belt-and-suspenders, matching
// countFilesBounded): fs.Dirent.isSymbolicLink does NOT detect NTFS junctions,
// so a junction cycle wouldn't trip the entry cap on its own (PITFALLS).
const SIZE_WALK_MAX_ENTRIES = 200_000;
const SIZE_WALK_MAX_DEPTH = 100;

interface ExecResult { code: number; stdout: string; stderr: string; tokenUsed: boolean; }
// Local files saved across a pull (holdUnmanaged), copied under `dir` at their
// relative path — never held in memory. saved false = a held-back local
// deletion of a never-sync file.
interface HeldFiles { dir: string; files: { rel: string; saved: boolean; heldBack: boolean }[] }

// Benign for local WRITE ops (add/commit/checkout — anything that takes a git
// lock): a *.lock already held by a genuinely-live writer (a second app
// instance, or this same process's prior sync cycle still finishing under
// contention). This is transient and self-resolving — reapStaleLocks heals it
// once it goes stale, or the other writer simply finishes — so throwing here
// would alarm the user over a condition the very next poll cycle clears on its
// own. Distinct from corruption: git created the lock file itself; nothing is
// damaged.
const LOCK_CONTENDED = /Unable to create .*\.lock['"]?: File exists/i;

// A single canonical predicate, applied identically at EVERY lock-taking op
// (add/commit/checkout, in both push() and pull()). The same transient lock
// must produce the same user-visible outcome no matter which op happens to
// hit it — a concurrent writer holding index.lock is exactly as benign at
// `commit` as it is at `add`, since both mean "nothing damaged, try again
// next cycle," never "whichever op lost the race decides silent-vs-throw."
// Named once here (rather than inlined per call site) so a future narrowing
// of the lock rule is a single edit, not a hunt across every call site for
// ones that got missed.
const isLockContended = (r: ExecResult) => LOCK_CONTENDED.test(r.stderr);

const isNothingToCommit = (r: ExecResult) => /nothing to commit/i.test(r.stdout + r.stderr);

// Shared here so push()'s commit and pull()'s snapshot commit apply the
// identical benign rule. IMPORTANT: this collapses two DIFFERENT benign
// reasons into one boolean, which is fine for
// assertLocalOk's purposes (either one means "don't throw") but NOT fine for
// deciding what to do next. "Nothing to commit" means a commit genuinely
// happened on a prior cycle and HEAD already reflects it — safe to read HEAD
// and continue. Lock contention means NO commit happened at all — reading
// HEAD would return the PRIOR sha and let a caller mistake "commit didn't run"
// for "commit ran". Callers that need to tell these apart call
// isLockContended(r) directly alongside this predicate; see push()/pull()'s
// commit sites below.
const isCommitBenign = (r: ExecResult) => isLockContended(r) || isNothingToCommit(r);

// Benign for a push: the local branch has NEVER had a commit (a fresh space
// with zero history) — git refuses "push -u origin main" with this exact
// message since there is no local `main` ref to push at all. Equivalent to
// "nothing to push", just via a different git code path than the
// already-handled ahead-count===0 case (which requires origin/main to exist).
const NOTHING_TO_PUSH_YET = /src refspec .* does not match any/i;

// A push refused because the remote moved on ("fetch first" / "non-fast-forward").
const NON_FAST_FORWARD = /\[rejected\].*\((fetch first|non-fast-forward)\)|remote contains work that you do not/i;

// info/exclude lines for over-cap files, anchored with a leading "/". Glob and
// comment characters are escaped so a file named "a[1].jsonl" or "#notes"
// matches only itself; pathFromExcludeLine reverses it.
const excludeLineFor = (rel: string) => '/' + rel.replace(/[\\*?[\]!#]/g, '\\$&').replace(/ $/, '\\ ');
const pathFromExcludeLine = (line: string) => line.slice(1).replace(/\\(.)/g, '$1');

/** Something that never travels between devices: a shortcut (link), or a folder that is a git repository of its own. */
export interface LeftOut { path: string; why: 'link' | 'repository' }

export class GitTransport implements SyncTransport {
  private deviceName: string;
  private maxFileBytes: number;
  private gcInterval: number;
  private lockStaleMs: number;
  private fetchIdleMs: number;
  private tmpPackStaleMs: number;
  private getAuthToken?: () => Promise<string | null>;
  /** Told when git refused OUR token (not when there was none): the token source drops what it remembered, so the next call reads it afresh. */
  private onAuthRejected?: () => void;
  private log: (m: string) => void;
  private unsafeRepoForTests = false;
  /** The hidden repository's folder name inside `.youcoded`. `sync.git` for two-way sync; the GitHub BACKUP uses `backup.git` so it never writes the repository the Mesh's project files keep their own history in. */
  private readonly gitDirName: string;
  /** The Mesh's history never leaves the device through git: a push (or a remote at all) is impossible whatever the repository's settings say. */
  private readonly neverPush: boolean;
  private readonly isSecret: (rel: string) => boolean;
  /** Files that are still being written (the mesh project files carrier fills this in): they are left out of THIS commit and picked up by a later one. Default: none. */
  private readonly holdBack?: () => string[] | Promise<string[]>;
  /** Mesh project files only: a TRACKED file that grows past the size limit is recorded as leaving sync (a deletion in the history, the file stays on this device) instead of silently keeping its last smaller version in the history, which the other devices would present as current for ever. The GitHub path leaves this off. */
  private readonly oversizeLeavesSync: boolean;
  /** More lines for the private ignore list, beside DEFAULT_IGNORES (the Mesh leaves the app's own folders out of the Personal share). */
  private readonly extraIgnores: string[];
  /** Mesh project files only: links and nested repositories are kept out of the history, so they never stop everything else (the other devices refuse an update that holds one). `repositories`: the folders already
   *  left out, which stay out while they are still repositories even once files arriving from another device put entries under them. The GitHub path leaves this off. */
  private readonly leaveOut?: { repositories: () => string[] };
  /** The two-way GitHub sync only: a folder the Mesh had taken over gets its older history back before this touches it. */
  private readonly takeBack: boolean;
  /** What the last push left out (only with `leaveOut`). */
  lastLeftOut: LeftOut[] = [];
  /** The over-limit files whose removal from the history was staged by the last push (read by the mesh carrier for the commit note). */
  lastLeftSync: string[] = [];
  private get safeOverrides(): string[] { return this.unsafeRepoForTests ? [] : SAFE_GIT_OVERRIDES; }

  constructor(opts: { deviceName: string; gitDirName?: string; neverPush?: boolean; maxFileBytes?: number; gcInterval?: number; lockStaleMs?: number; fetchIdleMs?: number; tmpPackStaleMs?: number; getAuthToken?: () => Promise<string | null>; onAuthRejected?: () => void; log?: (m: string) => void; unsafeRepoForTests?: boolean; isSecret?: (rel: string) => boolean; holdBack?: () => string[] | Promise<string[]>; oversizeLeavesSync?: boolean; extraIgnores?: string[]; leaveOut?: { repositories: () => string[] }; takeBackFromMesh?: boolean }) {
    this.leaveOut = opts.leaveOut;
    this.takeBack = opts.takeBackFromMesh === true;
    // WHY an injected list: the mesh carrier (mesh/files) keeps a longer secrets list than the GitHub path (design 5.7); the GitHub path passes nothing and behaves exactly as before
    this.isSecret = opts.isSecret ?? isNeverSyncPath;
    // TEST-ONLY escape hatch: lets a test plant hooks / fault-injection config in the sync repo.
    // Production never sets it; it switches off BOTH the trust check and the safe overrides.
    this.holdBack = opts.holdBack;
    this.oversizeLeavesSync = opts.oversizeLeavesSync === true;
    this.extraIgnores = opts.extraIgnores ?? [];
    this.gitDirName = opts.gitDirName ?? 'sync.git';
    this.neverPush = opts.neverPush === true;
    this.unsafeRepoForTests = opts.unsafeRepoForTests === true;
    // Injectable so tests can prove the quiet-fetch stop and the partial-pack
    // sweep without waiting minutes.
    this.fetchIdleMs = opts.fetchIdleMs ?? FETCH_IDLE_MS;
    this.tmpPackStaleMs = opts.tmpPackStaleMs ?? TMP_PACK_STALE_MS;
    this.deviceName = opts.deviceName;
    // Injected logger (service.ts threads its logFn through makeTransport), the
    // subsystem's existing pattern — default console.log mirrors service.ts's
    // own logFn default so an unwired construction still leaves a trace.
    this.log = opts.log ?? console.log;
    // App-token provider (github-client via service.ts). Optional + failure-
    // tolerant: null/throw simply means "no app token", and the invocation
    // falls back to the system credential helper unchanged.
    this.getAuthToken = opts.getAuthToken;
    this.onAuthRejected = opts.onAuthRejected;
    this.maxFileBytes = opts.maxFileBytes ?? MAX_SYNC_FILE_BYTES;
    // Injectable so tests can force a gc after a couple of syncs instead of 50.
    this.gcInterval = opts.gcInterval ?? DEFAULT_GC_INTERVAL;
    // A git *.lock older than this is treated as orphaned and reaped before a
    // sync (see reapStaleLocks). Default = GIT_TIMEOUT: every git call except
    // fetch is SIGTERM-killed by the exec timeout, so its lock cannot outlive it.
    // fetch has no fixed limit (fetchOrigin) but takes its ref locks only in its
    // last moments, held for milliseconds — a 5-minute-old lock is still dead.
    // Injectable so tests don't have to wait 5 real minutes.
    this.lockStaleMs = opts.lockStaleMs ?? GIT_TIMEOUT;
  }

  // Verdicts for sync folders already inspected, keyed by folder and invalidated when
  // the repo's config file changes — so the check costs one stat per git call.
  private trustCache = new Map<string, string>();

  /** Throws (plain-language, coded) when an existing <root>/.youcoded/sync.git is not
   *  one this app could have created. See repo-trust.ts for what "ours" means. */
  private async ensureTrusted(space: SyncSpace): Promise<void> {
    if (this.unsafeRepoForTests) return;
    const gd = this.gitDir(space);
    let sig = 'none';
    try {
      const l = await fs.promises.lstat(gd);
      let c = 'noconfig';
      try { const cs = await fs.promises.stat(path.join(gd, 'config')); c = `${cs.mtimeMs}:${cs.size}`; } catch { /* no config yet */ }
      sig = `${l.isDirectory() ? 'd' : 'x'}${l.isSymbolicLink() ? 'l' : ''}:${c}`;
    } catch { /* not created yet: inspectSyncRepo treats it as fine */ }
    if (this.trustCache.get(gd) === sig) return;
    const reason = await inspectSyncRepo(gd, space.root);
    if (reason) {
      this.log(`[sync] refusing untrusted sync repo at ${gd}: ${reason}`);
      throw untrustedRepoError(reason);
    }
    this.trustCache.set(gd, sig);
  }

  private gitDir(space: SyncSpace): string {
    return path.join(space.root, '.youcoded', this.gitDirName);
  }

  /** Remove orphaned git `*.lock` files before a sync so a space that was wedged
   *  by an interrupted write self-heals instead of failing forever.
   *
   *  WHY this is needed: git creates `index.lock` (and, during a ref update,
   *  `<ref>.lock`) at the start of every write and deletes it when done. If the
   *  git process dies in between — the 5-min exec timeout SIGTERM-killing a slow
   *  op, the app quitting, the machine sleeping, or a SECOND app instance racing
   *  the same sync.git (dev + built app both syncing ~/YouCoded/Personal, since
   *  the engine's single-flight is per-instance, not cross-process) — the lock is
   *  left behind. Git then refuses EVERY subsequent write ("Unable to create
   *  index.lock: File exists"), so the space stays broken until the file is
   *  deleted by hand. This is the same self-heal the two OTHER lock systems in
   *  this app already have (cas-write.ts's 30s age-break, sync-service.ts's
   *  pid-liveness check); the git transport was the only one missing it.
   *
   *  WHY age-gated (never remove a fresh lock): a lock younger than lockStaleMs
   *  might be held by a genuinely-live git — most plausibly a second instance
   *  mid-write. Deleting it would corrupt that write. The default threshold is
   *  GIT_TIMEOUT, so any lock we reap is older than the longest any live op
   *  holds one (exec-timed ops are killed by then; a long fetch only locks refs
   *  briefly at its end) — i.e. provably orphaned.
   *  Synchronous + best-effort: a reap failure must never itself break a sync. */
  private reapStaleLocks(space: SyncSpace): void {
    const gd = this.gitDir(space);
    const now = Date.now();
    const reapIfStale = (p: string): void => {
      try {
        if (now - fs.statSync(p).mtimeMs > this.lockStaleMs) fs.rmSync(p, { force: true });
      } catch { /* vanished or unreadable between listing and here — nothing to do */ }
    };
    // Top-level lock files: index.lock, HEAD.lock, config.lock, packed-refs.lock,
    // ORIG_HEAD.lock, shallow.lock, gc.log.lock, … Match any *.lock. (gc.pid is
    // deliberately NOT touched — it isn't a *.lock and git manages its own
    // staleness for it.)
    let top: string[];
    try { top = fs.readdirSync(gd); } catch { return; } // no repo dir yet → nothing to reap
    for (const name of top) if (name.endsWith('.lock')) reapIfStale(path.join(gd, name));
    // Ref-update locks live under refs/ (refs/heads/<b>.lock, refs/remotes/**,
    // refs/tags/…). A stale one wedges commits/pushes exactly like index.lock.
    const walkRefs = (dir: string, depth: number): void => {
      if (depth > 20) return; // refs nest shallowly; bound the walk defensively
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walkRefs(full, depth + 1);
        else if (e.name.endsWith('.lock')) reapIfStale(full);
      }
    };
    walkRefs(path.join(gd, 'refs'), 0);
  }

  /** WHY (card #377): the GitHub sign-in token is remembered for a while so a sync tick does not ask `gh` for it on every call. When git says that token was refused, the remembered copy is dropped so the next call picks up a renewed one. */
  private noteAuthRejected(r: ExecResult): void {
    if (r.tokenUsed && r.code !== 0 && classifyGitAuthFailure(r.stderr, true)) { try { this.onAuthRejected?.(); } catch { /* benign: dropping a remembered token must never fail a sync */ } }
  }

  private async git(space: SyncSpace, args: string[]): Promise<ExecResult> {
    // GIT_LITERAL_PATHSPECS: every path we pass is a real file name, never a
    // pattern. Without it a file named ":x" or "f[1].md" is read as pathspec
    // magic — the size-cap reset then missed ":big" and it was pushed
    // (2026-09-16 review F3).
    const baseEnv = { ...process.env, GIT_DIR: this.gitDir(space), GIT_WORK_TREE: space.root, GIT_LITERAL_PATHSPECS: '1' };
    // App token first, system helper otherwise (credentialedGitInvocation is a
    // no-op passthrough on null). getToken is cached upstream, so this does
    // not re-read disk / re-exec gh per git call.
    // Refuse a sync folder this app did not create BEFORE git reads anything from it.
    await this.ensureTrusted(space);
    const token = this.getAuthToken ? await this.getAuthToken().catch(() => null) : null;
    const inv = credentialedGitInvocation([...this.safeOverrides, ...DURABLE_WRITES, ...args], baseEnv, token);
    try {
      // Why maxBuffer 64MB: Node's default is only 1MB and it KILLS the child
      // when output exceeds it — on a big space that silently breaks history()
      // and the name-only file listings this class depends on.
      // WHY through the runner, not execFile (card #377): starting a program inside the main process stands the whole window still for a moment, and a sync tick starts hundreds.
      // The runner gives back the same result and the same error shape (`code`, `stdout`, `stderr`), so nothing below changes.
      const { stdout, stderr } = await execFileViaRunner('git', inv.args,
        { cwd: space.root, env: inv.env, timeout: GIT_TIMEOUT, maxBuffer: 64 * 1024 * 1024 });
      return { code: 0, stdout, stderr, tokenUsed: token != null };
    } catch (e: any) {
      const r: ExecResult = { code: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout || '', stderr: e.stderr || String(e), tokenUsed: token != null };
      this.noteAuthRejected(r);
      return r;
    }
  }

  /** `git fetch origin main`, stopped only when it goes quiet — never on a
   *  fixed clock (see FETCH_IDLE_MS). A stopped fetch reads like any other
   *  failed fetch: offline, silent, retried next cycle. */
  private async fetchOrigin(space: SyncSpace): Promise<ExecResult> {
    const baseEnv = { ...process.env, GIT_DIR: this.gitDir(space), GIT_WORK_TREE: space.root, GIT_LITERAL_PATHSPECS: '1' };
    await this.ensureTrusted(space);
    const token = this.getAuthToken ? await this.getAuthToken().catch(() => null) : null;
    const inv = credentialedGitInvocation([...this.safeOverrides, ...DURABLE_WRITES, 'fetch', '--progress', 'origin', 'main'], baseEnv, token);
    const tokenUsed = token != null;
    // WHY through the runner: see git(). `idleMs` + `tailBytes` give exactly what this function did by hand: stopped (SIGTERM) only when it goes quiet, and the end of the output kept.
    const r = await runProcess({ file: 'git', args: inv.args, cwd: space.root, env: inv.env as Record<string, string | undefined>, stdin: 'ignore', idleMs: this.fetchIdleMs, killSignal: 'SIGTERM', tailBytes: FETCH_STDERR_KEEP });
    const stalled = r.killed === 'idle';
    const stderrText = r.stderr.toString('utf8');
    // Progress lines are rewritten in place with \r; keep only real messages
    // so classifiers and any surfaced error see what git actually said.
    const said = stderrText.split(/[\r\n]+/).filter((l) => l.trim() && !PROGRESS_LINE.test(l.trim())).join('\n');
    const extra = r.spawnError ? `Error: ${r.spawnError.message}` : r.lost ? 'fetch stopped: the helper that runs git stopped' : undefined;
    const note = stalled ? `fetch stopped: no data for ${Math.round(this.fetchIdleMs / 1000)}s` : extra;
    const result: ExecResult = { code: r.spawnError || r.lost || stalled ? 1 : (r.code ?? 1), stdout: r.stdout.toString('utf8'), stderr: note ? `${said}\n${note}`.trim() : said, tokenUsed };
    this.noteAuthRejected(result);
    return result;
  }

  /** Delete partial downloads a dead fetch left behind (objects/pack/tmp_*).
   *  WHY: git leaves them when it is stopped mid-download; 49 stopped fetches
   *  left 6.7 GB of them on the Z13 (2026-10-05). Age-gated so a live fetch in
   *  another app copy is never touched. Best-effort, async. */
  private async reapStaleTmpPacks(space: SyncSpace): Promise<void> {
    const dir = path.join(this.gitDir(space), 'objects', 'pack');
    let names: string[];
    try { names = await fs.promises.readdir(dir); } catch { return; }
    const now = Date.now();
    for (const n of names) {
      if (!n.startsWith('tmp_')) continue;
      const p = path.join(dir, n);
      try {
        if (now - (await fs.promises.stat(p)).mtimeMs > this.tmpPackStaleMs) await fs.promises.rm(p, { force: true });
      } catch { /* raced away — nothing to do */ }
    }
  }

  /** Guard for LOCAL git ops (add/diff/commit/checkout/rev-parse…): exit 0
   *  passes; corruption throws coded repo-corrupt; anything else throws with
   *  the REAL stderr. WHY (2026-07-27 incident): the old shape returned benign
   *  results on failure — a corrupt repo reported "nothing to push" for three
   *  days while the panel showed green. Benign is now an explicit allowlist
   *  via the `benign` predicate, never the fallthrough.
   *
   *  Corruption is checked BEFORE the benign allowlist, not after: `benign`
   *  predicates test the WHOLE stderr while matchGitCorruption is LINE-based,
   *  so a multi-line stderr carrying both a benign line (e.g. an orphaned
   *  index.lock) AND a corruption line would otherwise be swallowed as benign
   *  and never reach the corruption check. That co-occurrence is exactly what
   *  a power-loss crash produces: an orphaned lock (not yet aged past
   *  lockStaleMs, so reapStaleLocks hasn't cleared it) sitting alongside a
   *  truncated loose object. Corruption must win that race every time. */
  private assertLocalOk(space: SyncSpace, op: string, r: ExecResult, benign?: (r: ExecResult) => boolean): void {
    if (r.code === 0) return;
    const corrupt = matchGitCorruption(r.stderr);
    if (corrupt) throwRepoCorrupt(space.id, op, corrupt);
    if (benign?.(r)) return;
    throw new Error(`Sync failed for ${space.id} (git ${op}): ${stderrTail(r.stderr)}`);
  }

  /** Corruption-only guard for PROBE ops whose non-zero exit is often expected
   *  (ahead/behind rev-list before origin/main exists). Keeps the probe's
   *  benign fallthrough but refuses to let corruption ride it. */
  private throwIfCorrupt(space: SyncSpace, op: string, r: ExecResult): void {
    if (r.code === 0) return;
    const corrupt = matchGitCorruption(r.stderr);
    if (corrupt) throwRepoCorrupt(space.id, op, corrupt);
  }

  /** Read one side of a conflicted file (stage 2 = ours, 3 = theirs) as raw
   *  BYTES. The string-returning git() helper must never be used for file
   *  CONTENT: utf8 decoding mangles binary files, and a too-small buffer cap
   *  rejects large ones. Returns null when the stage doesn't exist (e.g. the
   *  file is a remote-only add). WHY the maxBuffer must stay ≥ maxFileBytes:
   *  the conflict loop treats null as "no local version to preserve" and lets
   *  checkout --theirs overwrite the file — if this buffer were smaller than
   *  the sync size cap, a big-but-legal local edit would come back null and be
   *  silently DROPPED with no conflict copy. */
  /** Throws on failure: the caller checked the stage exists, so a failed read
   *  is an error, never "no version" (that dropped the conflict copy). */
  private async showStage(space: SyncSpace, stage: 2 | 3, rel: string): Promise<Buffer> {
    const env = { ...process.env, GIT_DIR: this.gitDir(space), GIT_WORK_TREE: space.root };
    await this.ensureTrusted(space);
    const { stdout } = await execFileBufferViaRunner('git', [...this.safeOverrides, 'show', `:${stage}:${rel}`], {
      cwd: space.root, env, timeout: GIT_TIMEOUT,
      maxBuffer: this.maxFileBytes + 1024 * 1024,
    });
    return stdout;
  }

  async init(space: SyncSpace): Promise<void> {
    const gd = this.gitDir(space);
    // WHY here: every way the older sync picks a folder up passes through init, and it must not run one git command on the Mesh's history first. A failure stops this folder's sync, loudly.
    if (this.takeBack) await takeBackFromMesh(space.root);
    // An existing sync.git is adopted only if it looks like one this app made.
    await this.ensureTrusted(space);
    if (!fs.existsSync(path.join(gd, 'HEAD'))) {
      fs.mkdirSync(gd, { recursive: true });
      await this.git(space, ['init', '--initial-branch=main']);
      await this.git(space, ['config', 'user.name', `YouCoded Sync (${this.deviceName})`]);
      await this.git(space, ['config', 'user.email', 'sync@youcoded.local']);
      // Byte-faithful storage: `* -text` disables ALL end-of-line conversion so
      // bytes round-trip identically on every platform. Fix: the earlier
      // `* text=auto` OVERRODE core.autocrlf=false and re-introduced LF→CRLF on
      // Windows checkout — a sync tool must never rewrite the user's line endings.
      // Set via repo-local info/attributes (never a .gitattributes in the user's tree).
      await this.git(space, ['config', 'core.autocrlf', 'false']);
      // WHY: the phone's git is built with an empty template folder, so `git init` leaves no info/ and the
      // writes below failed with ENOENT ("Couldn't sync" on Android). Desktop git makes it; make it here too.
      await fs.promises.mkdir(path.join(gd, 'info'), { recursive: true });
      await fs.promises.writeFile(path.join(gd, 'info', 'attributes'), '* -text\n');
    }
    // info/exclude is OURS (rewritten on every init so ignore updates roll out).
    // The user's own .gitignore still applies on top for their repo, not ours.
    // WHY: also covers repos created earlier on a phone, where info/ never existed.
    // (async: init runs on the main process, which must never block — main-blocking-calls.test.ts)
    await fs.promises.mkdir(path.join(gd, 'info'), { recursive: true });
    await fs.promises.writeFile(path.join(gd, 'info', 'exclude'), [...DEFAULT_IGNORES, ...this.extraIgnores].join('\n') + '\n');
  }

  async hasRemote(space: SyncSpace): Promise<boolean> {
    const r = await this.git(space, ['remote', 'get-url', 'origin']);
    if (r.code === 0) return true;
    // WHY (2026-09-16, sync.md): a repo damaged badly enough that git refuses to
    // open it (zero-byte HEAD, truncated config) also cannot answer this probe,
    // and "no remote" was the only reading it got. The engine then went to
    // provision a remote FIRST — which offline or signed-out throws "Not
    // connected to GitHub" every cycle before any corruption-guarded op runs —
    // so a crashed repo on an offline device never reached the repair that
    // needs no network at all. Classify corruption here, where it first shows.
    this.throwIfCorrupt(space, 'remote get-url', r);
    return false;
  }

  async setRemote(space: SyncSpace, url: string): Promise<void> {
    if (this.neverPush) throw new Error('the Mesh history never has a remote');
    const existing = await this.git(space, ['remote', 'get-url', 'origin']);
    if (existing.code === 0) await this.git(space, ['remote', 'set-url', 'origin', url]);
    else await this.git(space, ['remote', 'add', 'origin', url]);
  }

  /** Stage everything, unstage+exclude oversize files, commit, push. */
  async push(space: SyncSpace, message: string, opts?: { pushOnly?: PushOnlyOptions }): Promise<PushResult> {
    const po = opts?.pushOnly;
    // WHY checked here too: the refspec below is built from this name, so only a well-formed backup branch may ever reach it (never `main`, never a branch of someone else).
    if (po && !isBackupBranch(po.branch)) throw new Error(`Backup push refused for ${space.id}: not a backup branch name`);
    this.reapStaleLocks(space); // heal an orphaned lock from a crashed prior write
    const add = await this.stageAll(space);
    this.assertLocalOk(space, 'add', add, isLockContended);
    // Deliberately NO early return here on a lock-contended `add` (contrast
    // pull()'s add guard below, which DOES early-return): if
    // `add` loses the lock race, nothing NEW gets staged this cycle, but a
    // PRIOR cycle's commit(s) may still be sitting locally unpushed. Falling
    // through lets that backlog reach `git push` below and go out — the
    // honest result is {pushed:true, commit:undefined}, since nothing
    // committed THIS cycle but something real still shipped. `commit` being
    // undefined self-clears next cycle once the lock is gone. Do not "fix"
    // this into an early return — that would strand already-committed work
    // behind a transient lock that has nothing to do with it.
    const oversize = await this.unstageOversize(space);
    if (this.lastLeftSync.length) message = `${message}\n\n${await this.leftSyncNote(space, this.lastLeftSync)}`;
    // Files already excluded (by this cycle's pull, or an earlier one) are no
    // longer staged, so unstageOversize alone never reports them — a NEW big
    // file was never shown to the user (2026-09-16 review F1).
    for (const f of await this.excludedOversize(space)) if (!oversize.includes(f)) oversize.push(f);
    const staged = await this.git(space, ['diff', '--cached', '--name-only']);
    this.assertLocalOk(space, 'diff', staged);
    let commit: string | undefined;
    if (staged.stdout.trim().length > 0) {
      const c = await this.git(space, ['commit', '-m', message]);
      // THE 2026-07-27 bug site: this used to `return {pushed:false}` on ANY
      // failure — indistinguishable from "nothing to push", so a corrupt repo
      // synced "green" forever. Benign allowlist (isCommitBenign): a commit
      // race where another cycle already committed the staged set ("nothing
      // to commit"), OR a live writer still holding index.lock — same rule as
      // the `add` guard above, so losing the lock race here vs. there no
      // longer decides silent-vs-throw.
      this.assertLocalOk(space, 'commit', c, isCommitBenign);
      // assertLocalOk passing only proves the failure was BENIGN, not that a
      // commit happened. If it was benign because HEAD is stale-locked
      // (isLockContended), the staged edits are STILL uncommitted — reading
      // `rev-parse HEAD` below would return the PRIOR sha, and that truthy
      // value would bypass the `!commit` nothing-to-push shortcut further
      // down, returning {pushed:true} while none of the user's changes
      // actually pushed. Only the "nothing to commit" half of isCommitBenign
      // is safe to fall through on — there, HEAD already IS the right commit.
      if (c.code !== 0 && isLockContended(c)) return { pushed: false, contacted: false, oversize };
      const head = await this.git(space, ['rev-parse', 'HEAD']);
      this.assertLocalOk(space, 'rev-parse', head);
      commit = head.stdout.trim();
    }
    // WHY neverPush (switch-over, old and new never mix on GitHub): a Mesh history that somehow carries an `origin` (the older sync's repository) must still never be pushed to it
    if (this.neverPush || !(await this.hasRemote(space))) return { pushed: false, contacted: false, commit, oversize };
    // WHY the tip differs in backup mode: the commits already sent are those on the backup branch (or, before its first push, on `main` as of the last two-way sync); folding or counting against
    // `origin/main` would re-send, or worse rewrite, what the branch already holds and make GitHub reject the next push.
    const tip = po ? await this.backupTip(space, po.branch) : 'origin/main';
    const ahead = await this.git(space, ['rev-list', '--count', `${tip}..main`]);
    // origin/main may not exist yet (first push) — rev-list fails benignly;
    // push anyway. Corruption must not ride that fallthrough.
    this.throwIfCorrupt(space, 'rev-list', ahead);
    if (ahead.code === 0 && ahead.stdout.trim() === '0' && !commit) {
      if (!po) return { pushed: false, contacted: false, oversize };
      // WHY asked at GitHub in backup mode: "nothing new to send" is only a good answer if GitHub really holds this device's tip; the answer also lets an idle device's "last upload" time move on (it would otherwise turn amber after 48 hours of nothing to do).
      const seen = await this.remoteBackupState(space, po.branch);
      if (seen === 'same') return { pushed: false, contacted: true, oversize };
      if (seen === 'unreachable') return { pushed: false, contacted: false, oversize };
      // 'different': GitHub's branch is not this tip (a repair rebuilt the history, or the tracking ref is stale): fall through to the push, which heals or fails loudly
    }
    // Last line of defence for the size cap — see dropOversizeFromOutgoing.
    const drop = await this.dropOversizeFromOutgoing(space, tip);
    for (const f of drop.held) if (!oversize.includes(f)) oversize.push(f);
    if (drop.commit) commit = drop.commit;
    if (!drop.send) return { pushed: false, contacted: false, commit: drop.commit, oversize };
    if (po) return this.pushBackup(space, po, commit, oversize);
    const p = await this.git(space, ['push', '-u', 'origin', 'main']);
    if (p.code !== 0) {
      // Non-fast-forward: another device pushed first. Merge, then push again.
      // The recovery pull's outcome MUST be surfaced on the result: it applies
      // the peer's changes, and discarding it made those changes invisible to
      // the engine's event (updated:false → no materialize sweep, no discovery,
      // no conflict notice) until some unrelated later pull — a stale-resume /
      // forked-transcript hazard on conversations (2026-07-15 review finding).
      const recovery = await this.pull(space);
      // The recovery pull made its own snapshot commit, so re-check before resending.
      const again = await this.dropOversizeFromOutgoing(space, 'origin/main');
      for (const f of again.held) if (!oversize.includes(f)) oversize.push(f);
      if (again.commit) commit = again.commit;
      if (!again.send) return { pushed: false, contacted: recovery.contacted === true, commit, oversize, updated: recovery.updated, conflictCopies: recovery.conflictCopies };
      const retry = await this.git(space, ['push', '-u', 'origin', 'main']);
      if (retry.code !== 0) {
        // An auth-refused push must SURFACE (engine error event → red dot +
        // Reconnect CTA), never return a silent pushed:false — an expired
        // token would otherwise look like "nothing to push" forever.
        const auth = classifyGitAuthFailure(retry.stderr, retry.tokenUsed);
        if (auth) throwAuthFailure(auth);
        this.throwIfCorrupt(space, 'push', retry);
        // Offline stays silent by design, and so does "nothing to
        // push yet" (a fresh space with zero commits ever — git refuses the
        // push because local `main` doesn't exist as a ref at all). Every
        // OTHER push refusal (deleted repo, server-side hook, …) surfaces with
        // the real stderr.
        // WHY the third case (2026-10-05): "the remote has work you do not have"
        // right after a recovery pull that never finished downloading is not a
        // new problem — it is that same unfinished download, and the next cycle
        // retries it. Surfacing it showed a red "Couldn't sync" with git's
        // "use git pull" advice, which nobody using this app can act on.
        const behindAfterFailedFetch = recovery.contacted !== true && NON_FAST_FORWARD.test(retry.stderr);
        if (!isNetworkFailureStderr(retry.stderr) && !NOTHING_TO_PUSH_YET.test(retry.stderr) && !behindAfterFailedFetch) {
          throw new Error(`Sync push failed for ${space.id}: ${stderrTail(retry.stderr)}`);
        }
      }
      // Contact is either the retry landing or the recovery pull's fetch
      // having reached origin — an offline retry after an offline fetch is
      // the one case that must NOT read as contact (see PushResult.contacted).
      return { pushed: retry.code === 0, contacted: retry.code === 0 || recovery.contacted === true, commit, oversize, updated: recovery.updated, conflictCopies: recovery.conflictCopies };
    }
    return { pushed: true, contacted: true, commit, oversize };
  }

  /** Machine-readable lines for the commit message: the other devices read them to say which file stopped syncing and why ("file-over-limit: {path,size}"). */
  private async leftSyncNote(space: SyncSpace, paths: string[]): Promise<string> {
    const lines: string[] = [];
    for (const p of paths) { let size = 0; try { size = (await fs.promises.stat(path.join(space.root, p))).size; } catch { /* benign: gone since; the size is only for the note */ } lines.push(`file-over-limit: ${JSON.stringify({ p, s: size })}`); }
    return lines.join('\n');
  }
  private async unstageOversize(space: SyncSpace): Promise<string[]> {
    const staged = (await this.git(space, ['diff', '--cached', '--name-only', '-z'])).stdout
      .split('\0').filter(Boolean);
    // WHY async + bounded (2026-10-22 freeze hunt): this was one blocking statSync per staged file on
    // every sync cycle of every space (thousands after a big first sync). Stats now run off the main
    // thread, 16 at a time; results keep staged order, so `oversize` is identical to before.
    const isOver = await mapLimit(staged, 16, async (rel) => {
      try { return (await fs.promises.stat(path.join(space.root, rel))).size > this.maxFileBytes; }
      catch { return false; /* deleted while staging — fine */ }
    });
    const oversize: string[] = staged.filter((_, i) => isOver[i]);
    this.lastLeftSync = [];
    if (oversize.length && this.oversizeLeavesSync) {
      // WHY (fourth live run, E1): `reset` here left the file's OLD version in the history, so the other devices kept a stale smaller version (a 30 MB prefix of a 100 MB file) as if it were current. A file that was already tracked is now removed from the
      // history (it stays in this folder); one that was never tracked is simply left out. No exclude line: the file goes back in by itself the day it is under the limit again.
      // WHY the last commit's own list and not a "modified" filter (review): a rename or a type change of an over-limit file is not a plain modification, and its old version must leave the history too
      const tracked = new Set((await this.git(space, ['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...oversize])).stdout.split('\0').filter(Boolean));
      const leaving = oversize.filter((f) => tracked.has(f)); const fresh = oversize.filter((f) => !tracked.has(f));
      if (leaving.length) { this.assertLocalOk(space, 'rm', await this.git(space, ['rm', '--cached', '-q', '--', ...leaving]), isLockContended); this.lastLeftSync = leaving; }
      if (fresh.length) this.assertLocalOk(space, 'reset', await this.git(space, ['reset', '-q', '--', ...fresh]), isLockContended);
      return oversize;
    }
    if (oversize.length) {
      // Checked since 2026-09-16: this result used to be ignored, so a reset
      // that lost an index.lock race let the oversize files ride into the
      // commit. A lock race is still benign here — dropOversizeFromOutgoing
      // strips anything that slips through before it can be pushed.
      const reset = await this.git(space, ['reset', '-q', '--', ...oversize]);
      this.assertLocalOk(space, 'reset', reset, isLockContended);
      // Persist the exclusion so the watcher doesn't re-stage it every cycle —
      // DEDUPED, because exclude only silences UNTRACKED files: a TRACKED file
      // that grew past the cap is re-staged by `git add -A` on every sync, and
      // an unconditional append grew info/exclude without bound at poll cadence.
      const excludePath = path.join(this.gitDir(space), 'info', 'exclude');
      // WHY: same as init() - info/ may not exist on a phone-created repo.
      await fs.promises.mkdir(path.dirname(excludePath), { recursive: true });
      // WHY a per-file queue (review 2026-10-22): the read and the append are separated by an await
      // now, so two overlapping calls for one space could both see "line missing" and both append it.
      // Running them one at a time restores the old read-then-append atomicity within this process.
      const prev = excludeQueues.get(excludePath) ?? Promise.resolve();
      const run = prev.then(async () => {
        let have = new Set<string>();
        try { have = new Set((await fs.promises.readFile(excludePath, 'utf8')).split('\n')); } catch { /* fresh file */ }
        const fresh = oversize.map(excludeLineFor).filter(line => !have.has(line));
        if (fresh.length) await fs.promises.appendFile(excludePath, fresh.join('\n') + '\n');
      });
      const tail = run.catch(() => {});
      excludeQueues.set(excludePath, tail);
      void tail.then(() => { if (excludeQueues.get(excludePath) === tail) excludeQueues.delete(excludePath); });
      await run;
    }
    return oversize;
  }

  /** Over-cap files this device keeps out through info/exclude and that are
   *  still over the cap on disk. Our lines are the only ones starting with "/"
   *  (init rewrites the file to DEFAULT_IGNORES on every launch). */
  private async excludedOversize(space: SyncSpace): Promise<string[]> {
    let lines: string[] = [];
    try { lines = (await fs.promises.readFile(path.join(this.gitDir(space), 'info', 'exclude'), 'utf8')).split('\n'); } catch { return []; }
    const rels = lines.filter(l => l.startsWith('/')).map(pathFromExcludeLine);
    const over = await mapLimit(rels, 16, async (rel) => {
      try { return (await fs.promises.stat(path.join(space.root, rel))).size > this.maxFileBytes; } catch { return false; }
    });
    return rels.filter((_, i) => over[i]);
  }

  /** The size cap's LAST line of defence, run right before every push: if any
   *  unpublished commit carries a file over the cap, fold all unpublished
   *  commits into one whose over-cap files keep their last published version
   *  (or stay out, if never published). Returns the over-cap paths it held
   *  back that the push would have changed (`held`), the folded commit, and
   *  whether anything is left to `send` — false when the over-cap files were
   *  the whole change, or a live writer holds a lock (the state left behind
   *  heals on the next cycle).
   *
   *  WHY (2026-09-16): unstageOversize is not enough on its own — a second app
   *  copy syncing the same folder could re-stage a file between its reset and
   *  the commit. Six 54–107 MB transcripts were committed that way, and since a
   *  push sends every unpublished commit, the one GitHub refuses (>100 MiB)
   *  stopped this device uploading anything for 9 days. Checking what is about
   *  to be SENT, not what was staged, closes every such path at once.
   *
   *  Safe because it only rewrites commits that never left this device (the
   *  published tip is always the new parent, so peers never see a rewrite),
   *  the files on disk are never touched, and the folded commits stay in the
   *  reflog. */
  private async dropOversizeFromOutgoing(space: SyncSpace, tipRef = 'origin/main'): Promise<{ held: string[]; send: boolean; commit?: string }> {
    const hasMain = await this.git(space, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']);
    if (hasMain.code !== 0 || !hasMain.stdout.trim()) return { held: [], send: true }; // nothing committed yet
    const tip = await this.git(space, ['rev-parse', '--verify', '--quiet', `refs/remotes/${tipRef}`]);
    const hasTip = tip.code === 0 && !!tip.stdout.trim();
    // --filter=blob:limit=N omits blobs of N bytes or more; --filter-print-omitted
    // lists those with a leading "~". Only objects not already on GitHub are
    // scanned. (No --no-object-names: older git lacks it and the "~" lines
    // carry no name anyway.)
    const scan = await this.git(space, ['rev-list', '--objects',
      `--filter=blob:limit=${this.maxFileBytes + 1}`, '--filter-print-omitted',
      hasTip ? `${tipRef}..main` : 'main']);
    this.assertLocalOk(space, 'rev-list', scan);
    if (!scan.stdout.split('\n').some(l => l.startsWith('~'))) return { held: [], send: true };

    // Over-cap files this push would change: over the cap in main's tree
    // ("<mode> blob <oid> <size>\t<path>") AND different from the published
    // tip — a big file already on GitHub and untouched is not being held back.
    const tree = await this.git(space, ['ls-tree', '-r', '-l', '-z', 'main']);
    this.assertLocalOk(space, 'ls-tree', tree);
    let changed: Set<string> | null = null;
    if (hasTip) {
      const d = await this.git(space, ['diff', '--name-only', '-z', tipRef, 'main']);
      this.assertLocalOk(space, 'diff', d);
      changed = new Set(d.stdout.split('\0').filter(Boolean));
    }
    const held = tree.stdout.split('\0').filter(Boolean).flatMap(entry => {
      const tab = entry.indexOf('\t');
      const rel = entry.slice(tab + 1);
      const size = Number(entry.slice(0, tab).trim().split(/\s+/)[3]);
      return size > this.maxFileBytes && (!changed || changed.has(rel)) ? [rel] : [];
    });
    // A live writer holding a lock is the very race this guards against:
    // benign, skip this cycle (same rule as every other lock-taking op).
    const ok = (op: string, r: ExecResult) => { this.assertLocalOk(space, op, r, isLockContended); return r.code === 0; };

    if (hasTip) {
      // pull() merges before every push, so the published tip is always
      // contained. If it somehow isn't, folding would silently undo a peer's
      // changes — refuse loudly instead.
      const contained = await this.git(space, ['merge-base', '--is-ancestor', tipRef, 'main']);
      if (contained.code !== 0) {
        throw new Error(`Sync push failed for ${space.id}: a file over the ${Math.round(this.maxFileBytes / (1024 * 1024))} MB limit is waiting to upload, and this device has not merged the latest changes from your other devices yet.`);
      }
      // Soft reset: HEAD moves to the published tip, index and files stay.
      if (!ok('reset', await this.git(space, ['reset', '-q', '--soft', tipRef]))) return { held, send: false };
      if (held.length && !ok('reset', await this.git(space, ['reset', '-q', tipRef, '--', ...held]))) return { held, send: false };
    } else {
      // Never published: make main unborn again (index and files stay) and
      // leave the over-cap files out of the first commit entirely.
      if (!ok('update-ref', await this.git(space, ['update-ref', '-d', 'refs/heads/main']))) return { held, send: false };
      if (held.length && !ok('rm', await this.git(space, ['rm', '-q', '--cached', '--', ...held]))) return { held, send: false };
    }
    // Nothing left once the over-cap files are out? Then there is nothing to
    // commit or push. Checked explicitly: git words this several ways ("no
    // changes added to commit", "nothing added to commit but untracked files
    // present"), and treating those as failures showed a false "Couldn't
    // sync" (review F2); pushing anyway sent a hub signal for nothing (F11).
    const pending = await this.git(space, ['diff', '--cached', '--quiet']);
    if (pending.code !== 0 && pending.code !== 1) this.assertLocalOk(space, 'diff', pending);
    this.log(`sync-spaces: ${space.id}: combined unpublished commits to hold back ${held.length} file(s) over the size limit: ${held.join(', ')}`);
    if (pending.code === 0) return { held, send: false };
    const c = await this.git(space, ['commit', '-q', '-m', `sync from ${space.id} (unpublished changes combined; files over the size limit kept on this device)`]);
    if (!ok('commit', c)) return { held, send: false }; // staged; the next cycle commits and pushes it
    const head = await this.git(space, ['rev-parse', 'HEAD']);
    this.assertLocalOk(space, 'rev-parse', head);
    return { held, send: true, commit: head.stdout.trim() };
  }

  /** The ref the backup push counts from: this device's own backup branch as GitHub last confirmed it, else `origin/main` (everything on it reached GitHub through the last two-way sync). */
  private async backupTip(space: SyncSpace, branch: string): Promise<string> {
    const r = await this.git(space, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
    return r.code === 0 && r.stdout.trim() ? `origin/${branch}` : 'origin/main';
  }

  private async remoteBranchSha(space: SyncSpace, branch: string): Promise<string | null> {
    const r = await this.git(space, ['ls-remote', 'origin', `refs/heads/${branch}`]);
    if (r.code !== 0) return null;
    return r.stdout.trim().split(/\s+/)[0] || null;
  }

  /** Does GitHub hold exactly this device's tip on its backup branch? */
  private async remoteBackupState(space: SyncSpace, branch: string): Promise<'same' | 'different' | 'unreachable'> {
    const r = await this.git(space, ['ls-remote', 'origin', `refs/heads/${branch}`]);
    if (r.code !== 0) return 'unreachable';
    const remote = r.stdout.trim().split(/\s+/)[0] ?? '';
    const local = await this.git(space, ['rev-parse', '--verify', '--quiet', 'main']);
    return remote && local.code === 0 && remote === local.stdout.trim() ? 'same' : 'different';
  }

  /** The upload-only push of the GitHub backup: `main:refs/heads/<branch>`, never forced, never followed by a pull. A refusal is LOUD (coded), never merged around. */
  private async pushBackup(space: SyncSpace, po: PushOnlyOptions, commit: string | undefined, oversize: string[]): Promise<PushResult> {
    // WHY here, right before the bytes leave: a repository that is public (or that nobody could confirm private) receives nothing, on every push (the check at GitHub's side is cached by the caller).
    await po.verifyBeforePush?.(space);
    const p = await this.git(space, ['push', 'origin', `main:refs/heads/${po.branch}`]);
    if (p.code === 0) return { pushed: true, contacted: true, commit, oversize };
    // WHY the one forced push (only this device writes its own backup branch): a repair that rebuilt the local history leaves every later plain push refused for ever. The lease is the last remote
    // ref we knew (the tracking ref; after a re-init, what GitHub shows right now), so a branch someone ELSE moved since stays loud. Only this branch, never `main`, never any other ref.
    if (NON_FAST_FORWARD.test(p.stderr)) {
      const known = await this.git(space, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${po.branch}`]);
      const expected = known.code === 0 && known.stdout.trim() ? known.stdout.trim() : await this.remoteBranchSha(space, po.branch);
      if (expected) {
        const heal = await this.git(space, ['push', `--force-with-lease=refs/heads/${po.branch}:${expected}`, 'origin', `main:refs/heads/${po.branch}`]);
        if (heal.code === 0) { this.log(`sync-spaces: backup heal: ${space.id} rewrote its own ${po.branch} after a rejected push (local history was rebuilt)`); return { pushed: true, contacted: true, commit, oversize }; }
      }
    }
    const auth = classifyGitAuthFailure(p.stderr, p.tokenUsed);
    if (auth) throwAuthFailure(auth);
    this.throwIfCorrupt(space, 'push', p);
    if (NOTHING_TO_PUSH_YET.test(p.stderr)) return { pushed: false, contacted: false, commit, oversize };
    if (isNetworkFailureStderr(p.stderr)) return { pushed: false, contacted: false, commit, oversize };   // offline is silent by design here too; the backup status shows the age of the last upload
    const err: Error & { syncErrorCode?: string } = new Error(`Backup push failed for ${space.id}: ${stderrTail(p.stderr)}`);
    if (NON_FAST_FORWARD.test(p.stderr)) err.syncErrorCode = BACKUP_PUSH_REJECTED_CODE;
    throw err;
  }

  /** Commit local pending, fetch, merge. Convergent conflict rule:
   *  REMOTE wins the canonical filename; LOCAL content is preserved as a
   *  visible conflict copy. Both devices converge to identical trees. */
  async pull(space: SyncSpace): Promise<PullResult> {
    this.reapStaleLocks(space); // heal an orphaned lock from a crashed prior write
    // Snapshot local changes first so merge never runs on a dirty tree.
    const add = await this.stageAll(space);
    this.assertLocalOk(space, 'add', add, isLockContended);
    // `add` is the FIRST lock-taking op in pull(), so it is the one that loses
    // a live-writer race first. If it fails, there is no staged snapshot of
    // the working tree and no way to know whether it's dirty — falling
    // through would let `merge` below run against a tree that may hold
    // uncommitted edits, exactly what this function's header comment ("...so
    // merge never runs on a dirty tree") promises never happens. Report the
    // honest benign result immediately and let the next poll cycle retry once
    // the lock clears — mirrors the same transient-lock-is-silent behavior at
    // every other lock-taking op in this file.
    if (add.code !== 0 && isLockContended(add)) return { updated: false, conflictCopies: [], contacted: false };
    await this.unstageOversize(space);
    const dirtyR = await this.git(space, ['diff', '--cached', '--name-only']);
    this.assertLocalOk(space, 'diff', dirtyR);
    const dirty = dirtyR.stdout.trim();
    if (dirty) {
      const snap = await this.git(space, ['commit', '-m', `local snapshot before merge (${this.deviceName})`]);
      // Same benign rule as push()'s commit — see isCommitBenign.
      this.assertLocalOk(space, 'commit', snap, isCommitBenign);
      // A lock-contended snapshot commit HERE is a genuinely different race
      // window than the `add` guard above — a writer can grab the lock in the
      // gap between `add` succeeding and this `commit` running — so this
      // guard stays reachable and still needed even with the early return
      // above. Falling through would violate the same "merge never runs on a
      // dirty tree" invariant: running merge dirty either corrupts the merge
      // result or (if git refuses) reaches the conflict block with zero
      // --diff-filter=U entries and throws "Sync merge could not complete",
      // misattributing a transient lock to a genuinely unmergeable space.
      // Report the honest benign result instead and let the next poll cycle
      // retry once the lock clears. "Nothing to commit" doesn't need this —
      // there the tree genuinely was clean already.
      if (snap.code !== 0 && isLockContended(snap)) return { updated: false, conflictCopies: [], contacted: false };
    }

    if (!(await this.hasRemote(space))) return { updated: false, conflictCopies: [], contacted: false };
    await this.reapStaleTmpPacks(space);
    const fetch = await this.fetchOrigin(space);
    if (fetch.code !== 0) {
      // Auth refusals must NOT masquerade as offline: "offline" is silent by
      // design, so an expired/revoked credential would read as a
      // healthy-but-idle device forever. Same for corruption (2026-07-30 spec).
      // Every remaining fetch failure keeps the never-block offline contract.
      const auth = classifyGitAuthFailure(fetch.stderr, fetch.tokenUsed);
      if (auth) throwAuthFailure(auth);
      this.throwIfCorrupt(space, 'fetch', fetch);
      return { updated: false, conflictCopies: [], contacted: false }; // offline — never block
    }
    // Every return below follows a fetch that exited 0: origin was reached,
    // whatever the local merge then decides. Stamped once here so no branch
    // below can forget it.
    const contacted = true;
    // Fix: a fresh device has no local `main` yet (nothing committed). `main..origin/main`
    // errors on an unborn branch, so adopt the remote wholesale on first sync — this is
    // what lets a second device actually receive the first device's push.
    const localMain = await this.git(space, ['rev-parse', '--verify', '--quiet', 'main']);
    this.throwIfCorrupt(space, 'rev-parse', localMain);
    const hasMain = localMain.code === 0;
    if (hasMain) {
      const behind = await this.git(space, ['rev-list', '--count', 'main..origin/main']);
      this.throwIfCorrupt(space, 'rev-list', behind);
      if (behind.code !== 0 || behind.stdout.trim() === '0') return { updated: false, conflictCopies: [], contacted };
    }
    // WHY (sync-safety 2026-09-23): checkout and merge silently replace files
    // git does not manage here — ignored untracked files (a fresh device's own
    // .env was overwritten by the remote's) and never-sync edits stageAll held
    // back. Save them before the remote lands, put them back after, on every
    // exit including a throw.
    const held = await this.holdUnmanaged(space, hasMain);
    let result: PullResult;
    try {
      // Only now, with every file saved, reset held-back secret edits to their
      // committed bytes so the merge does not refuse them.
      for (const f of held.files) {
        if (f.heldBack) this.assertLocalOk(space, 'checkout', await this.git(space, ['checkout', '--', f.rel]));
      }
      result = await this.applyOrigin(space, hasMain);
    } catch (e) {
      await this.restoreUnmanaged(space, held);
      throw e;
    }
    const kept = await this.restoreUnmanaged(space, held);
    return kept.length ? { ...result, conflictCopies: [...result.conflictCopies, ...kept] } : result;
  }

  /** Bring origin/main into the working tree: adopt it on a fresh device,
   *  otherwise merge with convergent conflict copies. */
  private async applyOrigin(space: SyncSpace, hasMain: boolean): Promise<PullResult> {
    const contacted = true;
    if (!hasMain) {
      const co = await this.git(space, ['checkout', '-B', 'main', 'origin/main']);
      // Used to return {updated:false} on failure — silent. A failed remote
      // adoption is a real error (corrupt local objects, unreadable remote tip).
      // checkout takes a lock too (it moves HEAD/refs), so the same transient
      // live-writer contention that's benign at `add`/`commit` must be benign
      // here as well — otherwise this would be the ONE lock-taking op still
      // hard-throwing on the exact condition the other two swallow.
      this.assertLocalOk(space, 'checkout', co, isLockContended);
      // assertLocalOk passing only proves the failure was benign, not that the
      // checkout ran — an unconditional {updated:true} would report success
      // for a checkout that never happened: the working tree still has none
      // of the remote's content and local `main` still doesn't exist. Report
      // the real outcome; the throw above still fires for anything that isn't
      // the benign lock case, so this stays honest without widening the
      // allowlist.
      return { updated: co.code === 0, conflictCopies: [], contacted };
    }

    // Fix: --allow-unrelated-histories covers the mainline "second device" case —
    // a device that enables sync on a space that ALREADY has content (e.g. the
    // Personal space in use on two machines) commits its own unrelated root, and
    // without this flag git refuses the merge ("refusing to merge unrelated
    // histories"), leaving both devices silently stuck forever. Conflicting files
    // still route through the convergent conflict-copy resolution below;
    // non-overlapping files simply union.
    const merge = await this.git(space, ['merge', '--no-edit', '--allow-unrelated-histories', 'origin/main']);
    if (merge.code === 0) return { updated: true, conflictCopies: [], contacted };

    // Conflicts: resolve each convergently.
    const copies: string[] = [];
    const keepLocal: { rel: string; bytes: Buffer }[] = [];
    try {
      const list = await this.git(space, ['diff', '--name-only', '--diff-filter=U', '-z']);
      this.assertLocalOk(space, 'diff', list);
      for (const rel of list.stdout.split('\0').filter(Boolean)) {
        // WHY: which sides have a version comes from the index in one checked
        // read. A failed probe used to mean "remote deleted it" (a deletion
        // pushed to every device) or "nothing of ours" (our copy dropped).
        const staged = await this.git(space, ['ls-files', '-u', '-z', '--', rel]);
        this.assertLocalOk(space, 'ls-files', staged);
        const sides = new Set(staged.stdout.split('\0').filter(Boolean).map((e) => e.split(/\s+/)[2]));
        if (sides.size === 0) throw new Error(`no conflict stages listed for ${rel}`);
        if (isNeverSyncPath(rel)) {
          // WHY: a "(from …)" copy of a secret would be a NEW file carrying
          // this device's secret into the merge commit. The repo takes the
          // remote side; the disk keeps this device's bytes (stageAll then
          // holds them back), exactly like a held-back secret edit.
          const ours = sides.has('2') ? await this.showStage(space, 2, rel) : null;
          if (sides.has('3')) {
            this.assertLocalOk(space, 'checkout', await this.git(space, ['checkout', '--theirs', '--', rel]));
            this.assertLocalOk(space, 'add', await this.git(space, ['add', '-f', '--', rel]));
          } else {
            this.assertLocalOk(space, 'rm', await this.git(space, ['rm', '--cached', '-q', '--', rel]));
          }
          if (ours) keepLocal.push({ rel, bytes: ours });
          continue;
        }
        // Stage 2 = ours (this device), stage 3 = theirs (remote). Content is
        // read as raw bytes via showStage so binary and >1MB files survive the
        // copy intact (utf8 strings would corrupt bytes; Node's 1MB default
        // buffer would reject big files).
        if (sides.has('2')) {
          const ours = await this.showStage(space, 2, rel);
          const copyRel = this.freeCopyName(space, rel);
          await fs.promises.mkdir(path.dirname(path.join(space.root, copyRel)), { recursive: true });
          await fs.promises.writeFile(path.join(space.root, copyRel), ours);
          this.assertLocalOk(space, 'add', await this.git(space, ['add', '--', copyRel]));
          copies.push(copyRel);
        }
        if (sides.has('3')) {
          // git writes theirs itself, so the canonical stays byte-faithful.
          this.assertLocalOk(space, 'checkout', await this.git(space, ['checkout', '--theirs', '--', rel]));
          this.assertLocalOk(space, 'add', await this.git(space, ['add', '--', rel]));
        } else {
          // Deleted remotely → deletion wins canonical (ours survives as the copy).
          this.assertLocalOk(space, 'rm', await this.git(space, ['rm', '--force', '--', rel]));
        }
      }
    } catch (e) {
      // WHY: a half-resolved merge leaves conflict markers in the user's files.
      // Abort restores the pre-merge tree; the next sync retries from clean.
      // Copies written so far are removed too — the retry writes them again,
      // and leaving them would pile up duplicates.
      await this.git(space, ['merge', '--abort']);
      for (const c of copies) await fs.promises.rm(path.join(space.root, c), { force: true });
      throw e;
    }
    const commit = await this.git(space, ['commit', '--no-edit']);
    if (commit.code !== 0) {
      // Merge could not complete — abort rather than leave a wedged repo, then
      // THROW so the engine emits an error event (red dot + message). The old
      // silent {updated:false} made a persistently unmergeable space look
      // healthy while it quietly stopped converging (2026-07-15 review finding).
      // The abort restores the pre-merge state, so the next sync retries clean.
      // NOTE: a *stale* index.lock can no longer be the cause of this failure —
      // pull() reaps orphaned locks before the merge runs (reapStaleLocks), so
      // the abort itself is never blocked by one. (Historically a lock-caused
      // commit failure made this abort a silent no-op — it needs index.lock too —
      // leaving the repo mid-merge; the pre-merge reap removes that hazard.)
      await this.git(space, ['merge', '--abort']);
      throw new Error(`Sync merge could not complete for ${space.id}: ${commit.stderr.trim() || 'git commit failed'}`);
    }
    for (const { rel, bytes } of keepLocal) await fs.promises.writeFile(path.join(space.root, rel), bytes);
    return { updated: true, conflictCopies: copies, contacted };
  }

  /** After Tier 1 pointed main at origin/main, make the disk match it without
   *  losing anything: a tracked file that differs keeps its local bytes as a
   *  "(from …)" copy, a missing one is restored (no deletion is inferred).
   *  Untracked files stay as they are and sync as new files. Never-sync files
   *  are left alone (stageAll keeps them frozen). Returns the copies made. */
  private async adoptTreeKeepingLocal(space: SyncSpace): Promise<string[]> {
    this.assertLocalOk(space, 'reset', await this.git(space, ['reset', '-q']));
    const diff = await this.git(space, ['diff', '--name-only', '-z', '--no-renames']);
    this.assertLocalOk(space, 'diff', diff);
    const copies: string[] = [];
    for (const rel of diff.stdout.split('\0').filter(Boolean)) {
      if (isNeverSyncPath(rel)) continue;
      let bytes: Buffer | null = null;
      try { bytes = await fs.promises.readFile(path.join(space.root, rel)); } catch { /* missing — restored below */ }
      if (bytes) {
        const copyRel = this.freeCopyName(space, rel);
        await fs.promises.writeFile(path.join(space.root, copyRel), bytes);
        copies.push(copyRel);
      }
      this.assertLocalOk(space, 'checkout', await this.git(space, ['checkout', '--', rel]));
    }
    return copies;
  }

  /** `add -A`, then take never-sync paths (secrets) back out of the index.
   *  WHY: info/exclude hides them only until a project's own .gitignore says
   *  `!.env`. `reset` (not `rm --cached`) returns each to its last committed
   *  state: a new secret stays untracked, and one an older version already
   *  published stays published but frozen — its edits, and its local deletion,
   *  never go out (a propagated deletion would erase it on other devices). */
  private async stageAll(space: SyncSpace): Promise<ExecResult> {
    // WHY before the add: a nested repository with no commit yet makes `add -A` fail altogether
    const repos = this.leaveOut ? await this.excludeRepositories(space) : [];
    const add = await this.git(space, ['add', '-A']);
    if (add.code !== 0) return add;
    if (this.leaveOut) await this.unstageLeftOut(space, repos);
    const staged = await this.git(space, ['diff', '--cached', '--name-only', '-z', '--no-renames']);
    this.assertLocalOk(space, 'diff', staged);
    const secret = staged.stdout.split('\0').filter((rel) => rel && this.isSecret(rel));
    if (secret.length) {
      const reset = await this.git(space, ['reset', '-q', '--', ...secret]);
      // Not lock-benign: a lost race here would let the secret into the commit.
      this.assertLocalOk(space, 'reset', reset);
    }
    // WHY after the secrets: a file whose size or time changed a moment ago may be half written; staging it would commit (and send) a partial file as the final one. It stays out of this commit only.
    const hold = this.holdBack ? await this.holdBack() : [];
    for (let i = 0; i < hold.length; i += 200) {
      const reset = await this.git(space, ['reset', '-q', '--', ...hold.slice(i, i + 200)]);
      this.assertLocalOk(space, 'reset', reset);
    }
    return add;
  }

  /** Every nested repository in the folder, hidden from `add -A` through this history's private ignore list. */
  private async excludeRepositories(space: SyncSpace): Promise<string[]> {
    const file = path.join(this.gitDir(space), 'info', 'exclude');
    const base = [...DEFAULT_IGNORES, ...this.extraIgnores];
    await fs.promises.writeFile(file, base.join('\n') + '\n');
    const others = await this.git(space, ['ls-files', '--others', '--exclude-standard', '-z']);
    this.assertLocalOk(space, 'ls-files', others);
    // git names a repository it would have to embed as a folder ("name/")
    const found = others.stdout.split('\0').filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1));
    const known: string[] = [];
    for (const dir of this.leaveOut!.repositories()) if (await fs.promises.lstat(path.join(space.root, dir, '.git')).then(() => true, () => false /* benign: no longer a repository */)) known.push(dir);
    const repos = [...new Set([...found, ...known])];
    if (repos.length) await fs.promises.writeFile(file, [...base, ...repos.map((r) => `${excludeLineFor(r)}/`)].join('\n') + '\n');
    return repos;
  }

  /** After `add -A`: take links (and repositories an older history recorded as one entry) out of what would be committed, and put everything at or under a left-out name back to its last committed
   *  state. WHY the last state and never a removal: a file or folder that turned into a shortcut must not reach the other devices as a deletion. */
  private async unstageLeftOut(space: SyncSpace, repos: string[]): Promise<void> {
    const links = async (): Promise<Map<string, LeftOut['why']>> => {
      const listed = await this.git(space, ['ls-files', '-s', '-z']);
      this.assertLocalOk(space, 'ls-files', listed);
      const found = new Map<string, LeftOut['why']>();
      for (const rec of listed.stdout.split('\0')) if (rec.startsWith('120000 ') || rec.startsWith('160000 ')) found.set(rec.slice(rec.indexOf('\t') + 1), rec.startsWith('1200') ? 'link' : 'repository');
      return found;
    };
    const found = await links();
    const held = [...new Set([...found.keys(), ...repos])];
    for (let i = 0; i < held.length; i += 200) this.assertLocalOk(space, 'reset', await this.git(space, ['reset', '-q', '--', ...held.slice(i, i + 200)]));
    // one an older history already holds stays in the index after the reset: it leaves the history (receivers never wrote it from here, and leave theirs alone)
    const still = found.size ? [...(await links()).keys()] : [];
    for (let i = 0; i < still.length; i += 200) this.assertLocalOk(space, 'rm', await this.git(space, ['rm', '--cached', '-q', '-f', '--', ...still.slice(i, i + 200)]));
    this.lastLeftOut = [...[...found].map(([p, why]) => ({ path: p, why })), ...repos.filter((r) => !found.has(r)).map((p) => ({ path: p, why: 'repository' as const }))];
  }

  /** Save every local file the incoming remote could replace without git
   *  treating it as a local change: untracked files (ignored ones — stageAll
   *  staged the rest) and held-back never-sync edits (pull resets those to
   *  their committed bytes after this returns, so the merge does not refuse).
   *  Copies go under the git dir, so a crash mid-merge cannot lose them, and
   *  nothing in the tree changes here — a failed save stops the pull first. */
  private async holdUnmanaged(space: SyncSpace, hasMain: boolean): Promise<HeldFiles> {
    const names = async (args: string[]) => {
      const r = await this.git(space, args);
      this.assertLocalOk(space, args[0], r);
      return r.stdout.split('\0').filter(Boolean);
    };
    const dir = path.join(this.gitDir(space), 'youcoded-held', `${Date.now()}-${process.pid}`);
    const incoming = hasMain
      ? await names(['diff', '--name-only', '-z', '--no-renames', 'HEAD', 'origin/main'])
      : await names(['ls-tree', '-r', '--name-only', '-z', 'origin/main']);
    if (incoming.length === 0) return { dir, files: [] };
    const tracked = new Set(await names(['ls-files', '-z']));
    const edited = new Set(await names(['diff', '--name-only', '-z', '--no-renames']));
    const files: HeldFiles['files'] = [];
    for (const rel of incoming) {
      const heldBack = tracked.has(rel) && edited.has(rel) && isNeverSyncPath(rel);
      if (tracked.has(rel) && !heldBack) continue;
      const full = path.join(space.root, rel);
      let saved = false;
      try {
        if (!(await fs.promises.lstat(full)).isFile()) continue; // a folder or link: git refuses, nothing replaced
        await fs.promises.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
        await fs.promises.copyFile(full, path.join(dir, rel));
        saved = true;
      } catch (e: any) {
        if (e?.code !== 'ENOENT') throw e; // could not save it: do not let the remote land
        if (!heldBack) continue; // absent — nothing to keep
        // A held-back local DELETION: remember it so the file stays deleted.
      }
      files.push({ rel, saved, heldBack });
    }
    return { dir, files };
  }

  /** Put held files back after the remote landed. A secret keeps this
   *  device's bytes at its own name (a copy would be a second secret file);
   *  anything else follows the conflict rule — remote keeps the name, local
   *  becomes a "(from …)" copy. Returns the copies made. The saved copies are
   *  deleted only when every file was put back. */
  private async restoreUnmanaged(space: SyncSpace, held: HeldFiles): Promise<string[]> {
    const copies: string[] = [];
    let intact = true;
    for (const { rel, saved } of held.files) {
      const full = path.join(space.root, rel);
      try {
        const bytes = saved ? await fs.promises.readFile(path.join(held.dir, rel)) : null;
        let now: Buffer | null = null;
        try { now = await fs.promises.readFile(full); } catch { /* absent */ }
        if (bytes === null) { if (now !== null) await fs.promises.rm(full); continue; }
        if (now !== null && now.equals(bytes)) continue;
        let target = full;
        if (now !== null && !isNeverSyncPath(rel)) {
          const copyRel = this.freeCopyName(space, rel);
          copies.push(copyRel);
          target = path.join(space.root, copyRel);
        }
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(target, bytes);
      } catch (e) {
        intact = false;
        this.log(`sync-spaces: ${space.id}: could not put back ${rel}; a saved copy stays in ${held.dir}: ${(e as Error).message}`);
      }
    }
    if (intact) await fs.promises.rm(held.dir, { recursive: true, force: true });
    return copies;
  }

  private freeCopyName(space: SyncSpace, rel: string): string {
    let candidate = conflictCopyName(rel, this.deviceName, new Date());
    let i = 2;
    while (fs.existsSync(path.join(space.root, candidate))) {
      candidate = conflictCopyName(rel, `${this.deviceName} ${i++}`, new Date());
    }
    return candidate;
  }

  async history(space: SyncSpace, limit = 50): Promise<SpaceVersion[]> {
    const r = await this.git(space, ['log', `--max-count=${limit}`, '--format=%H%x1f%cI%x1f%s']);
    if (r.code !== 0) return [];
    return r.stdout.split('\n').filter(Boolean).map(line => {
      const [commit, date, message] = line.split('\x1f');
      return { commit, date, message };
    });
  }

  private gcCounterFile(space: SyncSpace): string {
    // Lives NEXT TO sync.git in the hidden dir — NOT in config.json, which is
    // per-user/syncable; a maintenance counter is strictly per-device state.
    return path.join(space.root, '.youcoded', 'gc-counter');
  }

  /** Increment the persisted per-space sync counter and, every Nth sync, run a
   *  LOCAL `git gc --auto --quiet`. The hidden repos grow unbounded from
   *  append-only transcript re-commits with no repack; this reclaims local disk
   *  and keeps push sizes sane. WHY this is safe: `git gc` only repacks THIS
   *  device's objects — it NEVER rewrites history (no force-push, no
   *  filter-branch), so it can never desync a peer. Best-effort throughout: a
   *  gc failure is swallowed (it just retries in another N syncs) and this
   *  method never throws, so maintenance can't break a sync. */
  async maybeGc(space: SyncSpace): Promise<void> {
    const file = this.gcCounterFile(space);
    let prev = 0;
    try { prev = parseInt(fs.readFileSync(file, 'utf8').trim(), 10); } catch { /* missing/corrupt → 0 */ }
    const { counter, shouldGc } = nextGcCounter(prev, this.gcInterval);
    // Persist the incremented counter FIRST, even if gc then fails, so we don't
    // retry gc every single sync after one failure.
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, String(counter));
    } catch { /* can't persist → next sync recomputes from stale/absent file, harmless */ }
    if (!shouldGc) return;
    try {
      // Inherits GIT_DIR/GIT_WORK_TREE via git(); --auto lets git skip if the
      // repo doesn't actually need repacking, --quiet suppresses progress noise.
      await this.git(space, ['gc', '--auto', '--quiet']);
    } catch { /* best-effort; retries in another N syncs */ }
  }

  /** True when `sha` is a commit whose whole file tree is present locally.
   *  (`--missing=print` marks every absent object with "?"; one tree, not
   *  history, so it stays fast on large spaces.) */
  private async isCompleteTip(space: SyncSpace, sha: string): Promise<boolean> {
    const r = await this.git(space, ['rev-list', '--objects', '--missing=print', '--no-walk', sha]);
    return r.code === 0 && !r.stdout.split('\n').some((l) => l.startsWith('?'));
  }

  /** Newest entry in `ref`'s reflog (other than `skip`) whose tree is complete,
   *  or null. Read straight from the log file: git refuses to list a reflog
   *  whose current value is a missing object, which is the case here. */
  private async newestCompleteReflogEntry(space: SyncSpace, ref: string, skip: string): Promise<string | null> {
    let text: string;
    try { text = await fs.promises.readFile(path.join(this.gitDir(space), 'logs', ref), 'utf8'); } catch { return null; }
    const seen = new Set([skip]);
    let tried = 0;
    // "<old> <new> <who> <when>\t<message>", oldest first.
    for (const line of text.split('\n').reverse()) {
      const sha = line.split(' ')[1];
      if (!sha || !/^[0-9a-f]{40,64}$/.test(sha) || seen.has(sha)) continue;
      seen.add(sha);
      if (await this.isCompleteTip(space, sha)) return sha;
      if (++tried >= 20) break; // bounded: damage is recent; deep reflogs are not walked
    }
    return null;
  }

  /** Step damaged branch tips back to their last complete save point, then
   *  download only what is missing since then. Returns what it did (for the log).
   *
   *  WHY (2026-10-05 Z13): a power cut emptied the newest commit, which was
   *  both `main` and `origin/main`. Tier 1 needed `origin/main` readable, so
   *  repair fell to Tier 2 and re-downloaded all 2.6 GB of history — although
   *  every older object was intact and the lost commit was already on GitHub.
   *  Stepping back one save point and fetching took 43 objects and seconds.
   *
   *  `main` is restored to its exact pre-crash commit when that commit comes
   *  back from GitHub (it was pushed): the worktree matches it best, so the
   *  next sync merges without spurious conflict copies. Never touches the
   *  worktree; offline, it just leaves the rewound refs for the next sync. */
  private async rewindDamagedTips(space: SyncSpace): Promise<string[]> {
    const did: string[] = [];
    let lostMain: string | undefined;
    for (const ref of ['refs/remotes/origin/main', 'refs/heads/main']) {
      const cur = await this.git(space, ['rev-parse', '--verify', '--quiet', ref]);
      if (cur.code !== 0 || !cur.stdout.trim()) continue;
      const sha = cur.stdout.trim();
      if (await this.isCompleteTip(space, sha)) continue;
      const good = await this.newestCompleteReflogEntry(space, ref, sha);
      if (ref === 'refs/heads/main') {
        // No complete save point for main: leave it to Tier 1's adopt path.
        if (!good) continue;
        lostMain = sha;
      }
      // origin/main with no complete save point is simply dropped — the fetch
      // below recreates it, downloading only what local main lacks.
      const r = await this.git(space, good ? ['update-ref', ref, good] : ['update-ref', '-d', ref]);
      if (r.code === 0) did.push(`${ref} ${sha.slice(0, 8)} → ${good ? good.slice(0, 8) : 'removed'}`);
    }
    if (!did.length) return did;
    if ((await this.git(space, ['remote', 'get-url', 'origin'])).code !== 0) return did;
    const fetch = await this.fetchOrigin(space);
    if (fetch.code !== 0) { did.push('refetch failed (offline?) — next sync retries'); return did; }
    did.push('refetched missing history');
    if (lostMain && await this.isCompleteTip(space, lostMain)) {
      if ((await this.git(space, ['update-ref', 'refs/heads/main', lostMain])).code === 0) {
        did.push(`main restored to ${lostMain.slice(0, 8)}`);
      }
    }
    return did;
  }

  /** Two-tier corruption repair (2026-07-30 spec §2). Resolves when healed;
   *  throws when even Tier 2 failed. NEVER touches the user's files — every
   *  write is under <root>/.youcoded/. The engine gates calls to once per
   *  space per launch.
   *
   *  Returns + logs a RepairOutcome trace (PR #276 review: this method used to
   *  discard the deleteZeroByteObjects count and log nothing, so post-hoc
   *  debugging couldn't tell whether a space healed surgically or was re-inited
   *  — and a .broken-* backup's origin was unexplainable). Logging only, no
   *  behavior change: the git/fs sequence below is byte-identical to before. */
  async repair(space: SyncSpace): Promise<RepairOutcome> {
    const gd = this.gitDir(space);
    // Trace fields, filled in as the tiers run. tier1Failure records WHY the
    // repair fell through to Tier 2 — the one fact the .broken-* backup alone
    // can never tell you.
    let zeroByteObjectsDeleted = 0;
    let tier1Failure: string | undefined;
    // ---- Tier 1: surgical; refetches only the gap when online, works offline ----
    if (fs.existsSync(path.join(gd, 'HEAD'))) {
      // Reap first: assertLocalOk's own comment above notes that a power-loss
      // crash's classic signature is an orphaned *.lock (not yet past
      // lockStaleMs) sitting alongside a truncated object — exactly the state
      // repair() is called to fix. Without this, the update-ref below hits
      // "Unable to create '...refs/heads/main.lock': File exists" against a
      // repo that's otherwise perfectly repairable, and a stale-but-provably-
      // dead lock (reapStaleLocks only removes locks older than lockStaleMs)
      // sends a Tier-1-fixable repo down the more destructive Tier 2 path.
      this.reapStaleLocks(space);
      zeroByteObjectsDeleted = deleteZeroByteObjects(gd);
      const rewound = await this.rewindDamagedTips(space);
      const tip = await this.git(space, ['rev-parse', '--verify', '--quiet', 'origin/main']);
      if (tip.code === 0) {
        const sha = tip.stdout.trim();
        // Closure check of the tip's commit and its WHOLE file tree (not just
        // the root tree, which let a missing file slip through to the next
        // push). NOT a full-history fsck — that times out on real repos (>2 min
        // on the Z13's Personal space); one tree lists in milliseconds.
        // Residual damage deeper in history fails the next push, but the
        // engine's launch-scoped healedSpaces guard means that failure does NOT
        // re-enter repair() this run — it forwards a plain repo-corrupt error.
        // Escalation to Tier 2 happens on the NEXT app launch.
        const commitOk = (await this.git(space, ['cat-file', 'commit', sha])).code === 0;
        const treeOk = commitOk && await this.isCompleteTip(space, sha);
        if (commitOk && treeOk) {
          // WHY (sync-safety 2026-09-23): the worktree matches THIS device's
          // last commit, not origin/main — a crash after a fetch but before
          // its merge leaves origin/main ahead of the disk. Resetting main to
          // origin/main then made the next add -A push that lag as edits: a
          // peer's new file deleted everywhere, a peer's deletion undone. Keep
          // a readable local tip so the next pull merges normally; only an
          // unreadable one is replaced, and then adoptTreeKeepingLocal below.
          const local = await this.git(space, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']);
          const localSha = local.code === 0 ? local.stdout.trim() : '';
          const localOk = !!localSha && await this.isCompleteTip(space, localSha);
          const upd = localOk ? local : await this.git(space, ['update-ref', 'refs/heads/main', sha]);
          // Delete the index: it may reference the just-deleted poison hashes.
          try { fs.rmSync(path.join(gd, 'index'), { force: true }); } catch { /* rebuilt anyway */ }
          const probe = await this.git(space, ['rev-parse', '--verify', 'HEAD']);
          if (upd.code === 0 && probe.code === 0) {
            const copies = localOk ? [] : await this.adoptTreeKeepingLocal(space);
            this.log(`sync-spaces: repair(${space.id}) tier=1 healed — ${localOk ? `kept local main ${localSha.slice(0, 8)}` : `main reset to origin/main ${sha.slice(0, 8)}, ${copies.length} differing file(s) kept as copies`}, ${zeroByteObjectsDeleted} zero-byte object(s) deleted${rewound.length ? `, ${rewound.join('; ')}` : ''}`);
            return { tier: 1, zeroByteObjectsDeleted };
          }
          tier1Failure = `update-ref/HEAD probe failed (update-ref exit ${upd.code}, probe exit ${probe.code})`;
        } else {
          tier1Failure = commitOk ? 'origin/main file tree incomplete' : 'origin/main commit unreadable';
        }
      } else {
        tier1Failure = 'origin/main unresolvable';
      }
    } else {
      tier1Failure = 'no HEAD — repo missing or hollow';
    }
    // ---- Tier 2: move the repo aside, start fresh ----
    // The worktree files and the GitHub remote are the two real sources of
    // truth; the hidden repo is just transport machinery. After the re-init,
    // the engine's normal cycle re-provisions the remote (ensureProvisioned →
    // setRemote: provisionGithubRemote treats an existing repo as SUCCESS) and
    // pull() adopts origin/main via its unborn-branch checkout — real ancestry,
    // so NO conflict-copy explosion.
    let backupPath: string | undefined;
    if (fs.existsSync(gd)) {
      backupPath = brokenBackupName(gd, new Date());
      fs.renameSync(gd, backupPath);
      pruneBrokenBackups(gd);
    }
    await this.init(space);
    this.log(
      `sync-spaces: repair(${space.id}) tier=2 re-init — Tier 1 fell through (${tier1Failure}), ` +
      `${zeroByteObjectsDeleted} zero-byte object(s) deleted, ` +
      `${backupPath ? `broken repo kept at ${path.basename(backupPath)}` : 'no repo dir to back up'}`,
    );
    return { tier: 2, zeroByteObjectsDeleted, tier1Failure, backupPath };
  }

  /** Recursive byte size of <root>/.youcoded/sync.git — feeds the engine's
   *  large-history warning. Bounded (entry cap) and best-effort: returns 0 on
   *  any error or a missing repo, and returns whatever was summed so far if the
   *  walk trips its bound (a partial-but-nonzero size still trips the warning). */
  async gitDirSizeBytes(space: SyncSpace): Promise<number> {
    // WHY async walk (2026-09-10): this runs from the engine's 120 s poll for
    // every space; readdirSync/statSync over a large .git held the main thread
    // for the whole walk. Same caps, same symlink rule, off the event loop.
    const root = this.gitDir(space);
    let total = 0;
    let visited = 0;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (visited >= SIZE_WALK_MAX_ENTRIES || depth > SIZE_WALK_MAX_DEPTH) return;
      let entries: fs.Dirent[];
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (visited >= SIZE_WALK_MAX_ENTRIES) return;
        visited++;
        const full = path.join(dir, e.name);
        // Skip symlinks outright (never follow) — a defense the junction-cycle
        // depth cap backstops on Windows where isSymbolicLink misses junctions.
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) await walk(full, depth + 1);
        else if (e.isFile()) { try { total += (await fs.promises.stat(full)).size; } catch { /* raced away */ } }
      }
    };
    try {
      try { await fs.promises.access(root); } catch { return 0; }
      await walk(root, 0);
    } catch { return 0; }
    return total;
  }

  /** Folders git itself says are wholly ignored — info/exclude (DEFAULT_IGNORES
   *  + over-cap lines) AND every .gitignore in the project, negations included.
   *  WHY ask git instead of re-implementing gitignore: this is the exact
   *  authority stageAll uses, so the watcher can never disagree with what
   *  syncs (the 2026-09-29 report: a watcher list narrower than the sync list
   *  held ~249k watches on a project where ~2k entries actually sync).
   *  `--directory` reports a wholly ignored folder as ONE "dir/" entry without
   *  descending — cheap even over a huge .venv — and git recurses instead of
   *  collapsing when a folder holds a TRACKED file, so a folder with anything
   *  that still syncs is never returned. null on failure: the engine then keeps
   *  the scope it already has (name-only at startup), never watching less. */
  async ignoredDirs(space: SyncSpace): Promise<string[] | null> {
    const r = await this.git(space, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
    if (r.code !== 0) return null;
    return r.stdout.split('\0').filter(e => e.endsWith('/')).map(e => e.slice(0, -1));
  }
}
