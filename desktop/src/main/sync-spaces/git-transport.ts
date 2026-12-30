// desktop/src/main/sync-spaces/git-transport.ts
// SyncTransport over a HIDDEN git repo. NOT `git init --separate-git-dir`: that writes a
// `.git` file into the worktree, which collides with the project's own .git. Every call
// instead sets GIT_DIR=<root>/.youcoded/sync.git and GIT_WORK_TREE=<root>.
import { renameReplacing } from '../artifacts/cas-write';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileViaRunner, execFileBufferViaRunner, runProcess } from '../proc-runner/proc-runner';
import { DEFAULT_IGNORES, MAX_SYNC_FILE_BYTES, PERSONAL_KEPT_HERE, conflictCopyName, isNeverSyncPath, isPersonalKeptHere } from './guards';
import { nextGcCounter } from './gc-policy';
import { GITHUB_AUTH_ERROR_CODE } from '../github-client';
import { GITHUB_SIGN_IN_EXPIRED } from '../../shared/github-messages';
import { matchGitCorruption, isNetworkFailureStderr, stderrTail, REPO_CORRUPT_ERROR_CODE } from '../sync-error-classifier';
import { deleteZeroByteObjects, brokenBackupName, pruneBrokenBackups } from './repair';
import { mapLimit } from '../map-limit';
import { inspectSyncRepo, untrustedRepoError } from './repo-trust';
import { takeBackFromMesh } from '../mesh/files/mesh-roots';

// Serialises info/exclude updates per file (see unstageOversize).
const excludeQueues = new Map<string, Promise<void>>();
import { BACKUP_PUSH_REJECTED_CODE, isBackupBranch } from './backup-lane';
import type { PushOnlyOptions, PullResult, PushResult, RepairOutcome, SpaceVersion, SyncSpace, SyncTransport } from './types';


/**
 * Inline git credential helper (`!` form runs under git's sh, also on Windows). Answers
 * `get` only for https://github.com, with the token read from the child env, so it never
 * appears in argv or git config. A credential.helper, not GIT_ASKPASS: git consults helpers
 * before askpass, so a stale system helper would win.
 */
export const GIT_CREDENTIAL_HELPER =
  // eslint-disable-next-line no-template-curly-in-string -- these are SHELL expansions inside the helper script, not JS templates
  '!f() { [ "$1" = "get" ] || return 0; h=; p=; while IFS= read -r l; do case "$l" in host=*) h=${l#host=};; protocol=*) p=${l#protocol=};; esac; done; ' +
  '[ "$h" = "github.com" ] && [ "$p" = "https" ] && printf "username=x-access-token\\npassword=%s\\n" "$YOUCODED_GIT_TOKEN"; return 0; }; f';

/** Only this URL prefix ever receives the app token. */
export const GIT_CREDENTIAL_SCOPE = 'credential.https://github.com.helper';

