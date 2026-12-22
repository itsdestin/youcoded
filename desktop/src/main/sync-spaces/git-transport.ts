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
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { DEFAULT_IGNORES, MAX_SYNC_FILE_BYTES, PERSONAL_KEPT_HERE, conflictCopyName, isNeverSyncPath, isPersonalKeptHere } from './guards';
import { nextGcCounter } from './gc-policy';
import { GITHUB_AUTH_ERROR_CODE } from '../github-client';
import { matchGitCorruption, isNetworkFailureStderr, stderrTail, REPO_CORRUPT_ERROR_CODE } from '../sync-error-classifier';
import { deleteZeroByteObjects, brokenBackupName, pruneBrokenBackups } from './repair';
import { mapLimit } from '../map-limit';
import { inspectSyncRepo, untrustedRepoError } from './repo-trust';

// Serialises info/exclude updates per file (see unstageOversize).
const excludeQueues = new Map<string, Promise<void>>();
import type { PullResult, PushResult, RepairOutcome, SpaceVersion, SyncSpace, SyncTransport } from './types';

const execFileAsync = promisify(execFile);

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

interface ExecResult { killed?: boolean; code: number; stdout: string; stderr: string; tokenUsed: boolean; }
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

const LEFTOVER_MERGE_MS = 5 * 60_000;
const SNAPSHOT_REFS = 'refs/youcoded/leftover';
const SNAPSHOT_KEEP_MS = 30 * 24 * 60 * 60_000;
// Holds the other side's commit while `git merge` may be writing files: a kill then leaves nothing else to find it by.
const MERGE_MARKER = 'youcoded-merging';

export class GitTransport implements SyncTransport {
  private deviceName: string;
  private maxFileBytes: number;
  private gcInterval: number;
  private lockStaleMs: number;
  private fetchIdleMs: number;
  private tmpPackStaleMs: number;
  private getAuthToken?: () => Promise<string | null>;
  private log: (m: string) => void;
  private unsafeRepoForTests = false;
  private get safeOverrides(): string[] { return this.unsafeRepoForTests ? [] : SAFE_GIT_OVERRIDES; }