// Passed on EVERY sync git call, so a repo that slipped past the trust check still cannot run
// programs: no hooks, no fsmonitor command, no replacement ssh, no `ext::` remotes.
const NO_HOOKS_DIR = path.join(os.homedir(), '.youcoded', 'no-git-hooks');
export const SAFE_GIT_OVERRIDES = [
  '-c', `core.hooksPath=${NO_HOOKS_DIR}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'core.sshCommand=ssh',
  '-c', 'protocol.ext.allow=never',
];

/** Pure: argv+env for one git call. No token → passthrough (system helpers keep working).
 *  With one, the empty `credential.helper=` resets git's list so ours wins, and
 *  GIT_TERMINAL_PROMPT=0 stops git hanging on a prompt. */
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

/** Pure: a git auth failure → the plain-language error the panel shows verbatim; null for
 *  anything else, so offline handling is untouched. `tokenUsed`: expired vs never connected. */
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
      ? GITHUB_SIGN_IN_EXPIRED
      : 'Not connected to GitHub — connect your GitHub account in the Sync settings',
  };
}

/** Throw the auth failure coded: the engine copies syncErrorCode onto its 'error' event. */
function throwAuthFailure(auth: { message: string; code: string }): never {
  const e: any = new Error(auth.message);
  e.syncErrorCode = auth.code;
  throw e;
}

/** The engine matches the CODE (never prose) to trigger repair(). */
function throwRepoCorrupt(spaceId: string, op: string, detail: string): never {
  const e: any = new Error(`Sync data for ${spaceId} needs repair (git ${op}: ${detail})`);
  e.syncErrorCode = REPO_CORRUPT_ERROR_CODE;
  throw e;
}

const GIT_TIMEOUT = 5 * 60 * 1000; // mirrors sync-service.ts GIT_TIMEOUT

// git does not flush loose objects by default, so a power cut just after a sync leaves empty
// object files. fsync them, one flush per operation; git < 2.36 ignores these keys.
const DURABLE_WRITES = ['-c', 'core.fsync=committed', '-c', 'core.fsyncMethod=batch'];

// A fetch has no fixed time limit: a large first download restarts from zero each attempt, so
// a fixed timeout can never finish it. Stop only after this long with NO output.
const FETCH_IDLE_MS = 2 * 60 * 1000;
// A dead fetch's partial pack older than this is removed. Long, because a live fetch in a
// SECOND app copy can sit quiet for minutes while resolving deltas.
const TMP_PACK_STALE_MS = 60 * 60 * 1000;
// git --progress lines: noise in an error message.
const PROGRESS_LINE = /^(remote: )?(Enumerating|Counting|Compressing|Receiving|Resolving|Unpacking|Total|Checking)\b/;
const FETCH_STDERR_KEEP = 64 * 1024;
const DEFAULT_GC_INTERVAL = 50;    // run a local git gc every 50th successful sync
// Bounds for the size walk. Depth too: isSymbolicLink does not detect NTFS junctions, so a
// junction cycle would not trip the entry cap alone.
const SIZE_WALK_MAX_ENTRIES = 200_000;
const SIZE_WALK_MAX_DEPTH = 100;

interface ExecResult { code: number; stdout: string; stderr: string; tokenUsed: boolean; }
// Local files saved across a pull (holdUnmanaged), copied under `dir` at their relative
// path, never held in memory. saved=false: a held-back local deletion of a never-sync file.
interface HeldFiles { dir: string; files: { rel: string; saved: boolean; heldBack: boolean }[] }

// Benign for local write ops: a live writer (a second app copy, or a prior cycle) holds a
// *.lock. Nothing is damaged; it clears itself or reapStaleLocks takes it.
const LOCK_CONTENDED = /Unable to create .*\.lock['"]?: File exists/i;

// Applied identically at EVERY lock-taking op, so losing the race never depends on which op.
const isLockContended = (r: ExecResult) => LOCK_CONTENDED.test(r.stderr);

const isNothingToCommit = (r: ExecResult) => /nothing to commit/i.test(r.stdout + r.stderr);

// Both mean "don't throw", but only "nothing to commit" means HEAD holds the staged work.
// On lock contention NO commit happened: callers check isLockContended before reading HEAD.
const isCommitBenign = (r: ExecResult) => isLockContended(r) || isNothingToCommit(r);

// A fresh space with no commit has no local `main` to push: same as "nothing to push".
const NOTHING_TO_PUSH_YET = /src refspec .* does not match any/i;

// A push refused because the remote moved on ("fetch first" / "non-fast-forward").
const NON_FAST_FORWARD = /\[rejected\].*\((fetch first|non-fast-forward)\)|remote contains work that you do not/i;

// info/exclude lines for over-cap files, anchored "/". Glob and comment characters are
// escaped so "a[1].jsonl" or "#notes" match only themselves.
const excludeLineFor = (rel: string) => '/' + rel.replace(/[\\*?[\]!#]/g, '\\$&').replace(/ $/, '\\ ');
const pathFromExcludeLine = (line: string) => line.slice(1).replace(/\\(.)/g, '$1');

/** Something that never travels between devices: a shortcut (link), or a folder that is a git repository of its own. */
export interface LeftOut { path: string; why: 'link' | 'repository' | 'unreadable' | 'blocked' | 'unwritable' | 'missing' | 'name' | 'capitals' }
/** What one path can fail with without anything being wrong with the rest. */
export const CANNOT_HERE = new Set(['EACCES', 'EPERM', 'EBUSY', 'EROFS', 'ENOTDIR', 'EISDIR', 'ENOTEMPTY', 'EEXIST', 'ENAMETOOLONG', 'ELOOP']);
/** Is there something at this path that cannot be read here (no permission, held by another program)? Asked by opening it, not by reading git's words. */
export async function isUnreadable(full: string): Promise<boolean> {
  try {
    if (!(await fs.promises.lstat(full)).isFile()) return false;
    const h = await fs.promises.open(full, 'r');
    try { await h.read(Buffer.alloc(1), 0, 1, 0); } finally { await h.close(); }
    return false;
  } catch (e: any) { return e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR' && (CANNOT_HERE.has(e?.code) || e?.code === 'EIO'); }
}

/** What the Mesh keeps out of a save beside the ignore list. `generated`: of the not-yet-synced files, the folders a program made. */
interface LeaveOut { repositories: () => string[]; unsafe?: (rel: string) => boolean; generated?: (untracked: string[], anythingSynced: (dir: string) => Promise<boolean>) => Promise<string[]> }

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
  private readonly secretsAmong: (rels: string[]) => string[] | Promise<string[]>;
  /** Files that are still being written (the mesh project files carrier fills this in): they are left out of THIS commit and picked up by a later one. Default: none. */
  private readonly holdBack?: () => string[] | Promise<string[]>;
  /** Mesh project files only: files inside an ignored folder that are part of this history all the same (the project's comments). Each names the file it is about: one the ignore rules leave out stays here too. */
  private readonly alsoStage?: () => Promise<Array<{ path: string; about: string }>>;
  /** Mesh project files only: a TRACKED file that grows past the size limit is recorded as leaving sync (a deletion in the history, the file stays on this device) instead of silently keeping its last smaller version in the history, which the other devices would present as current for ever. The GitHub path leaves this off. */
  private readonly oversizeLeavesSync: boolean;
  /** Mesh project files only: about the most new file bytes one commit holds (see commitInSteps). Unset on the GitHub path: one commit, as before. */
  private readonly commitBytes?: number;
  /** Mesh only: more `-c` settings for every call (an old git's way of flushing to disk, mesh/files/git-run.ts). */
  private readonly moreConfig: () => string[];
  /** Asked at each git call: once fired, the program is ended (a person's Stop does not sit out a long save). */
  private readonly stopSignal?: () => AbortSignal | undefined;
  /** Mesh project files only. Given the files this save would record as deleted, those that must KEEP their entry (files/here.ts). */
  private readonly keepEntries?: (deleted: string[]) => Promise<string[]>;
  /** Mesh project files only: paths whose history entry is a note about a large file (files/large.ts), so the size limit does not apply to the file behind it. */
  private readonly travelsApart?: (rel: string) => boolean;
  /** Mesh project files only: told the files a save is about to commit, BEFORE it commits any of them. */
  private readonly seen?: (rels: string[]) => Promise<void>;
  /** More lines for the private ignore list, beside DEFAULT_IGNORES (the Mesh leaves the app's own folders out of the Personal share). */
  private readonly extraIgnores: string[];
  /** Mesh project files only: links and nested repositories are kept out of the history, so they never stop everything else (the other devices refuse an update that holds one). `repositories`: the folders already
   *  left out, which stay out while they are still repositories even once files arriving from another device put entries under them. The GitHub path leaves this off. */
  private readonly leaveOut?: LeaveOut;
  /** The two-way GitHub sync only: a folder the Mesh had taken over gets its older history back before this touches it. */
  private readonly takeBack: boolean;
  /** What the last push left out (only with `leaveOut`). */
  lastLeftOut: LeftOut[] = [];
  /** The over-limit files whose removal from the history was staged by the last push (read by the mesh carrier for the commit note). */
  lastLeftSync: string[] = [];
  private get safeOverrides(): string[] { return this.unsafeRepoForTests ? [] : SAFE_GIT_OVERRIDES; }

  constructor(opts: { stopSignal?: () => AbortSignal | undefined; deviceName: string; gitDirName?: string; neverPush?: boolean; maxFileBytes?: number; gcInterval?: number; lockStaleMs?: number; fetchIdleMs?: number; tmpPackStaleMs?: number; getAuthToken?: () => Promise<string | null>; onAuthRejected?: () => void; log?: (m: string) => void; unsafeRepoForTests?: boolean; secretsAmong?: (rels: string[]) => string[] | Promise<string[]>; travelsApart?: (rel: string) => boolean; holdBack?: () => string[] | Promise<string[]>; keepEntries?: (deleted: string[]) => Promise<string[]>; seen?: (rels: string[]) => Promise<void>; oversizeLeavesSync?: boolean; extraIgnores?: string[]; leaveOut?: LeaveOut; takeBackFromMesh?: boolean; commitBytes?: number; moreConfig?: () => string[]; alsoStage?: () => Promise<Array<{ path: string; about: string }>> }) {
    this.stopSignal = opts.stopSignal;
    this.leaveOut = opts.leaveOut;
    this.takeBack = opts.takeBackFromMesh === true;
    // WHY an injected list: the mesh carrier (mesh/files) keeps a longer secrets list than the GitHub path (design 5.7); the GitHub path passes nothing and behaves exactly as before
    this.secretsAmong = opts.secretsAmong ?? ((rels) => rels.filter(isNeverSyncPath));
    // TEST-ONLY escape hatch: lets a test plant hooks / fault-injection config in the sync repo.
    // Production never sets it; it switches off BOTH the trust check and the safe overrides.
    this.holdBack = opts.holdBack;
    this.alsoStage = opts.alsoStage;
    this.keepEntries = opts.keepEntries;
    this.travelsApart = opts.travelsApart;
    this.seen = opts.seen;
    this.oversizeLeavesSync = opts.oversizeLeavesSync === true;
    this.commitBytes = opts.commitBytes;
    this.moreConfig = opts.moreConfig ?? (() => []);
    this.extraIgnores = opts.extraIgnores ?? [];
    this.gitDirName = opts.gitDirName ?? 'sync.git';
    this.neverPush = opts.neverPush === true;
    this.unsafeRepoForTests = opts.unsafeRepoForTests === true;
    this.fetchIdleMs = opts.fetchIdleMs ?? FETCH_IDLE_MS;
    this.tmpPackStaleMs = opts.tmpPackStaleMs ?? TMP_PACK_STALE_MS;
    this.deviceName = opts.deviceName;
    this.log = opts.log ?? console.log;
    // null or a throw from the provider falls back to the system credential helper.
    this.getAuthToken = opts.getAuthToken;
    this.onAuthRejected = opts.onAuthRejected;
    this.maxFileBytes = opts.maxFileBytes ?? MAX_SYNC_FILE_BYTES;
    this.gcInterval = opts.gcInterval ?? DEFAULT_GC_INTERVAL;
    // A git *.lock older than this is orphaned. GIT_TIMEOUT: every exec-timed call is killed by
    // then, and fetch (untimed) takes ref locks only for milliseconds at its end.
    this.lockStaleMs = opts.lockStaleMs ?? GIT_TIMEOUT;
  }

  // Trust verdicts per folder, invalidated when the repo's config changes: one stat per call.
  private trustCache = new Map<string, string>();

  /** Throws (plain-language, coded) on a sync.git this app could not have created
   *  (see repo-trust.ts). */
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

  /** Remove orphaned git `*.lock` files: a git killed mid-write (timeout, quit, sleep) leaves
   *  one, and every later write then fails. Age-gated, because a fresh lock may belong to a
   *  live second app copy and deleting it would corrupt its write. Sync and best-effort. */
  reapStaleLocks(space: SyncSpace, olderThanMs = this.lockStaleMs): void {
    const gd = this.gitDir(space);
    const now = Date.now();
    const reapIfStale = (p: string): void => {
      try {
        if (olderThanMs === 0 || now - fs.statSync(p).mtimeMs > olderThanMs) fs.rmSync(p, { force: true });
      } catch { /* vanished or unreadable between listing and here — nothing to do */ }
    };
    // Any top-level *.lock. gc.pid is left alone: git manages its staleness itself.
    let top: string[];
    try { top = fs.readdirSync(gd); } catch { return; } // no repo dir yet → nothing to reap
    for (const name of top) if (name.endsWith('.lock')) reapIfStale(path.join(gd, name));
    // Ref-update locks live under refs/ and wedge commits and pushes the same way.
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

  private async git(space: SyncSpace, args: string[], extraEnv: Record<string, string> = {}): Promise<ExecResult> {
    // GIT_LITERAL_PATHSPECS: every path we pass is a real file name. Without it ":x" or
    // "f[1].md" is read as pathspec magic, and a reset can miss an over-cap file.
    const baseEnv = { ...process.env, GIT_DIR: this.gitDir(space), GIT_WORK_TREE: space.root, GIT_LITERAL_PATHSPECS: '1', ...(this.leaveOut ? { LC_ALL: 'C' } : {}), ...extraEnv };
    // Refuse a sync folder this app did not create BEFORE git reads anything from it.
    await this.ensureTrusted(space);
    const token = this.getAuthToken ? await this.getAuthToken().catch(() => null) : null;
    const inv = credentialedGitInvocation([...this.safeOverrides, ...DURABLE_WRITES, ...this.moreConfig(), ...args], baseEnv, token);
    try {
      // maxBuffer: Node's 1MB default KILLS the child, silently breaking history() and file
      // listings on big spaces.
      // WHY through the runner, not execFile (card #377): starting a program inside the main process stands the whole window still for a moment, and a sync tick starts hundreds.
      // The runner gives back the same result and the same error shape (`code`, `stdout`, `stderr`), so nothing below changes.
      const { stdout, stderr } = await execFileViaRunner('git', inv.args,
        { cwd: space.root, env: inv.env, timeout: GIT_TIMEOUT, maxBuffer: 64 * 1024 * 1024, signal: this.stopSignal?.() });
      return { code: 0, stdout, stderr, tokenUsed: token != null };
    } catch (e: any) {
      const r: ExecResult = { code: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout || '', stderr: e.stderr || String(e), tokenUsed: token != null };
      this.noteAuthRejected(r);
      return r;
    }
  }

  /** `git fetch origin main`, stopped only when it goes quiet (FETCH_IDLE_MS). A stopped
   *  fetch reads like any failed fetch: offline, retried next cycle. */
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

  /** Delete partial downloads (objects/pack/tmp_*) git leaves when a fetch is stopped; they
   *  pile up to gigabytes. Age-gated so another app copy's live fetch is not touched. */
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

  /** Guard for LOCAL git ops. A non-zero exit throws unless the `benign` allowlist matches;
   *  never treat failure as "nothing to do" (a corrupt repo then shows green forever).
   *  Corruption is checked BEFORE `benign`: a power cut can leave a lock line and a
   *  corruption line in one stderr, and corruption must win. */
  private assertLocalOk(space: SyncSpace, op: string, r: ExecResult, benign?: (r: ExecResult) => boolean): void {
    if (r.code === 0) return;
    const corrupt = matchGitCorruption(r.stderr);
    if (corrupt) throwRepoCorrupt(space.id, op, corrupt);
    if (benign?.(r)) return;
    throw new Error(`Sync failed for ${space.id} (git ${op}): ${stderrTail(r.stderr)}`);
  }

  /** For PROBE ops whose non-zero exit is often expected: throws only on corruption. */
  private throwIfCorrupt(space: SyncSpace, op: string, r: ExecResult): void {
    if (r.code === 0) return;
    const corrupt = matchGitCorruption(r.stderr);
    if (corrupt) throwRepoCorrupt(space.id, op, corrupt);
  }

  /** One side of a conflicted file (stage 2 = ours, 3 = theirs) as raw BYTES; utf8 would
   *  mangle binaries. maxBuffer must stay >= maxFileBytes. Throws on failure: a failed read
   *  treated as "no version" drops the conflict copy and loses the local edit. */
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
      // `* -text` in info/attributes: no EOL conversion, so bytes round-trip on every platform.
      // NOT `text=auto`, which overrides core.autocrlf=false and rewrites line endings.
      // The phone's git has an empty template folder, so `git init` makes no info/ there.
      await fs.promises.mkdir(path.join(gd, 'info'), { recursive: true });
      await fs.promises.writeFile(path.join(gd, 'info', 'attributes'), '* -text\n');
    }
    // WHY outside the block above: HEAD is there before the settings, so a write that failed once must be tried again
    await this.writeOwnSettings(gd);
    await this.forgetWorkFolder(space);
    // info/exclude is OURS, rewritten on every init so ignore updates roll out.
    // Async: init runs on the main process (main-blocking-calls.test.ts).
    await fs.promises.mkdir(path.join(gd, 'info'), { recursive: true });
    await fs.promises.writeFile(path.join(gd, 'info', 'exclude'), this.baseIgnores(space).join('\n') + '\n');
  }

  /** WHY written here and not with `git config`: each of those is a program start, and each changes the file, so the next call inspects it again (Windows: most of a
   *  second on a first copy). The `worktree` line `git init` wrote is left out (forgetWorkFolder). */
  private async writeOwnSettings(gd: string): Promise<void> {
    const file = path.join(gd, 'config');
    const now = await fs.promises.readFile(file, 'utf8').catch(() => '' /* benign: no config, nothing of git's to add to */);
    // (a config git did not finish is left alone, for the damage check to find)
    if (now.includes('sync@youcoded.local') || !now.includes('repositoryformatversion')) return;
    const made = now.replace(/^[ \t]*worktree[ \t]*=.*\r?\n/gim, '');
    const quoted = (v: string): string => `"${v.replace(/[\x00-\x1f]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    const mine = `[user]\n\tname = ${quoted(`YouCoded Sync (${this.deviceName})`)}\n\temail = sync@youcoded.local\n[core]\n\tautocrlf = false\n`;
    await fs.promises.writeFile(`${file}.yc-new`, made + mine);
    // (not a bare rename: on Windows a scanner holding the file for a moment refuses it)
    await renameReplacing(`${file}.yc-new`, file);
  }

  /** WHY the hidden history never names its folder: `git init` writes it (core.worktree), and the history moves with the folder (a downloaded copy is built under a temporary
   *  name, a person renames a project), so anything that runs git there follows a folder that is gone. Every call here passes the folder itself. Also repairs one already
   *  written wrong. Only ever `.youcoded/`, never the person's own `.git`. */
  private async forgetWorkFolder(space: SyncSpace): Promise<void> {
    const config = await fs.promises.readFile(path.join(this.gitDir(space), 'config'), 'utf8').catch(() => '' /* benign: no history yet */);
    if (!/^\s*worktree\s*=/im.test(config)) return;
    const r = await this.git(space, ['config', '--unset-all', 'core.worktree']);
    if (r.code !== 0) this.log(`[sync] ${space.id}: the old folder record could not be removed (${r.stderr.slice(0, 120)}); tried again at the next start`);
  }

  async hasRemote(space: SyncSpace): Promise<boolean> {
    const r = await this.git(space, ['remote', 'get-url', 'origin']);
    if (r.code === 0) return true;
    // A badly damaged repo (zero-byte HEAD, truncated config) cannot answer this either. Read
    // as "no remote", the engine tries to provision first and, offline, never reaches repair().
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
    // No early return on a lock-contended `add`: an earlier cycle's commits may still be
    // unpushed, and they should go out.
    const oversize = await this.unstageOversize(space);
    if (this.lastLeftSync.length) message = `${message}\n\n${await this.leftSyncNote(space, this.lastLeftSync)}`;
    // Already-excluded files are no longer staged, so report them here or a new big file is
    // never shown to the user.
    for (const f of await this.excludedOversize(space)) if (!oversize.includes(f)) oversize.push(f);
    const staged = await this.git(space, ['diff', '--cached', '--name-only']);
    this.assertLocalOk(space, 'diff', staged);
    let commit: string | undefined;
    if (staged.stdout.trim().length > 0) {
      // WHY before the first commit: a stop between two commits must not leave a saved file with no proof it was here, or a person's later deletion of it would be undone
      if (this.seen) await this.seen((await this.git(space, ['diff', '--cached', '--name-only', '--diff-filter=d', '--no-renames', '-z'])).stdout.split('\0').filter(Boolean));
      if (this.commitBytes) await this.commitInSteps(space, message, this.commitBytes);
      const c = await this.git(space, ['commit', '-m', message]);
      // A benign failure here must be on the allowlist: a corrupt repo must not read as
      // "nothing to push".
      this.assertLocalOk(space, 'commit', c, isCommitBenign);
      // Benign is not committed: on a lock, HEAD is the PRIOR sha, and using it would report
      // pushed:true while the user's changes stayed local.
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
      // Non-fast-forward: merge, then push again. The pull's outcome MUST be on the result, or
      // the engine never materializes the peer's changes (stale resume, forked transcripts).
      const recovery = await this.pull(space);
      // The recovery pull made its own snapshot commit, so re-check before resending.
      const again = await this.dropOversizeFromOutgoing(space, 'origin/main');
      for (const f of again.held) if (!oversize.includes(f)) oversize.push(f);
      if (again.commit) commit = again.commit;
      if (!again.send) return { pushed: false, contacted: recovery.contacted === true, commit, oversize, updated: recovery.updated, conflictCopies: recovery.conflictCopies };
      const retry = await this.git(space, ['push', '-u', 'origin', 'main']);
      if (retry.code !== 0) {
        // Auth refusals must surface, or an expired token looks like "nothing to push".
        const auth = classifyGitAuthFailure(retry.stderr, retry.tokenUsed);
        if (auth) throwAuthFailure(auth);
        this.throwIfCorrupt(space, 'push', retry);
        // Silent: offline, a space with no commits, and non-fast-forward after a pull whose
        // download did not finish (next cycle retries). Everything else surfaces.
        const behindAfterFailedFetch = recovery.contacted !== true && NON_FAST_FORWARD.test(retry.stderr);
        if (!isNetworkFailureStderr(retry.stderr) && !NOTHING_TO_PUSH_YET.test(retry.stderr) && !behindAfterFailedFetch) {
          throw new Error(`Sync push failed for ${space.id}: ${stderrTail(retry.stderr)}`);
        }
      }
      // contacted: the retry landed or the recovery fetch reached origin (PushResult.contacted).
      return { pushed: retry.code === 0, contacted: retry.code === 0 || recovery.contacted === true, commit, oversize, updated: recovery.updated, conflictCopies: recovery.conflictCopies };
    }
    return { pushed: true, contacted: true, commit, oversize };
  }

  /**
   * Commit all but the last part of what is staged, in commits of about `limit` bytes each; the caller's commit takes the rest. WHY: the
   * Mesh sends history between devices a transfer at a time and can only stop between commits, so one commit holding a whole folder of
   * photos would be an update too big to ever send (mesh/files/project.ts stepToward).
   */
  private async commitInSteps(space: SyncSpace, message: string, limit: number): Promise<void> {
    const raw = (await this.git(space, ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z'])).stdout.split('\0');
    const staged: Array<{ rel: string; mode: string; oid: string }> = [];
    for (let i = 0; i + 1 < raw.length; i += 2) { const [, mode, , oid] = raw[i].split(' '); staged.push({ rel: raw[i + 1], mode, oid }); }
    const sizes = await mapLimit(staged, 16, async (f) => {
      if (this.travelsApart?.(f.rel)) return 0;   // only its note is committed
      try { return (await fs.promises.lstat(path.join(space.root, f.rel))).size; } catch { return 0; /* a removal */ }
    });
    const steps: (typeof staged)[] = [[]];
    let bytes = 0; let chars = 0;
    for (let i = 0; i < staged.length; i++) {
      // WHY removals wait for the last commit: a renamed file must not leave the other devices before its new name has reached them
      if (/^0+$/.test(staged[i].oid)) continue;
      // (names are passed on the command line, which Windows limits to about 32,000 characters)
      if (steps[steps.length - 1].length && (bytes + sizes[i] > limit || chars + staged[i].rel.length > 16_000)) { steps.push([]); bytes = 0; chars = 0; }
      steps[steps.length - 1].push(staged[i]); bytes += sizes[i]; chars += staged[i].rel.length + 80;
    }
    if (steps.length < 2) return;
    // WHY a second index and not `git commit -- names`: that re-reads the folder, and would put back a file this save had just taken out
    const env = { GIT_INDEX_FILE: path.join(this.gitDir(space), `youcoded-steps-${process.pid}`) };
    const run = async (args: string[]): Promise<string> => {
      const c = await this.git(space, args, env);
      this.assertLocalOk(space, 'commit', c, isCommitBenign);
      return c.stdout.trim();
    };
    try {
      const head = await this.git(space, ['rev-parse', '-q', '--verify', 'HEAD']);
      let parent = head.code === 0 ? head.stdout.trim() : '';
      await run(['read-tree', parent || '--empty']);
      for (const step of steps.slice(0, -1)) {
        // (--replace: a name that was a file and is now a folder, or the reverse)
        await run(['update-index', '--add', '--replace', ...step.flatMap((f) => ['--cacheinfo', `${f.mode},${f.oid},${f.rel}`])]);
        const tree = await run(['write-tree']);
        parent = await run(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message]);
        await run(['update-ref', 'HEAD', parent]);
      }
    } finally {
      await fs.promises.rm(env.GIT_INDEX_FILE, { force: true });
    }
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
    // Stats are async and bounded (every staged file, every cycle); order is preserved.
    const isOver = await mapLimit(staged, 16, async (rel) => {
      if (this.travelsApart?.(rel)) return false;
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
      // Checked: a reset losing an index.lock race leaves the big files staged
      // (dropOversizeFromOutgoing catches what slips through).
      const reset = await this.git(space, ['reset', '-q', '--', ...oversize]);
      this.assertLocalOk(space, 'reset', reset, isLockContended);
      // Exclude them so they are not re-staged. DEDUPED: a TRACKED file is re-staged anyway,
      // and blind appends grow info/exclude without bound.
      const excludePath = path.join(this.gitDir(space), 'info', 'exclude');
      // info/ may not exist on a phone-created repo.
      await fs.promises.mkdir(path.dirname(excludePath), { recursive: true });
      // Queued per file: two overlapping calls could both see "line missing" and append it.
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

  /** Over-cap files kept out through info/exclude and still over the cap. Only our lines
   *  start with "/" (init rewrites the file every launch). */
  private async excludedOversize(space: SyncSpace): Promise<string[]> {
    let lines: string[] = [];
    try { lines = (await fs.promises.readFile(path.join(this.gitDir(space), 'info', 'exclude'), 'utf8')).split('\n'); } catch { return []; }
    const rels = lines.filter(l => l.startsWith('/')).map(pathFromExcludeLine);
    const over = await mapLimit(rels, 16, async (rel) => {
      try { return (await fs.promises.stat(path.join(space.root, rel))).size > this.maxFileBytes; } catch { return false; }
    });
    return rels.filter((_, i) => over[i]);
  }

  /** The size cap's LAST line of defence, run before every push: if an unpublished commit
   *  holds an over-cap file, fold all unpublished commits into one without it. unstageOversize
   *  is not enough (a second app copy can re-stage before the commit), and one file GitHub
   *  refuses blocks every later upload. Safe: only commits that never left this device are
   *  rewritten, and files on disk are untouched. `held`: paths held back; `send`: whether
   *  anything is left to push (false also on a live lock, which heals next cycle). */
  private async dropOversizeFromOutgoing(space: SyncSpace, tipRef = 'origin/main'): Promise<{ held: string[]; send: boolean; commit?: string }> {
    const hasMain = await this.git(space, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']);
    if (hasMain.code !== 0 || !hasMain.stdout.trim()) return { held: [], send: true }; // nothing committed yet
    const tip = await this.git(space, ['rev-parse', '--verify', '--quiet', `refs/remotes/${tipRef}`]);
    const hasTip = tip.code === 0 && !!tip.stdout.trim();
    // blob:limit omits blobs of N bytes or more; --filter-print-omitted lists them with "~".
    // No --no-object-names: older git lacks it.
    const scan = await this.git(space, ['rev-list', '--objects',
      `--filter=blob:limit=${this.maxFileBytes + 1}`, '--filter-print-omitted',
      hasTip ? `${tipRef}..main` : 'main']);
    this.assertLocalOk(space, 'rev-list', scan);
    if (!scan.stdout.split('\n').some(l => l.startsWith('~'))) return { held: [], send: true };

    // Over-cap in main's tree AND different from the published tip (an untouched big file
    // already on GitHub is not held back).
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
    // A live writer holding a lock: benign, skip this cycle.
    const ok = (op: string, r: ExecResult) => { this.assertLocalOk(space, op, r, isLockContended); return r.code === 0; };

    if (hasTip) {
      // If the published tip is not contained, folding would undo a peer's changes: refuse.
      const contained = await this.git(space, ['merge-base', '--is-ancestor', tipRef, 'main']);
      if (contained.code !== 0) {
        throw new Error(`Sync push failed for ${space.id}: a file over the ${Math.round(this.maxFileBytes / (1024 * 1024))} MB limit is waiting to upload, and this device has not merged the latest changes from your other devices yet.`);
      }
      // Soft reset: HEAD moves to the published tip, index and files stay.
      if (!ok('reset', await this.git(space, ['reset', '-q', '--soft', tipRef]))) return { held, send: false };
      if (held.length && !ok('reset', await this.git(space, ['reset', '-q', tipRef, '--', ...held]))) return { held, send: false };
    } else {
      // Never published: make main unborn again and leave the big files out of the commit.
      if (!ok('update-ref', await this.git(space, ['update-ref', '-d', 'refs/heads/main']))) return { held, send: false };
      if (held.length && !ok('rm', await this.git(space, ['rm', '-q', '--cached', '--', ...held]))) return { held, send: false };
    }
    // Checked explicitly: git words "nothing to commit" several ways (a false "Couldn't
    // sync"), and pushing anyway sends a hub signal for nothing.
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
    // A lock-contended `add` means no snapshot: stop, or merge would run on a dirty tree.
    if (add.code !== 0 && isLockContended(add)) return { updated: false, conflictCopies: [], contacted: false };
    await this.unstageOversize(space);
    const dirtyR = await this.git(space, ['diff', '--cached', '--name-only']);
    this.assertLocalOk(space, 'diff', dirtyR);
    const dirty = dirtyR.stdout.trim();
    if (dirty) {
      const snap = await this.git(space, ['commit', '-m', `local snapshot before merge (${this.deviceName})`]);
      // Same benign rule as push()'s commit — see isCommitBenign.
      this.assertLocalOk(space, 'commit', snap, isCommitBenign);
      // A writer can also grab the lock between `add` and `commit`; merging dirty would
      // corrupt the result or throw a misleading "could not complete".
      if (snap.code !== 0 && isLockContended(snap)) return { updated: false, conflictCopies: [], contacted: false };
    }

    if (!(await this.hasRemote(space))) return { updated: false, conflictCopies: [], contacted: false };
    await this.reapStaleTmpPacks(space);
    const fetch = await this.fetchOrigin(space);
    if (fetch.code !== 0) {
      // Auth and corruption must not read as offline, which is silent.
      const auth = classifyGitAuthFailure(fetch.stderr, fetch.tokenUsed);
      if (auth) throwAuthFailure(auth);
      this.throwIfCorrupt(space, 'fetch', fetch);
      return { updated: false, conflictCopies: [], contacted: false }; // offline — never block
    }
    // Every return below follows a successful fetch, so origin was reached.
    const contacted = true;
    // A fresh device has no local `main`, and `main..origin/main` errors on an unborn branch.
    const localMain = await this.git(space, ['rev-parse', '--verify', '--quiet', 'main']);
    this.throwIfCorrupt(space, 'rev-parse', localMain);
    const hasMain = localMain.code === 0;
    if (hasMain) {
      const behind = await this.git(space, ['rev-list', '--count', 'main..origin/main']);
      this.throwIfCorrupt(space, 'rev-list', behind);
      if (behind.code !== 0 || behind.stdout.trim() === '0') return { updated: false, conflictCopies: [], contacted };
    }
    // checkout and merge silently replace files git does not manage here (ignored untracked
    // files, held-back never-sync edits). Save them first and put them back on every exit.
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
      // checkout takes a lock too, so contention is benign here as well.
      this.assertLocalOk(space, 'checkout', co, isLockContended);
      // Benign is not done: report updated only if the checkout ran.
      return { updated: co.code === 0, conflictCopies: [], contacted };
    }

    // --allow-unrelated-histories: a second device with existing content has its own root
    // commit, and git would refuse the merge forever.
    const merge = await this.git(space, ['merge', '--no-edit', '--allow-unrelated-histories', 'origin/main']);
    if (merge.code === 0) return { updated: true, conflictCopies: [], contacted };

    // Conflicts: resolve each convergently.
    const copies: string[] = [];
    const keepLocal: { rel: string; bytes: Buffer }[] = [];
    try {
      const list = await this.git(space, ['diff', '--name-only', '--diff-filter=U', '-z']);
      this.assertLocalOk(space, 'diff', list);
      for (const rel of list.stdout.split('\0').filter(Boolean)) {
        // Which sides exist comes from one checked index read: a failed probe read as "remote
        // deleted" (pushed everywhere) or "nothing of ours" (copy dropped).
        const staged = await this.git(space, ['ls-files', '-u', '-z', '--', rel]);
        this.assertLocalOk(space, 'ls-files', staged);
        const sides = new Set(staged.stdout.split('\0').filter(Boolean).map((e) => e.split(/\s+/)[2]));
        if (sides.size === 0) throw new Error(`no conflict stages listed for ${rel}`);
        if (space.kind === 'personal' && isPersonalKeptHere(rel)) {
          // An older build elsewhere changed a kept-here file. It stays out of the repo, and
          // holdUnmanaged puts this computer's bytes back at their own name, not as a copy.
          this.assertLocalOk(space, 'rm', await this.git(space, ['rm', '--cached', '-q', '--ignore-unmatch', '--', rel]));
          continue;
        }
        if (isNeverSyncPath(rel)) {
          // A "(from …)" copy of a secret would be a NEW file publishing it. The repo takes the
          // remote side; the disk keeps this device's bytes.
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
        // Raw bytes so binary and large files survive the copy intact.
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
      // A half-resolved merge leaves conflict markers in the user's files: abort, and remove
      // copies so the retry does not pile up duplicates.
      await this.git(space, ['merge', '--abort']);
      for (const c of copies) await fs.promises.rm(path.join(space.root, c), { force: true });
      throw e;
    }
    const commit = await this.git(space, ['commit', '--no-edit']);
    if (commit.code !== 0) {
      // Abort rather than leave a wedged repo, then THROW: a silent {updated:false} makes a
      // space that stopped converging look healthy.
      await this.git(space, ['merge', '--abort']);
      throw new Error(`Sync merge could not complete for ${space.id}: ${commit.stderr.trim() || 'git commit failed'}`);
    }
    for (const { rel, bytes } of keepLocal) await fs.promises.writeFile(path.join(space.root, rel), bytes);
    return { updated: true, conflictCopies: copies, contacted };
  }

  /** After Tier 1 pointed main at origin/main, match the disk without losing anything: a
   *  differing tracked file is kept as a "(from …)" copy, a missing one restored (no deletion
   *  is inferred). Never-sync files are left alone. Returns the copies. */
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

  /** `add -A`, then take never-sync paths (secrets) back out: a project's `!.env` overrides
   *  info/exclude. `reset`, NOT `rm --cached`: a new secret stays untracked, and an already
   *  published one stays frozen, so its local deletion never erases it on other devices. */
  private async stageAll(space: SyncSpace): Promise<ExecResult> {
    // WHY before the add: a nested repository with no commit yet makes `add -A` fail altogether
    const repos = this.leaveOut ? await this.excludeRepositories(space) : [];
    // WHY --ignore-errors in the Mesh only: one unreadable file must not stop the others being sent; its last committed version stays. The older GitHub sync still reports the failure.
    let add = await this.git(space, ['add', '-A', ...(this.leaveOut ? ['--ignore-errors'] : [])]);
    if (this.leaveOut) {
      const unreadable = await this.unreadableLeft(space, add);
      if (!unreadable) return add;
      add = { ...add, code: 0 };
      await this.unstageLeftOut(space, repos);
      this.lastLeftOut.push(...unreadable.map((p) => ({ path: p, why: 'unreadable' as const })));
    } else if (add.code !== 0) return add;
    const also = this.alsoStage ? await this.alsoStage() : [];
    for (let i = 0; i < also.length; i += 100) {
      const group = also.slice(i, i + 100);
      // WHY without literal pathspecs: check-ignore refuses them; "./" keeps a name that starts with ":" from being read as one. Exit 1, nothing listed: none ignored.
      const asked = await this.git(space, ['-c', 'core.quotePath=false', 'check-ignore', '--', ...group.map((f) => `./${f.about}`)], { GIT_LITERAL_PATHSPECS: '0' });
      const ignored = new Set(asked.stdout.split('\n'));
      const add = group.filter((f) => !ignored.has(`./${f.about}`)).map((f) => f.path);
      if (!add.length) continue;
      const forced = await this.git(space, ['add', '-f', '--', ...add]);
      // (one that vanished meanwhile is picked up as a deletion by the next save)
      if (forced.code !== 0) this.log(`[sync] ${space.id}: some comment files could not be saved; tried again at the next save`);
    }
    // Only with something to remove: `git rm` with no paths fails, which would stop the sync.
    if (space.kind === 'personal' && PERSONAL_KEPT_HERE.length > 0) {
      // Ignoring does not untrack. Out of the index (never off disk), so the next commit drops
      // them from the sync copy. Every pull stages first, so another computer's removal never
      // reaches files this one still tracks.
      const kept = await this.git(space, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...PERSONAL_KEPT_HERE.map((d) => d.slice(0, -1))]);
      // Not lock-benign: callers treat non-zero like a lost `add` and must not commit them.
      if (kept.code !== 0) return kept;
    }
    const staged = await this.git(space, ['diff', '--cached', '--name-only', '-z', '--no-renames']);
    this.assertLocalOk(space, 'diff', staged);
    const secret = await this.secretsAmong(staged.stdout.split('\0').filter(Boolean));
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
    await this.restoreNotDeleted(space);
    return add;
  }

  /** WHY last: whatever staged it, a deletion reaches the commit only if `keepEntries` lets it. The entry goes back exactly as the last commit had it. */
  private async restoreNotDeleted(space: SyncSpace): Promise<void> {
    if (!this.keepEntries || (await this.git(space, ['rev-parse', '-q', '--verify', 'HEAD'])).code !== 0) return;
    const gone = await this.git(space, ['diff', '--cached', '--name-only', '--diff-filter=D', '--no-renames', '-z', 'HEAD']);
    this.assertLocalOk(space, 'diff', gone);
    // (what the Personal share took out of its history on purpose stays out)
    const list = gone.stdout.split('\0').filter((p) => p && !(space.kind === 'personal' && isPersonalKeptHere(p)));
    if (!list.length) return;
    const keep = await this.keepEntries(list);
    // WHY in groups: one git call each was minutes for a folder of thousands; names go on the command line, which Windows limits to about 32,000 characters
    for (let i = 0; i < keep.length;) {
      const group: string[] = [];
      for (let chars = 0; i < keep.length && group.length < 200 && (!group.length || chars + keep[i].length < 16_000); i++) { group.push(keep[i]); chars += keep[i].length + 3; }
      this.assertLocalOk(space, 'reset', await this.git(space, ['reset', '-q', 'HEAD', '--', ...group]));
    }
  }

  /** What `add -A` could not take because it cannot be read; null when it failed for any other reason (a full disk, say), which still stops the round. */
  private async unreadableLeft(space: SyncSpace, add: ExecResult): Promise<string[] | null> {
    // a folder git cannot look into is only a warning; its committed files stay as they were
    const dirs = [...add.stderr.matchAll(/could not open directory '(.+?)\/?': /g)].map((m) => m[1]);
    if (add.code === 0) return dirs;
    const rest = await this.git(space, ['ls-files', '-m', '-o', '--exclude-standard', '-z']);
    this.assertLocalOk(space, 'ls-files', rest);
    const files: string[] = [];
    for (const p of new Set(rest.stdout.split('\0'))) {
      if (!p || p.endsWith('/') || dirs.some((d) => p.startsWith(`${d}/`))) continue;
      const full = path.join(space.root, p);
      const cannot = (await isUnreadable(full)) || (await fs.promises.lstat(full).then(() => false, (e: any) => e?.code === 'EACCES' || e?.code === 'EPERM'));
      if (!cannot) return null;
      files.push(p);
    }
    return dirs.length || files.length ? [...dirs, ...files].sort() : null;
  }

  /** What this history's private ignore list always holds. WHY one place: it is written at init and rewritten by excludeRepositories, and the second write must not drop the Personal space's kept-here folders or the carrier's extra ignores. */
  private baseIgnores(space: SyncSpace): string[] {
    return [...DEFAULT_IGNORES, ...(space.kind === 'personal' ? PERSONAL_KEPT_HERE : []), ...this.extraIgnores];
  }

  /** Shows again the single files the last save hid from `add -A` (folders stay hidden). WHY: a large file hidden while it was being written would not be seen by the next look for large files, and then go in whole. */
  async unhideFiles(space: SyncSpace): Promise<void> {
    const file = path.join(this.gitDir(space), 'info', 'exclude');
    const have = await fs.promises.readFile(file, 'utf8').catch(() => null /* benign: no list yet, so nothing is hidden */);
    const base = new Set(this.baseIgnores(space));
    if (have !== null) await fs.promises.writeFile(file, have.split('\n').filter((l) => base.has(l) || l.endsWith('/')).join('\n') + '\n');
  }

  /** Every nested repository in the folder, hidden from `add -A` through this history's private ignore list. */
  private async excludeRepositories(space: SyncSpace): Promise<string[]> {
    const file = path.join(this.gitDir(space), 'info', 'exclude');
    const base = this.baseIgnores(space);
    await fs.promises.writeFile(file, base.join('\n') + '\n');
    const others = await this.git(space, ['ls-files', '--others', '--exclude-standard', '-z']);
    this.assertLocalOk(space, 'ls-files', others);
    // git names a repository it would have to embed as a folder ("name/")
    const found = others.stdout.split('\0').filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1));
    const known: string[] = [];
    for (const dir of this.leaveOut!.repositories()) if (await fs.promises.lstat(path.join(space.root, dir, '.git')).then(() => true, () => false /* benign: no longer a repository */)) known.push(dir);
    const repos = [...new Set([...found, ...known])];
    const generated = (await this.leaveOut!.generated?.(others.stdout.split('\0').filter(Boolean), async (dir) => (await this.git(space, ['ls-files', '-z', '--', dir])).stdout !== '')) ?? [];
    // WHY here and not after the add: git itself refuses some of these names ("git~1"), which fails the whole add; and the other devices refuse an update that holds one
    const unsafe = others.stdout.split('\0').filter((p) => p && !p.endsWith('/') && this.leaveOut!.unsafe?.(p));
    if (repos.length || unsafe.length || generated.length) await fs.promises.writeFile(file, [...base, ...[...repos, ...generated].map((r) => `${excludeLineFor(r)}/`), ...unsafe.map(excludeLineFor)].join('\n') + '\n');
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

  /** Save every local file the remote could replace unnoticed: untracked (ignored) files and
   *  held-back never-sync edits (pull resets those afterwards so the merge does not refuse).
   *  Copies go under the git dir so a crash mid-merge keeps them; a failed save stops the pull. */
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
    const places = new Map<string, 'folder' | 'file' | 'nothing'>();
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
        // Windows says ENOENT, not ENOTDIR, for a path below a file.
        const above = e?.code === 'ENOTDIR' || e?.code === 'ENOENT' ? await this.fileAbove(space, rel, places) : null;
        if (above !== null) {
          // Either spelling: git keeps the old one when only the capitals of a name change on this disk.
          const asSent = rel.split('/').slice(0, above.split('/').length).join('/');
          if (this.isSynced(space, above, tracked) || this.isSynced(space, asSent, tracked)) continue; // git merges that file
          throw Object.assign(new Error(`ENOTDIR: a file that does not sync is where a folder is coming: ${above}`), { code: 'ENOTDIR' });
        }
        if (e?.code !== 'ENOENT') throw e; // could not save it: do not let the remote land
        if (!heldBack) continue; // absent — nothing to keep
        // A held-back local DELETION: remember it so the file stays deleted.
      }
      files.push({ rel, saved, heldBack });
    }
    return { dir, files };
  }

  /** The file sitting where a folder of `rel` is coming, as it is spelled on this disk, or null when
   *  nothing is in the way. `places` keeps each folder's answer for one pull of many files. */
  private async fileAbove(space: SyncSpace, rel: string, places: Map<string, 'folder' | 'file' | 'nothing'>): Promise<string | null> {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const above = parts.slice(0, i).join('/');
      let place = places.get(above);
      if (!place) {
        try { place = (await fs.promises.stat(path.join(space.root, above))).isDirectory() ? 'folder' : 'file'; }
        catch (e: any) { if (e?.code !== 'ENOENT') throw e; place = 'nothing'; }
        places.set(above, place);
      }
      if (place === 'nothing') return null; // so nothing below it either
      if (place === 'file') return this.nameOnDisk(space, parts.slice(0, i));
    }
    return null;
  }

  /** On Windows and Mac `notes` also finds `Notes`; git's list has only the real spelling. */
  private async nameOnDisk(space: SyncSpace, parts: string[]): Promise<string> {
    const real: string[] = [];
    for (const part of parts) {
      const names = await fs.promises.readdir(path.join(space.root, ...real));
      real.push(names.includes(part) ? part : names.find((n) => n.toLowerCase() === part.toLowerCase()) ?? part);
    }
    return real.join('/');
  }

  /** A file git does not sync could be replaced with nothing holding its bytes. */
  private isSynced(space: SyncSpace, rel: string, tracked: Set<string>): boolean {
    return tracked.has(rel) && !isNeverSyncPath(rel) && !(space.kind === 'personal' && isPersonalKeptHere(rel));
  }

  /** Put held files back after the remote landed. A secret keeps this device's bytes at its
   *  own name (a copy would be a second secret); anything else follows the conflict rule.
   *  Saved copies are deleted only when every file was put back. Returns the copies made. */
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
        // Kept-here files too: they no longer sync, so this computer's bytes stay at their name.
        if (now !== null && !isNeverSyncPath(rel) && !(space.kind === 'personal' && isPersonalKeptHere(rel))) {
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
    // lstat: a dangling link counts as taken, or the copy would be written through it.
    const taken = (name: string) => { try { return !!fs.lstatSync(path.join(space.root, name)); } catch { return false; } };
    while (taken(candidate)) {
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
    // Next to sync.git, not in the syncable config.json: the counter is per-device.
    return path.join(space.root, '.youcoded', 'gc-counter');
  }

  /** Every Nth sync, a LOCAL `git gc --auto --quiet` (the hidden repos grow without bound).
   *  It never rewrites history, so it cannot desync a peer. Best-effort: never throws. */
  async maybeGc(space: SyncSpace): Promise<void> {
    const file = this.gcCounterFile(space);
    let prev = 0;
    try { prev = parseInt(fs.readFileSync(file, 'utf8').trim(), 10); } catch { /* missing/corrupt → 0 */ }
    const { counter, shouldGc } = nextGcCounter(prev, this.gcInterval);
    // Persist first, so a failing gc is not retried on every sync.
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, String(counter));
    } catch { /* can't persist → next sync recomputes from stale/absent file, harmless */ }
    if (!shouldGc) return;
    try {
      await this.git(space, ['gc', '--auto', '--quiet']);
    } catch { /* best-effort; retries in another N syncs */ }
  }

  /** True when `sha`'s whole file tree is present locally (one tree, not history: fast). */
  private async isCompleteTip(space: SyncSpace, sha: string): Promise<boolean> {
    const r = await this.git(space, ['rev-list', '--objects', '--missing=print', '--no-walk', sha]);
    return r.code === 0 && !r.stdout.split('\n').some((l) => l.startsWith('?'));
  }

  /** Newest reflog entry of `ref` (other than `skip`) with a complete tree, or null. Read
   *  from the log file: git will not list a reflog whose current object is missing. */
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

  /** Step damaged branch tips back to their last complete save point and fetch only the gap,
   *  so a power cut that empties the newest commit does not force a full re-download. `main`
   *  returns to its pre-crash commit if GitHub has it (fewest spurious conflict copies).
   *  Never touches the worktree. */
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
      // A dropped origin/main is recreated by the fetch below.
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

  /** Two-tier corruption repair. Resolves when healed; throws when Tier 2 also fails. NEVER
   *  touches the user's files: every write is under <root>/.youcoded/. The engine allows one
   *  call per space per launch. */
  async repair(space: SyncSpace): Promise<RepairOutcome> {
    const gd = this.gitDir(space);
    // tier1Failure records why we fell to Tier 2, which the .broken-* backup cannot show.
    let zeroByteObjectsDeleted = 0;
    let tier1Failure: string | undefined;
    // ---- Tier 1: surgical; refetches only the gap when online, works offline ----
    if (fs.existsSync(path.join(gd, 'HEAD'))) {
      // Reap first: a power cut also leaves an orphaned lock, which would fail update-ref and
      // send a repairable repo to Tier 2.
      this.reapStaleLocks(space);
      zeroByteObjectsDeleted = deleteZeroByteObjects(gd);
      const rewound = await this.rewindDamagedTips(space);
      const tip = await this.git(space, ['rev-parse', '--verify', '--quiet', 'origin/main']);
      if (tip.code === 0) {
        const sha = tip.stdout.trim();
        // Check the tip's commit and WHOLE file tree (not just the root). No full fsck: too
        // slow. Deeper damage fails the next push and reaches Tier 2 on a later launch.
        const commitOk = (await this.git(space, ['cat-file', 'commit', sha])).code === 0;
        const treeOk = commitOk && await this.isCompleteTip(space, sha);
        if (commitOk && treeOk) {
          // The worktree matches this device's last commit, not origin/main (a crash between
          // fetch and merge). Moving main to origin/main would push that lag as edits, deleting
          // peers' new files. Keep a readable local tip; replace only an unreadable one.
          const local = await this.git(space, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']);
          const localSha = local.code === 0 ? local.stdout.trim() : '';
          const localOk = !!localSha && await this.isCompleteTip(space, localSha);
          const upd = localOk ? local : await this.git(space, ['update-ref', 'refs/heads/main', sha]);
          // The index may reference the just-deleted objects.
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
    // The worktree and the GitHub remote are the truth. The engine re-adds the remote
    // (an existing repo counts as success) and pull() adopts origin/main.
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

  /** Byte size of sync.git for the large-history warning. Bounded; 0 on error or no repo. */
  async gitDirSizeBytes(space: SyncSpace): Promise<number> {
    // Async walk: polled for every space, and a sync walk blocks the main thread.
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
        // Never follow symlinks (the depth cap covers Windows junctions).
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

  /** Folders git says are wholly ignored (info/exclude and every .gitignore). Asked of git so
   *  the watcher cannot disagree with what stageAll syncs. `--directory` does not descend an
   *  ignored folder, and never collapses one holding a tracked file. null on failure: the
   *  engine keeps its current scope, never watching less. */
  async ignoredDirs(space: SyncSpace): Promise<string[] | null> {
    const r = await this.git(space, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
    if (r.code !== 0) return null;
    return r.stdout.split('\0').filter(e => e.endsWith('/')).map(e => e.slice(0, -1));
  }
}