  constructor(opts: { deviceName: string; maxFileBytes?: number; gcInterval?: number; lockStaleMs?: number; fetchIdleMs?: number; tmpPackStaleMs?: number; getAuthToken?: () => Promise<string | null>; log?: (m: string) => void; unsafeRepoForTests?: boolean }) {
    // TEST-ONLY escape hatch: lets a test plant hooks / fault-injection config in the sync repo.
    // Production never sets it; it switches off BOTH the trust check and the safe overrides.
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
    return path.join(space.root, '.youcoded', 'sync.git');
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

  private async git(space: SyncSpace, args: string[], extraEnv?: NodeJS.ProcessEnv): Promise<ExecResult> {
    // GIT_LITERAL_PATHSPECS: every path we pass is a real file name, never a
    // pattern. Without it a file named ":x" or "f[1].md" is read as pathspec
    // magic — the size-cap reset then missed ":big" and it was pushed
    // (2026-09-16 review F3).
    const baseEnv = { ...process.env, GIT_DIR: this.gitDir(space), GIT_WORK_TREE: space.root, GIT_LITERAL_PATHSPECS: '1', ...extraEnv };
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
      const { stdout, stderr } = await execFileAsync('git', inv.args,
        { cwd: space.root, env: inv.env, timeout: GIT_TIMEOUT, maxBuffer: 64 * 1024 * 1024 });
      return { code: 0, stdout, stderr, tokenUsed: token != null };
    } catch (e: any) {
      return { code: typeof e.code === 'number' ? e.code : 1, killed: !!(e.killed || e.signal), stdout: e.stdout || '', stderr: e.stderr || String(e), tokenUsed: token != null };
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
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let stalled = false;
      let idle: NodeJS.Timeout | undefined;
      const child = spawn('git', inv.args, { cwd: space.root, env: inv.env, stdio: ['ignore', 'pipe', 'pipe'] });
      const arm = () => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => { stalled = true; child.kill('SIGTERM'); }, this.fetchIdleMs);
      };
      arm();
      child.stdout.on('data', (d) => { stdout = (stdout + d).slice(-FETCH_STDERR_KEEP); arm(); });
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-FETCH_STDERR_KEEP); arm(); });
      const finish = (code: number, extra?: string) => {
        if (idle) clearTimeout(idle);
        // Progress lines are rewritten in place with \r; keep only real messages
        // so classifiers and any surfaced error see what git actually said.
        const said = stderr.split(/[\r\n]+/).filter((l) => l.trim() && !PROGRESS_LINE.test(l.trim())).join('\n');
        const note = stalled ? `fetch stopped: no data for ${Math.round(this.fetchIdleMs / 1000)}s` : extra;
        resolve({ code, stdout, stderr: note ? `${said}\n${note}`.trim() : said, tokenUsed });
      };
      child.on('error', (e) => finish(1, String(e)));
      child.on('close', (code) => finish(stalled ? 1 : (code ?? 1)));
    });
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
    const { stdout } = await execFileAsync('git', [...this.safeOverrides, 'show', `:${stage}:${rel}`], {
      cwd: space.root, env, timeout: GIT_TIMEOUT,
      encoding: 'buffer', maxBuffer: this.maxFileBytes + 1024 * 1024,
    });
    return stdout as unknown as Buffer;
  }

  async init(space: SyncSpace): Promise<void> {
    const gd = this.gitDir(space);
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
    const ignores = space.kind === 'personal' ? [...DEFAULT_IGNORES, ...PERSONAL_KEPT_HERE] : DEFAULT_IGNORES;
    await fs.promises.writeFile(path.join(gd, 'info', 'exclude'), ignores.join('\n') + '\n');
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
    const existing = await this.git(space, ['remote', 'get-url', 'origin']);
    if (existing.code === 0) await this.git(space, ['remote', 'set-url', 'origin', url]);
    else await this.git(space, ['remote', 'add', 'origin', url]);
  }

  private mergeMarker(space: SyncSpace): string {
    return path.join(this.gitDir(space), MERGE_MARKER);
  }

  private async abortMerge(space: SyncSpace): Promise<void> {
    const r = await this.git(space, ['merge', '--abort']);
    // Not thrown, the merge failure is the error to report; clearLeftoverMerge keeps the half merge from being committed.
    const stillMerging = r.code !== 0 && await fs.promises.access(path.join(this.gitDir(space), 'MERGE_HEAD')).then(() => true, () => false);
    if (stillMerging) this.log(`sync-spaces: ${space.id}: could not undo a failed merge: ${r.stderr.trim()}`);
    else await fs.promises.rm(this.mergeMarker(space), { force: true });
  }

  /** A merge left half done (failed abort, crash) has conflict markers in the files, and `add -A` would commit and
   *  send them. Undone once too old to be another copy of the app still resolving it; false means wait. */
  private async clearLeftoverMerge(space: SyncSpace): Promise<boolean> {
    const at = async (name: string) => (await fs.promises.stat(path.join(this.gitDir(space), name)).catch(() => null))?.mtimeMs; // benign: absent
    let since = await at('MERGE_HEAD') ?? await at(MERGE_MARKER);
    if (since === undefined) {
      // An older version of the app left no marker: a crash then shows only as conflicts in the index.
      const unmerged = await this.git(space, ['ls-files', '-u', '-z']);
      this.assertLocalOk(space, 'ls-files', unmerged);
      if (!unmerged.stdout) return true;
      since = await at('index') ?? 0;
    }
    const age = Date.now() - since;
    // A time in the future is a clock set back, not a fresh merge; the slack covers coarse file times.
    if (age > -2000 && age < LEFTOVER_MERGE_MS) return false;
    await this.undoLeftoverMerge(space);
    return true;
  }

  /** WHY not `merge --abort`: days may have passed, and it throws away what was typed into a conflicted file. A
   *  snapshot of the whole folder is kept first, then what a person typed into a file the merge touched is kept as a
   *  "(from …)" copy, then git puts those files back. WHY not `reset --hard`: it also reverts every unrelated edit.
   *  Safe to rerun: MERGE_HEAD goes last. */
  private async undoLeftoverMerge(space: SyncSpace): Promise<void> {
    const run = async (args: string[], env?: NodeJS.ProcessEnv) => {
      const r = await this.git(space, args, env);
      this.assertLocalOk(space, args[0], r);
      return r.stdout;
    };
    const index = path.join(this.gitDir(space), 'index');
    const temp = { GIT_INDEX_FILE: `${index}.youcoded-snapshot` };
    await fs.promises.copyFile(index, temp.GIT_INDEX_FILE);
    try {
      await run(['add', '-A'], temp);
      const snapshot = (await run(['write-tree'], temp)).trim();
      await this.keepSnapshot(space, snapshot, run);

      const tree = async (ref: string) => {
        const r = await this.git(space, ['ls-tree', '-r', '-z', ref]);
        // A side that cannot be read (no AUTO_MERGE, empty MERGE_HEAD) is compared as empty.
        return new Map((r.code === 0 ? r.stdout : '').split('\0').filter(Boolean).map((e) => {
          const tab = e.indexOf('\t');
          const [mode, , sha] = e.slice(0, tab).split(' ');
          return [e.slice(tab + 1), { mode, sha }] as const;
        }));
      };
      const [head, mine, merged] = [await tree('HEAD'), await tree(snapshot), await tree('AUTO_MERGE')];
      const marked = (await fs.promises.readFile(this.mergeMarker(space), 'utf8').catch(() => '')).trim(); // benign: no marker
      let theirs = new Map<string, { mode: string; sha: string }>();
      for (const ref of ['MERGE_HEAD', marked, 'origin/main']) if (ref && !theirs.size) theirs = await tree(ref);
      const staged = (await run(['ls-files', '-s', '-z'])).split('\0').filter(Boolean).map((e) => {
        const [meta, rel] = [e.slice(0, e.indexOf('\t')).split(' '), e.slice(e.indexOf('\t') + 1)];
        return { sha: meta[1], stage: meta[2], rel };
      });
      const names = ['diff', '--name-only', '-z', '--no-renames'];
      let listed = await run([...names, '--cached', 'HEAD']);
      if (marked && (await tree(marked)).size) {
        // A killed merge leaves the index as it was: what it may have written is what the other side changed.
        const since = await this.git(space, [...names, `HEAD...${marked}`]);
        listed += since.code === 0 ? since.stdout : await run([...names, 'HEAD', marked]); // no shared history
      }
      const touched = new Set(listed.split('\0').filter(Boolean));
      // Secrets and this computer's own files stay exactly as they are on disk.
      const leave = (rel: string) => isNeverSyncPath(rel) || (space.kind === 'personal' && isPersonalKeptHere(rel));
      const lstat = (rel: string) => fs.promises.lstat(path.join(space.root, rel)).catch(() => null); // benign: not there
      const blocked = (rel: string) => Object.assign(
        new Error(`Sync could not finish an interrupted update for ${space.id}: move "${rel}" somewhere else, then try again`),
        { syncErrorCode: 'merge-blocked' }); // the panel shows this one's own words

      const undo = new Set<string>();
      const folderInHead = (p: string) => [...head.keys()].some((k) => k.startsWith(`${p}/`));
      // Stages 1-3 only: a `git add`ed edit (stage 0) is still something a person typed.
      const clashed = (rel: string) => [merged.get(rel)?.sha, ...staged.filter((e) => e.rel === rel && e.stage !== '0').map((e) => e.sha)];
      const keep = async (rel: string) => {
        const file = mine.get(rel);
        if (!file?.mode.startsWith('100')) return; // a link or a nested project has no text of its own
        if ([head.get(rel)?.sha, theirs.get(rel)?.sha, ...clashed(rel)].includes(file.sha)) return;
        const now = new Date();
        let copy = conflictCopyName(rel, this.deviceName, now);
        for (let i = 2; await lstat(copy); i++) {
          // An earlier try that stopped part way may have written this one already.
          if ((await this.git(space, ['hash-object', '--', copy])).stdout.trim() === file.sha) return;
          copy = conflictCopyName(rel, `${this.deviceName} ${i}`, now);
        }
        // git writes it from the snapshot: any size, byte for byte.
        await run(['update-index', '--add', '--cacheinfo', `${file.mode},${file.sha},${copy}`], temp);
        await run(['checkout-index', '--', copy], temp);
      };
      for (const rel of touched) {
        const sides = [head.get(rel), theirs.get(rel), mine.get(rel)];
        if (leave(rel) || sides.some((s) => s?.mode === '160000')) continue; // nested projects are never written to
        // A file only the interrupted sync created (its conflict copies) stays.
        if (!head.has(rel) && !theirs.has(rel) && !clashed(rel).includes(mine.get(rel)?.sha)) continue;
        // Something typed where a folder has to be. Parents first: a link must be seen before anything under it.
        let inTheWay = false;
        const parts = rel.split('/');
        for (let i = 1; i < parts.length && !inTheWay; i++) {
          const parent = parts.slice(0, i).join('/');
          const stat = await lstat(parent);
          if (!stat || stat.isDirectory()) continue;
          inTheWay = true;
          if (!folderInHead(parent)) continue; // this device never had that folder
          if (leave(parent) || !mine.has(parent)) throw blocked(parent); // not in the snapshot: it could not be got back
          await keep(parent);
          undo.add(parent); // the folder comes back with it
        }
        if (!inTheWay) {
          const stat = await lstat(rel);
          // A folder, or a file the snapshot does not hold, would be erased with no way back.
          if (stat?.isDirectory() ? !folderInHead(rel) && (await fs.promises.readdir(path.join(space.root, rel))).length > 0 : !!stat && !mine.has(rel)) throw blocked(rel);
          await keep(rel);
        }
        undo.add(rel);
      }
      const some = async (args: string[], paths: string[]) => {
        for (let i = 0; i < paths.length; i += 100) await run([...args, '--', ...paths.slice(i, i + 100)]);
      };
      const back = [...undo].filter((p) => head.has(p) || folderInHead(p));
      const gone = [...undo].filter((p) => !back.includes(p));
      // WHY not one `restore`: it refuses a clashed path this device never had (both sides renamed one file).
      await some(['reset', '-q', 'HEAD'], gone);
      await some(['restore', '--source=HEAD', '--staged', '--worktree'], back);
      // `clean` never reaches through a link, and only removes what the reset just untracked.
      await some(['clean', '-f', '-x', '-q'], gone);
      await run(['reset', '-q', 'HEAD']);
      await fs.promises.rm(this.mergeMarker(space), { force: true });
    } finally {
      await fs.promises.rm(temp.GIT_INDEX_FILE, { force: true });
    }
  }

  /** Every byte of the folder as it was, under a ref that is never pushed (only `main` is). The last five are kept. */
  private async keepSnapshot(space: SyncSpace, tree: string, run: (args: string[]) => Promise<string>): Promise<void> {
    const refs = (await run(['for-each-ref', '--sort=-refname', '--format=%(refname) %(tree)', SNAPSHOT_REFS])).split('\n').filter(Boolean);
    if (refs[0]?.endsWith(` ${tree}`)) return; // a retry with nothing changed must not push older ones out
    const commit = (await run(['commit-tree', tree, '-m', 'before undoing an interrupted merge'])).trim();
    await run(['update-ref', `${SNAPSHOT_REFS}/${Date.now()}`, commit]);
    const names = refs.map((r) => r.split(' ')[0]);
    const old = names.filter((name, i) => i >= 4 || Date.now() - Number(name.slice(SNAPSHOT_REFS.length + 1)) > SNAPSHOT_KEEP_MS);
    for (const name of old) await run(['update-ref', '-d', name]);
  }

  /** Stage everything, unstage+exclude oversize files, commit, push. */
  async push(space: SyncSpace, message: string): Promise<PushResult> {
    this.reapStaleLocks(space); // heal an orphaned lock from a crashed prior write
    if (!(await this.clearLeftoverMerge(space))) return { pushed: false, contacted: false, waiting: true, oversize: [] };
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
    if (!(await this.hasRemote(space))) return { pushed: false, contacted: false, commit, oversize };
    const ahead = await this.git(space, ['rev-list', '--count', 'origin/main..main']);
    // origin/main may not exist yet (first push) — rev-list fails benignly;
    // push anyway. Corruption must not ride that fallthrough.
    this.throwIfCorrupt(space, 'rev-list', ahead);
    if (ahead.code === 0 && ahead.stdout.trim() === '0' && !commit) return { pushed: false, contacted: false, oversize };
    // Last line of defence for the size cap — see dropOversizeFromOutgoing.
    const drop = await this.dropOversizeFromOutgoing(space);
    for (const f of drop.held) if (!oversize.includes(f)) oversize.push(f);
    if (drop.commit) commit = drop.commit;
    if (!drop.send) return { pushed: false, contacted: false, commit: drop.commit, oversize };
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
      const again = await this.dropOversizeFromOutgoing(space);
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
  private async dropOversizeFromOutgoing(space: SyncSpace): Promise<{ held: string[]; send: boolean; commit?: string }> {
    const hasMain = await this.git(space, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']);
    if (hasMain.code !== 0 || !hasMain.stdout.trim()) return { held: [], send: true }; // nothing committed yet
    const tip = await this.git(space, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']);
    const hasTip = tip.code === 0 && !!tip.stdout.trim();
    // --filter=blob:limit=N omits blobs of N bytes or more; --filter-print-omitted
    // lists those with a leading "~". Only objects not already on GitHub are
    // scanned. (No --no-object-names: older git lacks it and the "~" lines
    // carry no name anyway.)
    const scan = await this.git(space, ['rev-list', '--objects',
      `--filter=blob:limit=${this.maxFileBytes + 1}`, '--filter-print-omitted',
      hasTip ? 'origin/main..main' : 'main']);
    this.assertLocalOk(space, 'rev-list', scan);
    if (!scan.stdout.split('\n').some(l => l.startsWith('~'))) return { held: [], send: true };

    // Over-cap files this push would change: over the cap in main's tree
    // ("<mode> blob <oid> <size>\t<path>") AND different from the published
    // tip — a big file already on GitHub and untouched is not being held back.
    const tree = await this.git(space, ['ls-tree', '-r', '-l', '-z', 'main']);
    this.assertLocalOk(space, 'ls-tree', tree);
    let changed: Set<string> | null = null;
    if (hasTip) {
      const d = await this.git(space, ['diff', '--name-only', '-z', 'origin/main', 'main']);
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
      const contained = await this.git(space, ['merge-base', '--is-ancestor', 'origin/main', 'main']);
      if (contained.code !== 0) {
        throw new Error(`Sync push failed for ${space.id}: a file over the ${Math.round(this.maxFileBytes / (1024 * 1024))} MB limit is waiting to upload, and this device has not merged the latest changes from your other devices yet.`);
      }
      // Soft reset: HEAD moves to the published tip, index and files stay.
      if (!ok('reset', await this.git(space, ['reset', '-q', '--soft', 'origin/main']))) return { held, send: false };
      if (held.length && !ok('reset', await this.git(space, ['reset', '-q', 'origin/main', '--', ...held]))) return { held, send: false };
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

  /** Commit local pending, fetch, merge. Convergent conflict rule:
   *  REMOTE wins the canonical filename; LOCAL content is preserved as a
   *  visible conflict copy. Both devices converge to identical trees. */
  async pull(space: SyncSpace): Promise<PullResult> {
    this.reapStaleLocks(space); // heal an orphaned lock from a crashed prior write
    if (!(await this.clearLeftoverMerge(space))) return { updated: false, conflictCopies: [], contacted: false, waiting: true };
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
    const marker = this.mergeMarker(space);
    const tip = await this.git(space, ['rev-parse', 'origin/main']);
    this.assertLocalOk(space, 'rev-parse', tip);
    await fs.promises.writeFile(marker, tip.stdout);
    const merge = await this.git(space, ['merge', '--no-edit', '--allow-unrelated-histories', 'origin/main']);
    // git was stopped part way (time limit, out of memory): the marker stays, the next cycle puts the files back.
    if (merge.killed) throw new Error(`Sync merge could not complete for ${space.id}: git was stopped`);
    if (merge.code === 0) {
      await fs.promises.rm(marker, { force: true });
      return { updated: true, conflictCopies: [], contacted };
    }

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
        // A nested project's pointer has no bytes to copy: this device keeps its own.
        if (/(^|\0)160000 /.test(staged.stdout)) {
          this.assertLocalOk(space, 'reset', await this.git(space, ['reset', '-q', 'HEAD', '--', rel]));
          continue;
        }
        if (space.kind === 'personal' && isPersonalKeptHere(rel)) {
          // WHY: a computer on an older build changed a file this one already took out of the sync copy. It stays out: the repo keeps the
          // removal, and this computer's own bytes (held across the pull, holdUnmanaged) go back at their own name, never as a "(from …)" copy.
          this.assertLocalOk(space, 'rm', await this.git(space, ['rm', '--cached', '-q', '--ignore-unmatch', '--', rel]));
          continue;
        }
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
        const base = await this.gitRenamedFrom(space, rel);
        // The side kept under a "(from …)" name: ours always, theirs only when git had to rename it out of the way.
        const stage = sides.has('2') ? 2 : base && sides.has('3') ? 3 : null;
        if (stage) {
          const copyRel = this.freeCopyName(space, base ?? rel, stage === 3 ? await this.theirDevice(space, base!) : undefined);
          const link = new RegExp(`(?:^|\\0)120000 (\\S+) ${stage}\\t`).exec(staged.stdout)?.[1];
          if (link) {
            // A link stays a link: git writes it from its record.
            this.assertLocalOk(space, 'update-index', await this.git(space, ['update-index', '--add', '--cacheinfo', `120000,${link},${copyRel}`]));
            this.assertLocalOk(space, 'checkout-index', await this.git(space, ['checkout-index', '--', copyRel]));
          } else {
            const bytes = await this.showStage(space, stage, rel);
            await fs.promises.mkdir(path.dirname(path.join(space.root, copyRel)), { recursive: true });
            await fs.promises.writeFile(path.join(space.root, copyRel), bytes);
            this.assertLocalOk(space, 'add', await this.git(space, ['add', '--', copyRel]));
          }
          copies.push(copyRel);
        }
        if (sides.has('3') && stage !== 3) {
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
      await this.abortMerge(space);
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
      await this.abortMerge(space);
      throw new Error(`Sync merge could not complete for ${space.id}: ${commit.stderr.trim() || 'git commit failed'}`);
    }
    await fs.promises.rm(marker, { force: true });
    for (const { rel, bytes } of keepLocal) {
      const full = path.join(space.root, rel);
      if (!(await this.inRealFolders(space, rel))) continue;
      if (await this.isLink(full)) await fs.promises.rm(full);
      await fs.promises.writeFile(full, bytes);
    }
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
      // A link here or above is this device's own change: it syncs as a link.
      if (!(await this.inRealFolders(space, rel)) || await this.isLink(path.join(space.root, rel))) continue;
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
    const add = await this.git(space, ['add', '-A']);
    if (add.code !== 0) return add;
    // WHY only with something to take out: `git rm` given no paths refuses ("No pathspec was given"), and a refusal here stops the commit, so an
    // empty list (no provider left whose chats stay on this computer) would stop every Personal-space sync.
    if (space.kind === 'personal' && PERSONAL_KEPT_HERE.length > 0) {
      // WHY: ignoring a folder does not take back what git already tracks, so records and names an earlier build sent kept travelling. Taking
      // them out of the index (never off the disk) makes the next commit remove them from the sync copy. Every pull stages first, so a
      // computer has taken its own copies out before another computer's removal can reach it, and git then leaves its files alone.
      const kept = await this.git(space, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...PERSONAL_KEPT_HERE.map((d) => d.slice(0, -1))]);
      // Not lock-benign either way: callers treat a non-zero result like a lost `add` race, and must not commit the leftovers' changes.
      if (kept.code !== 0) return kept;
    }
    const staged = await this.git(space, ['diff', '--cached', '--name-only', '-z', '--no-renames']);
    this.assertLocalOk(space, 'diff', staged);
    const secret = staged.stdout.split('\0').filter((rel) => rel && isNeverSyncPath(rel));
    if (secret.length) {
      const reset = await this.git(space, ['reset', '-q', '--', ...secret]);
      // Not lock-benign: a lost race here would let the secret into the commit.
      this.assertLocalOk(space, 'reset', reset);
    }
    return add;
  }

  /** True when every folder above `rel` is a real folder. Anything else (a link, a file) means the path does not
   *  name a file of this space, so it is neither read nor written. */
  private async inRealFolders(space: SyncSpace, rel: string): Promise<boolean> {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const stat = await fs.promises.lstat(path.join(space.root, ...parts.slice(0, i))).catch(() => null); // benign: not there
      if (!stat) return true;
      if (!stat.isDirectory()) return false;
    }
    return true;
  }

  private async isLink(full: string): Promise<boolean> {
    return !!(await fs.promises.lstat(full).catch(() => null))?.isSymbolicLink(); // benign: not there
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
      if (!(await this.inRealFolders(space, rel))) continue;
      let saved = false;
      try {
        if (!(await fs.promises.lstat(full)).isFile()) continue; // a folder or link: git refuses, nothing replaced
        await fs.promises.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
        await fs.promises.copyFile(full, path.join(dir, rel));
        saved = true;
      } catch (e: any) {
        if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') throw e; // could not save it: do not let the remote land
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
        if (!(await this.inRealFolders(space, rel))) throw new Error('a folder above it is now a link or a file');
        const link = await this.isLink(full);
        let now: Buffer | null = null;
        if (!link) try { now = await fs.promises.readFile(full); } catch { /* absent */ }
        if (bytes === null) { if (now !== null) await fs.promises.rm(full); continue; }
        if (now !== null && now.equals(bytes)) continue;
        let target = full;
        // WHY kept-here files too: they no longer sync, so the remote's bytes are not "theirs" to keep; this computer's stay at their name.
        const own = isNeverSyncPath(rel) || (space.kind === 'personal' && isPersonalKeptHere(rel));
        if ((now !== null || link) && !own) {
          const copyRel = this.freeCopyName(space, rel);
          copies.push(copyRel);
          target = path.join(space.root, copyRel);
        } else if (link) {
          await fs.promises.rm(full); // the link itself, so the write below stays in this folder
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

  /** The real name behind "<name>~HEAD" / "<name>~origin_main", which git makes when a folder or link takes a
   *  name. Null when either side has a file of exactly this name: that is a person's own, and is never cut. */
  private async gitRenamedFrom(space: SyncSpace, rel: string): Promise<string | null> {
    const base = rel.replace(/~(HEAD|origin_main)(_\d+)?$/, '');
    if (base === rel) return null;
    const inASide = async (name: string) => {
      for (const ref of ['HEAD', 'origin/main']) {
        const r = await this.git(space, ['ls-tree', '-z', ref, '--', name]);
        this.assertLocalOk(space, 'ls-tree', r);
        if (r.stdout) return true;
      }
      return false;
    };
    return !(await inASide(rel)) && (await inASide(base)) ? base : null;
  }

  /** The device that last changed `rel` on the other side (each device commits under its own name). */
  private async theirDevice(space: SyncSpace, rel: string): Promise<string> {
    const r = await this.git(space, ['log', '-1', '--format=%an', 'origin/main', '--', rel]);
    this.assertLocalOk(space, 'log', r);
    return /\((.+)\)$/.exec(r.stdout.trim())?.[1] ?? this.deviceName;
  }

  private freeCopyName(space: SyncSpace, rel: string, from = this.deviceName): string {
    let candidate = conflictCopyName(rel, from, new Date());
    let i = 2;
    while (fs.existsSync(path.join(space.root, candidate))) {
      candidate = conflictCopyName(rel, `${from} ${i++}`, new Date());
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
    // pull() adopts origin/main via its unborn-branch checkout, with real ancestry.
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
