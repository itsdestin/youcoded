// Mesh project files, the carrier for ONE synced folder (design 5.7, S8). Everything a device does with one project lives here:
// snapshot, send its history to the other devices, import theirs, check it, merge it, write it to the folder.
//
// HOW the pieces fit (design 5.7 "Carrier"):
//   <project>/.youcoded/sync.git          the hidden history GitTransport already keeps (staging, secrets guard, size cap, repair stay its job).
//                                         What another device sent is fetched into it under refs/mesh/<sender>/<tip>, which nothing but the
//                                         checks below reads; a refused tip loses its ref.
//   <project>/.youcoded/mesh-files/       state.json (decisions), journal.json (an apply in progress), in/ (chunks being received),
//                                         parked/ (bundles waiting for earlier history), tmp/
// Outgoing history leaves as incremental git bundles in durable frames, then the tip is told (live): "upload the bundle, then change the tip".
//
// THE LOOP (one `pump`): recover a crashed apply -> snapshot local edits (GitTransport's own stage+commit, no remote) -> import what arrived ->
// check it -> choose a head (merge.ts) -> apply to the folder -> publish our head -> send to each peer that lacks it. Correctness never depends on
// timing or on who sends first: a lost message is repaired by the next pump.
//
// SAFETY, in the order it happens to an incoming tip:
//   1. the bundle must name exactly refs/tips/<verified sender> and its prerequisites must be here (else it is PARKED and retried);
//   2. git's own strict object check runs on import (fetch.fsckObjects);
//   3. the WHOLE tree of the tip is scanned (inbound.ts): unsafe names, links, size, collisions -> REFUSED, named, never merged;
//   4. a tip that shares no root commit with our history is DIVERGED, ignored, never merged;
//   5. (files that execute are applied like any other file: no hold, no approval; owner, 2026-12-11)
//   6. secrets are kept in history but never written to the folder (skip-worktree), duplicate conflict copies likewise;
//   7. the folder is written only after a journal says what is about to happen, no existing file is overwritten without being kept, and a
//      crash at any point is finished or rolled forward by recover() (never half-applied).
import fs from 'fs';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import { CANNOT_HERE, GitTransport, isUnreadable, type LeftOut } from '../../sync-spaces/git-transport';
import type { RepairOutcome, SyncSpace } from '../../sync-spaces/types';
import { conflictCopyName, MAX_SYNC_FILE_BYTES } from '../../sync-spaces/guards';
import { inspectSyncRepo, untrustedRepoError } from '../../sync-spaces/repo-trust';
import { reportFailure } from '../../report-failure';
import { removeToTrash, sweepHolding, type TrashFn } from './trash';
import { ensureDir, ensureDirOne, readFileIfExists, syncDir, writeFileDurable } from '../fs-durable';
import { CarrierGit, CarrierGitError, writeHardenedAttributes, installedGitVersion, oldGitFlush, longPaths, MIN_GIT_VERSION, versionAtLeast, CarrierProgramsRefused } from './git-run';
import { deleteZeroByteObjects } from '../../sync-spaces/repair';
import { EMPTY_TREE, HistoryRepo, defaultTmpDir, hiddenCopies } from './merge';
import { MAYBE_GENERATED, generatedAmong } from './generated';
import { KEYNOTE_MARKS, isKeynoteBytes, keynotesOnDisk } from './keynote';
import type { BulkPace, PaceTicket } from '../bulk-pace';
import { commentsToSave } from './comments';
import { cannotTravel, neverSyncRule, parseLsTree, folderClash, scanTree, windowsCannotWrite, windowsName, foldComponent, isCommentsSidecar, type Issue, type Scan, type ScanOptions, type TreeEntry } from './inbound';
import { PERSONAL_FILES_ID, THEMES_ID, themeExcludeLines } from './internal-projects';
import { isAppPersonalPath, personalExcludeLines } from '../../sync-spaces/personal-folders';
import { rewriteOlderPersonalHistory } from './personal-history';
import { freeBytesNear } from './fetch-place';
import { formatMbWhole } from '../../../shared/format-bytes';
import { AgreedRecords } from './agreed';
import { HereRecord } from './here';
import { treeWhenStopped } from './stopped-history';
import { LARGE_TEMP, LargeStage, syncFile, clearTemps } from './large';
import { consolidateHistory, dirBytes, packLoose } from './store-tidy';
import { Inbox, InboxRefusal, type Assembled } from './inbox';
import { Keeping, KEPT_FOR_MS, type Away, type KeepLink, type Kept } from './keep';
import { BUNDLE_UNIT, CHUNK_BYTES, DEFAULT_MAX_BUNDLE_BYTES, KIND_CHUNK, KIND_HAVE, KIND_TIP, KIND_WANT, SEND_WINDOW, unitsOf, chunkBody, haveBody, tipBody, wantBody, CANNOT_MAX, type Cannot, type ChunkBody, type HaveBody, type TipBody, type WantBody } from './wire';
import { LARGE_MARK, assertOwnHiddenFolder, hasMeshMarker, hasOriginRemote, meshFolderIdentity, writeMeshMarker } from './mesh-roots';
import type { CborValue } from '../crypto/cbor';
import { testCopyFolderRefusal } from '../../test-copy';
import { GITHUB_PROJECT_PREFIX, githubProjectId, olderGitHubHistory, removeCoveredOldHistories } from './github-history';

/** The part of the link this carrier uses (a real `Link` satisfies it; so does a fake in a test). */
export interface FilesLink {
  sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer; bulk?: boolean; /** a progress answer: sent only under the connection's shared limit for them */ ack?: boolean }): boolean;
  /** Milliseconds until the link has room for more bulk pieces (0: now). Absent: no limit. */
  roomInMs?(): number;
  /** Milliseconds until the shared limit for progress answers has room (absent: no limit). */
  ackInMs?(): number;
  /** How many file bytes may be under way to that device (bulk-pace.ts). Absent: no limit. */
  pace?(way: 'in' | 'out', deviceHex: string): BulkPace;
  /** Storing a change for a device that is off (files/keep.ts). Absent: nothing is stored. */
  keep?: KeepLink['keep'];
  dropKept?: KeepLink['dropKept'];
}

/** Everything the user should be told, named. Each one is also logged (names and counts only, never file contents). */
export type FilesEvent =
  | { type: 'refused'; project: string; sender: string; tip: string; issues: Issue[] }
  | { type: 'dropped'; project: string; sender: string; paths: string[] }
  | { type: 'diverged'; project: string; sender: string; tip: string }
  | { type: 'bundle-rejected'; project: string; sender: string; why: string }
  | { type: 'unsafe-outgoing'; project: string; issues: Issue[] }
  | { type: 'blocked'; project: string; why: string; noRoom?: true }
  | { type: 'kept-local'; project: string; paths: string[] }
  | { type: 'folder-mismatch'; project: string; paths: string[] }
  | { type: 'merged'; project: string; copies: string[] };

export interface ProjectOptions {
  space: SyncSpace;
  projectId: string;
  /** Run at every save of the folder (Claude's notes about the project go to the person's other computers then, never through this history). */
  notes?: () => Promise<void>;
  /**
   * Start this project's history from a root commit that is the SAME on every device (an empty folder, a fixed author and date), when it has no history yet. WHY: a project that every device creates for itself (the personal Pages folder) would otherwise start with
   * a different root on each device, and the carrier ignores a tip that shares no root with its own history ("diverged"). With one shared root, each device's first save sits on top of it, and the first meeting of two devices is an ordinary merge from an empty base:
   * a file only one has is added, a file both have with the same bytes is left alone, and a file both have with different bytes is kept as two ("(from device, date)"). Nothing is ever deleted by it.
   */
  seedRoot?: boolean;
  /** A copy still being unpacked (the fetcher's temporary project): its folder is ours by construction, so the project-identity check is skipped and a retry under another id may rewrite the mark. */
  unpacking?: boolean;
  /** Move a file to the system trash (Electron's `shell.trashItem`, or the headless equivalent). Without it, or when it fails, removed files go to the holding place (files/trash.ts). */
  trash?: TrashFn;
  /** Test seam: the longest the system trash may take (default 10 s). */
  trashMs?: number;
  /** A file here is about to be replaced by another device's change (main/artifacts/file-versions.ts keeps what was there). */
  replaced?: (absPath: string) => Promise<void>;
  /** Called when the list of things that need a person (status().attention) gained or lost an entry. */
  onAttention?: () => void;
  /** Does that device still keep this project? */
  peerHas?: (deviceHex: string) => Promise<boolean>;
  /** Is the older sync syncing two ways now? Absent: yes. The refusal below applies only then (a push-only backup keeps a remote in the same hidden place and writes no files). */
  oldSyncTwoWay?: () => boolean | Promise<boolean>;
  deviceName: string;
  /** This device's 32-hex id (names its bundle ref). */
  selfId: string;
  link: FilesLink;
  /** Link group for this project's frames. */
  group: string;
  /** The other devices to send to (32-hex ids). */
  peers: () => string[];
  /** Is this device connected to the relay right now? Project files travel only to a device that is (nothing is stored at the relay for an absent one: it asks again when it returns). Default: yes. */
  online?: (peer: string) => boolean;
  /** May a change be stored for a device that is off? No while "Enable cloud caching?" is off, or while a super-host is on to pass it along. Default: yes. */
  mayKeep?: () => boolean | Promise<boolean>;
  /** Who holds a change for a device that is off: the server (cloud caching on) and the devices that are super-hosts. */
  holding?: () => Promise<{ server: boolean; superHosts: string[] }>;
  onEvent?: (e: FilesEvent) => void;
  log?: (m: string) => void;
  maxBundleBytes?: number;
  maxFileBytes?: number;
  /** Files over this stay out of history as a note (files/large.ts). Absent: off, until the files themselves can be fetched. */
  largeFileBytes?: number;
  /** Told when large files are waiting for their bytes (files/large-fetch.ts fetches them). */
  /** Which run of syncing this is: it rises each time a stopped project is synced again. Every stored change carries it.
   *  WHY asked and never kept: it rises under a project that stays registered (this device was off through a Stop and the switch back on). */
  run?: () => Promise<number>;
  /** False: big files are only listed until asked for (a phone). */
  fetchesLarge?: boolean;
  onArriving?: (projectId: string) => void;
  /** Test seam: the first wait before a file that could not be written is tried again. */
  lockedRetryMs?: number;
  /** Test seam: the room free near a path. Default: the real, async statfs. */
  freeBytes?: (near: string) => Promise<number>;
  /** Test seam: which disk a folder is on. */
  devOf?: (folder: string) => Promise<number>;
  /** A folder of the app's own, outside every project: where a save counter is kept that a restored backup of the project cannot roll back. */
  counterDir?: string;
  /** Does the user's file system fold names (collision check)? Default: Windows and macOS. */
  /** This device cannot write some file names (Windows, the default there; see inbound.ts windowsCannotWrite). A test passes true. */
  windowsNames?: boolean;
  /** The names a folder lists (default: the disk's). A test stands in a disk that answers to a name it does not list. */
  listFolder?: (dir: string) => Promise<string[]>;
  foldsNames?: boolean;
  /** Test hook: throw at a named point to model a crash. Never set in production. */
  crash?: (point: string) => void;
  /** Test knobs: the least time between progress answers (default 250 ms) and how long an unanswered piece waits for a late one (default 250 ms). */
  ackMinMs?: number; ackLateMs?: number; /** how long an unanswered update waits before it is sent again (default 20 s) */ resendMs?: number;
  now?: () => number;
  /** Test only: let the inner GitTransport run against a planted repository config. */
  unsafeRepoForTests?: boolean;
  gitTransport?: GitTransport;
  /** How long a very large change (most of the files gone) must stay unchanged before it is sent (default 60 s). */
  brakeMs?: number;
  /** The longest a large deletion is held back in all, however the folder keeps changing (default 10 minutes). */
  brakeMaxMs?: number;
}

// WHY: after a commit git starts its own tidy-up in the background. It rewrites the whole history, and beside the app's own gathering (consolidateSoon) each keeps
// the copy it wrote: the project then takes about three times its size. The app tidies for itself, so git's waits its turn in the queue (gcLocked) or does not run.
const NO_BACKGROUND_TIDY = ['-c', 'maintenance.auto=false', '-c', 'gc.autoDetach=false'];
// How many rounds in a row the tidy-up may be skipped while other work waits (see gcLocked). It is not a hard cost: the tidy-up only counts a round and runs `git gc --auto`, which does nothing until a repack is really due.
const GC_MAX_SKIPS = 20;
/** The project folder is not there, cannot be read, or is empty while the history has files: a round must not read that as "the person deleted everything". */
/** Room left alone when another device's files are written here, and the size of an update that is written without asking about room. */
const KEEP_FREE_BYTES = 1024 ** 3;
/** Room kept free on a second drive beyond the file moved or placed there. */
const OTHER_DISK_SPARE = 10 * 1024 * 1024;
const SMALL_UPDATE_BYTES = 16 * 1024 ** 2;
export class ProjectRootGone extends Error { constructor(readonly why: 'missing' | 'unreadable' | 'empty' | 'other' | 'history-gone') { super(`this project's folder is ${why === 'empty' ? 'empty' : why === 'missing' ? 'not found here' : why === 'other' ? 'now a different folder (it is never adopted)' : why === 'history-gone' ? 'here without its hidden history (it is not rebuilt on a guess)' : 'not readable'}`); } }

interface State {
  peerHeads: Record<string, string>;
  refused: Record<string, string>;
  diverged: Record<string, string>;
  noted: string[];
  /** THE list of what is not syncing, with why, so a screen can say so: what the last save left out, and what waits to be written here (`held`). */
  leftOut?: LeftOut[];
  /** Each other device's own list of what it can never have (noteNames). */
  peerCannot?: Record<string, Cannot[]>;
  /** Incoming files this disk could not take yet (`base` = what was on disk there, '' = nothing): written once the way is clear (writeHeld). Not saved as anything meanwhile (holdBack). */
  held?: Held;
  /** Set by rejoinWithoutBase(): this device made a fresh history from its folder (the old one was lost). Other devices' histories share nothing with it, and are joined against the list of what both last held (agreed.ts), or an EMPTY base. */
  rejoin?: boolean;
  /** The first other device's history has been taken in (our own is not sent before that: it would be refused as unrelated there). */
  rejoined?: boolean;
  /** The last version this device got from GitHub before the Mesh took over: the other device that synced with the same repository has it, or a newer one. */
  sharedBase?: string;
  /** The newest commit of ours each device was seen to hold, and what is stored at the server for the ones that are off (files/keep.ts). */
  lastHeld?: Record<string, string>;
  kept?: Kept;
  /** Versions named by the lists of what both devices held (agreed.ts) that belonged to a history since replaced. */
  older?: string[];
  /** The last few updates taken in ("<sender>:<transfer>"), newest last: a "done" answer that was lost is said again (onChunk). */
  took?: string[];
  /** Files another device deleted that could not be moved to the trash (path -> the version to move). Left out of saves meanwhile, or they would come back everywhere. */
  toTrash?: Record<string, string>;
  /** Names set aside because this device's file system takes them for another name (keepOneName), now and before the last apply. */
  aside?: string[];
  asideWas?: string[];
}
type Why = 'blocked' | 'unwritable' | 'unreadable' | 'arriving' | 'missing';
type Held = Record<string, { base: string; why: Why }>;
/** git itself says the history is broken (its "fatal" exit). Anything else (killed, out of time, out of memory or room, too many files open) says nothing about the history: it is tried again. */
const saysBroken = (r: { code: number; err: string }): boolean => r.code === 128 && !/out of memory|cannot allocate|too many open files|no space left|resource temporarily unavailable|unable to create thread/i.test(r.err);
const isCant = (l: { why: string }): boolean => l.why === 'name' || l.why === 'capitals';
/** The part of a set-aside path that clashes, and the spelling it clashes with (a file, or a folder on the way to it); null when only one spelling is left. */
function capitalsPair(aside: string, names: readonly string[]): [string, string] | null {
  const parts = aside.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const here = parts.slice(0, i).join('/'); const key = parts.slice(0, i).map(foldComponent).join('/');
    for (const n of names) {
      const other = n.split('/').slice(0, i);
      if (other.length === i && other.join('/') !== here && other.map(foldComponent).join('/') === key) return [here, other.join('/')];
    }
  }
  return null;
}
/** WHY: these names are moved and written by path, and the saved state is a file anyone can have put in a folder. */
function dropOutsideNames(state: State): void {
  const inside = (p: string): boolean => p.replace(/\/$/, '').split(process.platform === 'win32' ? /[\\/]/ : '/').every((part, i) => part !== '' && part !== '.' && part !== '..' && foldComponent(part) !== '.git' && (foldComponent(part) !== '.youcoded' || (i === 0 && isCommentsSidecar(p))));
  for (const held of [state.held, state.toTrash]) for (const p of Object.keys(held ?? {})) if (!inside(p)) delete held![p];
  if (state.leftOut) state.leftOut = state.leftOut.filter((l) => inside(l.path));
}
const emptyState = (): State => ({ peerHeads: {}, refused: {}, diverged: {}, noted: [] });
const HEX32 = /^[0-9a-f]{32}$/;
/** F6 repair timing: how long a tip may be unheld before we ask, how many times we ask in quick succession (then only every WANT_SLOW_MS). */
const WANT_AFTER_MS = 30_000;
const WANT_TRIES = 5;
const WANT_SLOW_MS = 10 * 60_000;
/** First wait before a file that could not be written is tried again; it doubles up to six times this (a minute). */
const LOCKED_RETRY_MS = 10_000;
/** A transfer that has heard nothing for this long is offered again from what the receiver last said it holds (a piece or an answer was lost, or the other device went away and came back). */
const IDLE_RESEND_MS = 20_000;
/** How long after "quitting" a round stores without waiting. */
const HURRY_MS = 30_000;
/** How often an unanswered update is sent again by itself before it is left to the next round or hello. */
const RESENDS_UNANSWERED = 6;
/** Finished transfers remembered for a late "are you done": a few per other device is plenty, each sends one at a time. */
const TOOK_KEPT = 32;
/** How many times a transfer may be started over because the receiver found it damaged before it is given up on loudly. */
const MAX_RESTARTS = 3;
/** How long a peer's "I am rebuilding" flag counts, and how long an unrelated tip is waited for before it is called a divergence. */
const REJOIN_FLAG_MS = 10 * 60_000;
/** A repair's full read of the history: the longest it may take, and the most it holds in memory at once (one bigger file is read alone). */
const WHOLE_READ_MS = 5 * 60_000;
const WHOLE_READ_BATCH = 32 * 1024 ** 2;
/** How far back in the branch's log a repair looks (each try reads the whole history). */
const LOG_PLACES_TRIED = 10;
/** The most a received tip's file listing may print: several times what the most entries a project may hold take. */
const MAX_LISTING_BYTES = 64 * 1024 * 1024;
/** The least time between two progress answers for one transfer, and the longest an unanswered piece waits (see onChunk). */
const ACK_MIN_MS = 250; const ACK_LATE_MS = 250;
/** How long files still being written may keep inbound merges waiting (review of the third live run, S3): after this the merge goes ahead and those files stay out of the commit. */
const MERGE_BLOCK_MAX_MS = 30_000;
/** The longest a large deletion is held back, however the folder keeps changing underneath it (the hold compared only counts, so constant churn restarted it for ever). */
const BRAKE_MAX_MS = 10 * 60_000;
/** Things that end by themselves: a screen hears of one only once it has lasted this long (the first word of the reason code). Anything not listed is shown at once. */
const SHOWN_ONLY_AFTER_MS: Record<string, number> = {
  'large-deletion': 15 * 60_000, 'file-kept-changing': 15 * 60_000, 'transfer-stopped': 30 * 60_000,
  'history-rebuilt': 30 * 60_000, 'update-never-arrived': 60 * 60_000,
};
/** A stopped transfer is cut again after this long without the receiver's hello (the watcher's slow round brings the call). The wait doubles at each further stop until one of our updates
 *  is taken in: a device that goes on refusing (disk full, damaged history) is not sent the whole project every few minutes for ever, and still gets it once it can. */
const STOPPED_RETRY_MS = 5 * 60_000;
const STOPPED_RETRY_MAX_MS = 60 * 60_000;

/** An update waiting in `out` for a device to confirm it, named so that it can go on after a restart: `<device>-<transfer id>-<head>-<base or all>.bundle`. */
const OUT_NAME = /^([0-9a-f]{32})-([0-9a-f]{32})-([0-9a-f]{40})-([0-9a-f]{40}|all)\.bundle$/;
/** One bundle on its way to one device over the live lane (nothing of it is stored at the relay). `have` is what the receiver last said it holds, `inflight` what was sent and not yet confirmed. */
interface Transfer { /** most pieces ever held at once (see onHave) */ best: number; id: Buffer; file: string; total: number; sha: Buffer; head: string; count: number; base: string | null; /** units (BUNDLE_UNIT) the receiver holds */ have: Set<number>; /** pieces under way, by first unit: their length in units and the room they hold (bulk-pace.ts) */ inflight: Map<number, { units: number; ticket?: PaceTicket }>; lastMove: number; restarts: number; /** the receiver keeps refusing it: nothing more is sent until the slow retry or its next hello */ stopped?: boolean; /** sends again when no answer comes (watchSend) */ quiet?: ReturnType<typeof setTimeout>; unanswered?: number }
const SHA = /^[0-9a-f]{40}$/;

interface SendPlan { sent: number; /** resolves to the number of updates that could not be cut (a send to a connected device is paced by that device's answers and needs no waiting) */ finish(): Promise<number> }
/** What `offer` reports about a project (names and numbers; never contents). `dropped` = in the history but never written to another device's folder (secrets, hidden duplicates); `oversize` = left out for size. */
export interface ProjectOffer { head: string | null; count: number; files: number; /** what comes with the copy: large files follow it and are not counted */ bytes: number; /** the large files' own size */ largeBytes?: number; historyBytes: number; dropped: string[]; oversize: string[]; issues: Issue[] }
export interface PumpResult { /** a device that is off does not have the newest change stored for it yet: a round a little later stores it */ unstored?: boolean; committed?: string; /** how many files were held back as still being written (nothing was merged this round) */ held?: number; /** how many files a very large deletion would remove: held back until the folder has been quiet for a minute */ braked?: number; oversize: string[]; updated: boolean; copies: string[]; sent: number; sendFailures: number; head: string | null }

/** Has a file been written since? (no content read: size, times and which file it is) */
const stampOf = (st: fs.Stats | null | undefined): string => (st ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : '');

/** syncDir for a folder of the person's own: some disks (a phone's shared storage, a network share) cannot flush a folder at all, and that must not stop sync. */
const flushFolder = (dir: string): Promise<void> => syncDir(dir).catch((e: NodeJS.ErrnoException) => { if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EACCES'].includes(e.code ?? '')) throw e; });

export class MeshProject {
  readonly inner: GitTransport;
  private readonly root: string;
  private readonly histDir: string;
  private readonly meshDir: string;
  private readonly sgit: CarrierGit; // sync.git
  private readonly hist: HistoryRepo;
  private readonly inbox: Inbox;
  private state: State = emptyState();
  private readonly here: HereRecord;
  private readonly agreed: AgreedRecords;
  private readonly agreedAt = new Map<string, string>();
  private joinCopies: string[] = [];
  private readonly large: LargeStage;
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly scanCache = new Map<string, Scan>();
  private readonly ownScan = new Map<string, Scan>();
  /** The bundle in flight to each peer (at most one: a newer snapshot REPLACES it, the new bundle holds everything the old one did). */
  private readonly out = new Map<string, Transfer>();
  private readonly offlineNoted = new Set<string>();
  private readonly stopReported = new Map<string, number>();
  private readonly owe = new Set<string>();
  /** Tips peers told us about that we did not hold when told: key `${sender}:${tip}` -> when first seen and how many times we asked. Memory only (a restart simply starts waiting again). */
  private readonly unheldTips = new Map<string, { sender: string; tip: string; since: number; asked: number; lastAsk: number; told?: boolean }>();
  private readonly warnedOutgoing = new Set<string>();
  readonly stats = { bundlesSent: 0, imports: 0, parked: 0, rejected: 0 };

  private ignores: string[] = [];

  constructor(readonly o: ProjectOptions) {
    this.root = o.space.root;
    this.histDir = path.join(this.root, '.youcoded', 'sync.git');
    this.meshDir = path.join(this.root, '.youcoded', 'mesh-files');
    this.agreed = new AgreedRecords(path.join(this.meshDir, 'agreed'));
    this.sgit = new CarrierGit({ gitDir: this.histDir, cwd: this.root, workTree: this.root, stopSignal: (args) => (args.includes('bundle') && args.includes('create') ? this.halt.signal : this.saving) });
    this.hist = new HistoryRepo(this.sgit, defaultTmpDir(this.histDir));
    this.inbox = new Inbox(path.join(this.meshDir, 'in'), { maxBytes: o.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES, crash: o.crash });
    // WHY the longer secrets list (design 5.7): what is staged here is what leaves this device, so the list inbound also applies to the sending side
    this.here = new HereRecord(this.root, path.join(this.meshDir, 'here.json'), o.selfId, o.devOf, o.counterDir && path.join(o.counterDir, o.projectId.replace(/[^\w.-]/g, '_')));
    this.large = new LargeStage({ stopSignal: () => this.saving, seenFile: path.join(this.meshDir, 'large-seen.json'), save: async (file, bytes) => { await this.rootStill(); await this.gone(() => ensureDirOne(this.meshDir)); await writeFileDurable(file, bytes, 0o600, true); }, crash: o.crash, root: this.root, git: this.sgit, notes: this.hist.notes, limit: o.largeFileBytes ?? Number.MAX_SAFE_INTEGER,
      madeByProgram: (rels) => generatedAmong(this.root, rels, async (dir) => (await this.sgit.run(['ls-files', '-z', '--', dir])).out !== ''),
      keptOut: async (rel) => (await this.secretsStaged([rel])).length > 0 || cannotTravel(rel) || this.neverHere(rel) || this.cannotTouch(rel) });
    this.inner = o.gitTransport ?? new GitTransport({ stopSignal: () => this.saving, keepEntries: (deleted) => this.notDeleted(deleted), seen: (rels) => this.seenHere(rels), moreConfig: () => [...oldGitFlush(), ...longPaths(), ...NO_BACKGROUND_TIDY], travelsApart: (rel) => this.large.noted.has(rel), commitBytes: Math.floor((o.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES) / 4), oversizeLeavesSync: true, neverPush: true, leaveOut: { repositories: () => (this.state?.leftOut ?? []).filter((l) => l.why === 'repository').map((l) => l.path), unsafe: (rel) => cannotTravel(rel) || this.large.notYet.has(rel), generated: async (untracked, anythingSynced) => this.noteGenerated(await generatedAmong(this.root, untracked, anythingSynced)) }, holdBack: () => this.holdBack(), alsoStage: () => commentsToSave(this.root), deviceName: o.deviceName, maxFileBytes: o.maxFileBytes, log: o.log, unsafeRepoForTests: o.unsafeRepoForTests, secretsAmong: (rels) => this.secretsStaged(rels),
      // WHY "*.key" is let back in here: whether one is a presentation or a secret is told by looking at it (keynote.ts), which git cannot
      extraIgnores: this.ignores = ['!*.key', `*${LARGE_TEMP}*`, ...MAYBE_GENERATED.map((d) => `!${d}/`), ...(o.projectId === PERSONAL_FILES_ID ? personalExcludeLines() : [])] });
  }

  /** WHY by the project's id and not an option: every way a project is started (first share, restart, repair) must keep the same things out. */
  private get keepOut(): ((rel: string) => boolean) | undefined { return this.o.projectId === PERSONAL_FILES_ID ? isAppPersonalPath : undefined; }
  /** Folders the watcher need not look into (the generated ones of the last save, and whatever the service adds). The same set for as long as the project lives. */
  readonly unwatched = new Set<string>();
  private generatedDirs: string[] = [];
  private noteGenerated(dirs: string[]): string[] {
    for (const d of this.generatedDirs) this.unwatched.delete(d);
    for (const d of dirs) this.unwatched.add(d);
    return (this.generatedDirs = dirs);
  }
  private async secretsStaged(rels: string[]): Promise<string[]> {
    // WHY the saved version answers for what is gone: the removal of a presentation must travel like any other
    const keynotes = await keynotesOnDisk(this.root, rels, async (k) => {
      const saved = parseLsTree((await this.sgit.run(['ls-tree', '-r', '-l', '-z', 'HEAD', '--', k], { ok: true })).out);
      return (await this.keynoteBlobs(saved)).size > 0 || saved.some((e) => KEYNOTE_MARKS.includes(e.path.slice(k.length + 1).split('/')[0]));
    });
    return rels.filter((rel) => neverSyncRule(rel, keynotes) !== null || this.keepOut?.(rel) === true);
  }
  private readonly keynoteSeen = new Map<string, boolean>();
  private async keynoteBlobs(entries: readonly TreeEntry[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (const e of entries) {
      if (e.type !== 'blob' || !/\.key$/i.test(e.path)) continue;
      let is = this.keynoteSeen.get(e.oid);
      if (is === undefined) {
        // (over the cap it is refused whatever it is)
        is = (e.size ?? 0) <= (this.o.maxFileBytes ?? MAX_SYNC_FILE_BYTES) && isKeynoteBytes((await this.sgit.bytes(['cat-file', 'blob', e.oid])).out);
        this.keynoteSeen.set(e.oid, is);
      }
      if (is) found.add(e.oid);
    }
    return found;
  }
  private scanOptions(): ScanOptions { return { maxFileBytes: this.o.maxFileBytes, foldsNames: this.o.foldsNames, windowsNames: this.windowsNames, keepOut: this.keepOut }; }
  private get windowsNames(): boolean { return this.o.windowsNames ?? process.platform === 'win32'; }
  /** Never create, change or remove this path in the folder. WHY by name too, not only the scan of the new version: a DELETION is not in it, and on Windows "notes." would reach the file "notes". */
  private neverHere(p: string): boolean { return this.windowsNames && windowsCannotWrite(p); }
  /** Files of this project that are not on this device because it cannot write their names, for a screen to list. Read from the history, so it survives a restart. */
  notWrittenHere(): Promise<string[]> {
    return this.serial(async () => { const head = await this.head(); return head ? [...(await this.ownScanOf(head)).unwritable] : []; });
  }

  private log(m: string): void { (this.o.log ?? (() => {}))(`[mesh-files] ${this.o.projectId}: ${m}`); }
  /** Devices that asked for an update in this run (onWant). */
  private askedBy = new Set<string>();
  private now(): number { return (this.o.now ?? Date.now)(); }
  /** Say something to the user's side and to the log: names and counts only. */
  private emit(e: FilesEvent): void {
    const detail = 'paths' in e ? `${e.paths.length} path(s)` : 'issues' in e ? `${e.issues.length} issue(s): ${[...new Set(e.issues.map((i) => i.code))].join(',')}` : 'copies' in e ? `${e.copies.length} copy(ies)` : 'why' in e ? e.why : '';
    if (e.type !== 'merged') reportFailure({ what: `use project files from another device (${e.type}: ${detail})`, where: 'mesh.files', scope: this.o.projectId });
    this.log(`${e.type} ${detail}`);
    this.o.onEvent?.(e);
  }

  /** Run `fn` after everything queued before it: one operation at a time per project (a pump, a received chunk, an approval). */
  /** Operations queued or running (this one included while it runs). */
  #pending = 0;
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    this.#pending++;
    const run = this.chain.then(fn, fn);
    void run.then(() => { this.#pending--; }, () => { this.#pending--; });
    // benign: the failure reaches the caller through `run`; this copy only keeps the queue moving for the next operation
    this.chain = run.catch(() => {});
    return run;
  }

  // ---- setup ------------------------------------------------------------------------------------------------------------------

  async init(): Promise<void> {
    // WHY: after a power cut the damage is usually met here, at the next start; without this the project never started again and no round could find it
    try { await this.initOnce(); }
    catch (e) { if (!(await this.repairIfDamaged(e))) throw e; await this.initOnce(); }
  }

  private initOnce(): Promise<void> {
    return this.serial(async () => {
      const outside = testCopyFolderRefusal(this.root); // before anything is written there
      if (outside) throw new Error(outside);
      const v = await installedGitVersion();
      // WHY refuse: an older git lacks options the carrier depends on (git-run.ts)
      if (!v || !versionAtLeast(v, MIN_GIT_VERSION)) throw new Error(`Project files cannot be shared: this computer's git is ${v ? v.join('.') : 'unknown'}, and version ${MIN_GIT_VERSION.join('.')} or newer is needed.`);
      await assertOwnHiddenFolder(this.root);   // first: everything below writes or removes in there
      // (what a stop in the middle of writing a file left behind: each is a whole copy of it)
      await fs.promises.rm(path.join(this.meshDir, 'tmp'), { recursive: true, force: true }).catch(() => undefined /* benign: only disk space, asked again at the next start */);
      // WHY refused here and not only in the request guard: the older sync keeps its GitHub history in the same hidden place; adopting it would write one history from two systems
      const olderHistory = await hasOriginRemote(this.root);
      if (olderHistory && (await (this.o.oldSyncTwoWay?.() ?? true))) throw new Error('This folder is already kept in sync by the older sync; project files cannot share it as well.');
      // WHY moved aside and not adopted (every way of registering a project passes through here): a history with an `origin` and no mesh marker is the older sync's, with GitHub's `main` behind it. The new system starts its OWN
      // history next to it; the old one is renamed, never deleted (the person's GitHub copy and any backup commits stay recoverable).
      let justSetAside: string | undefined;
      if (olderHistory && !(await hasMeshMarker(this.root))) {
        const dir = path.join(this.root, '.youcoded');
        justSetAside = `sync.old-${Date.now()}.git`;
        await fs.promises.rename(path.join(dir, 'sync.git'), path.join(dir, justSetAside));
      }
      // WHY the marker BEFORE the history exists: a start that fails half way still leaves "this hidden history is mesh's own", so the next try adopts it (after the usual trust check) instead of calling it foreign
      await writeMeshMarker(this.root, this.o.projectId, this.o.unpacking === true);
      // (read here and not in the constructor: it sizes every theme, which must not hold the app up)
      if (this.o.projectId === THEMES_ID) for (const line of await themeExcludeLines(this.root)) if (!this.ignores.includes(line)) this.ignores.push(line);
      await this.inner.init(this.o.space);
      if (this.o.projectId === PERSONAL_FILES_ID) await this.startPersonalHistory();
      else if (this.o.seedRoot) await this.seedSharedRoot();
      await ensureDir(this.meshDir);
      await this.loadState();
      this.tellArriving();
      await this.continueOlderHistory();
      // WHY after it: an older history whose every commit is now in this one is a second copy of it on the disk
      try { await removeCoveredOldHistories(this.root, this.histDir, justSetAside); }
      catch (e) { this.log(`could not tidy an older history (it stays): ${(e as Error).message.slice(0, 120)}`); }
      await this.recoverLocked();
      await this.resumeSends();
    });
  }

  /** A project that was synced through GitHub starts the Mesh history where the older one ended, not from nothing. WHY: the two devices then combine against the version they last shared, so a change or a
   *  deletion made on one side just arrives; starting fresh would keep two copies of every file that differs and bring deleted files back. The older history is only read. */
  private async continueOlderHistory(): Promise<void> {
    if (this.o.unpacking || !this.o.projectId.startsWith(GITHUB_PROJECT_PREFIX) || (await this.head()) !== null) return;
    const old = await olderGitHubHistory(this.root);
    if (!old || githubProjectId(old) !== this.o.projectId) return;
    await this.sgit.run(['fetch', '--quiet', '--no-tags', old.gitDir, '+refs/heads/main:refs/remotes/mesh/older']);
    await this.seenByOlderSync(old.head);
    await this.sgit.run(['update-ref', 'refs/heads/main', old.head]);
    // WHY: the index then matches the history, so the next save records only what the folder changed since
    await this.sgit.run(['read-tree', old.head]);
    this.state.sharedBase = old.fromGitHub; await this.saveState();
    this.log('continuing the history this project had on GitHub');
  }

  /** The Personal share's first commit: the empty one every device has, or on top of it what this device kept in step through GitHub (personal-history.ts).
   *  WHY `main` is written once, at the end: a start that dies half way must try again, not be left on the empty commit for good. */
  private async startPersonalHistory(): Promise<void> {
    if (await this.head() !== null) return;
    const root = await this.sharedRootCommit();
    const old = await olderGitHubHistory(this.root);
    if (!old) { await this.sgit.run(['update-ref', 'refs/heads/main', root]); return; }
    await ensureDir(this.meshDir);
    await this.loadState();
    const start = await rewriteOlderPersonalHistory(old, this.sgit, root, path.join(this.meshDir, 'rewrite'));
    this.state.sharedBase = start.fromGitHub; await this.saveState();
    await this.seenByOlderSync(start.head);
    await this.sgit.run(['update-ref', 'refs/heads/main', start.head]);
    await this.sgit.run(['read-tree', start.head]);
    this.log('continuing the history these files had on GitHub');
  }

  /** The older sync's last state here is proof those files were on this disk: one deleted since then must stay deleted. Recorded before `main` moves, so a stop half way does it again. */
  private async seenByOlderSync(commit: string): Promise<void> {
    await ensureDir(this.meshDir);
    for (const p of (await this.entriesOf(commit)).keys()) await this.here.add(p);
    await this.here.save();
  }

  private async seedSharedRoot(): Promise<void> {
    if (await this.head() !== null) return;
    await this.sgit.run(['update-ref', 'refs/heads/main', await this.sharedRootCommit()]);
  }

  private async sharedRootCommit(): Promise<string> {
    const tree = (await this.sgit.run(['hash-object', '-w', '-t', 'tree', '--stdin'], { input: '' })).out.trim();
    // a fixed identity and a fixed date: the commit id is then a pure function of its content, identical on every device
    const env = { GIT_AUTHOR_NAME: 'YouCoded Mesh', GIT_AUTHOR_EMAIL: 'mesh@youcoded.invalid', GIT_COMMITTER_NAME: 'YouCoded Mesh', GIT_COMMITTER_EMAIL: 'mesh@youcoded.invalid', GIT_AUTHOR_DATE: '946684800 +0000', GIT_COMMITTER_DATE: '946684800 +0000' };
    return (await this.sgit.run(['commit-tree', tree, '-m', 'shared root'], { env })).out.trim();
  }

  private emptyTreeMade = false;
  private async loadState(): Promise<void> {
    // WHY: git does not store the empty tree until asked, and a merge of unrelated histories or a first download is measured against it
    if (!this.emptyTreeMade) { await writeHardenedAttributes(this.histDir); await this.sgit.run(['hash-object', '-w', '-t', 'tree', '--stdin'], { input: '' }); this.emptyTreeMade = true; }
    if (this.loaded) return;
    const b = await readFileIfExists(path.join(this.meshDir, 'state.json'));
    this.state = b ? { ...emptyState(), ...(JSON.parse(b.toString('utf8')) as Partial<State>) } : emptyState();
    dropOutsideNames(this.state);
    this.loaded = true;
    this.stopped = await treeWhenStopped(this.root);
    // WHY: with the state lost, which of two names differing only in capitals was left out is still marked in git's index. Choosing afresh could pick the other and write neither
    if (!b) {
      const listed = (await this.sgit.run(['ls-files', '-t', '-z'], { workTree: this.root, ok: true })).out.split('\0').filter(Boolean);
      const spelt = new Map<string, number>(); for (const l of listed) spelt.set(l.slice(2).toLowerCase(), (spelt.get(l.slice(2).toLowerCase()) ?? 0) + 1);
      const aside = listed.filter((l) => l.startsWith('S ') && spelt.get(l.slice(2).toLowerCase())! > 1).map((l) => l.slice(2));
      if (aside.length) this.state.aside = aside;
    }
    // WHY again here: the list is memory only, but the waiting is saved; after a restart the person must still be told why local work is not being sent
    if (this.state.rejoin && !this.state.rejoined) this.noteAttention('history-rebuilt');
    for (const sender of Object.keys(this.state.diverged)) this.noteAttention('diverged', undefined, sender.slice(0, 8));
  }
  private async saveState(): Promise<void> { await this.rootStill(); await this.gone(() => writeFileDurable(path.join(this.meshDir, 'state.json'), Buffer.from(JSON.stringify(this.state)), 0o600, true)); }

  /** Where a copy for another device is cut: inside this project's own hidden folder (same disk, never in the user's tree). */
  get outDir(): string { return path.join(this.meshDir, 'out'); }

  /** The ids of every object reachable from `tip` in this project's files history (null: the tip is not here). Read only. Used to leave out of the git history copy what a first copy already carried. */
  async objectIdsAt(tip: string): Promise<Set<string> | null> {
    if (!SHA.test(tip)) return null;
    const r = await this.sgit.run(['rev-list', '--objects', tip], { ok: true });
    if (r.code !== 0) return null;
    return new Set(r.out.split('\n').filter(Boolean).map((l) => l.slice(0, 40)));
  }

  async head(): Promise<string | null> {
    const r = await this.sgit.run(['rev-parse', '-q', '--verify', 'refs/heads/main'], { ok: true });
    return r.code === 0 ? r.out.trim() : null;
  }

  // ---- snapshot ---------------------------------------------------------------------------------------------------------------

  /** GitTransport's own stage-and-commit: with no remote configured its push() does exactly "stage everything, keep secrets and over-cap
   *  files out, commit" and returns. Reusing it keeps one set of staging rules (the guards, the lock handling, the corruption classifier). */
  private async snapshot(): Promise<{ commit?: string; oversize: string[]; braked?: number; held?: number }> {
    const before = await this.head();
    // WHY first: a folder that is gone (an unmounted disk, a move, a failed unpack) must never become "every file deleted" in the history and then on every other device
    await this.guardRoot(before);
    await this.o.notes?.().catch((e) => this.log(`Claude's notes about this project were left as they are (${(e as Error).message.slice(0, 80)})`));
    await this.observeHere(before);
    const braked = await this.massDeleteBrake(before);
    if (braked) return { oversize: [], braked };
    this.heldPaths = new Set();
    await this.here.reload();
    await this.writeHeld();
    await this.retryTrash();
    if (this.o.largeFileBytes !== undefined) {
      await this.followMoves(before);
      await this.inner.unhideFiles?.(this.o.space);
      await this.large.prepare(before, new Set(Object.keys(this.state.held ?? {})), new Set(this.unsettledFn ? await this.unsettledFn() : []));
      if (this.large.noted.size) await this.markNotes();
    }
    const r = await this.inner.push(this.o.space, `sync from ${this.o.deviceName}`);
    await this.loadState();
    await this.saveLeft([...this.inner.lastLeftOut, ...[...this.large.unread].filter((p) => !this.inner.lastLeftOut.some((l) => l.path === p)).map((p) => ({ path: p, why: 'unreadable' as const }))], this.state.held ?? {});
    const after = await this.head();
    if (after !== before) await this.syncView(before, after);
    await this.observeHere(after);
    await this.noteOverLimit(r.oversize);
    // WHY not the unreadable ones: they are tried again after pauses (retryLocked), not every second
    return { commit: r.commit, oversize: r.oversize, held: [...this.heldPaths].filter((p) => !this.large.unread.has(p)).length };
  }

  /** What of `head` is on disk now, remembered: the only evidence a later deletion can rest on (files/here.ts). */
  private async observeHere(head: string | null): Promise<void> {
    if (!head) return;
    await this.rootStill(); await this.gone(() => ensureDirOne(this.meshDir));
    const names = [...(await this.entriesOf(head)).keys()];
    await this.here.observe(names);
    await this.noteCant(head, names);
  }
  private async seenHere(rels: string[]): Promise<void> {
    await this.rootStill(); await this.gone(() => ensureDirOne(this.meshDir));
    await this.here.see(rels);
  }
  /** Of the files this save would record as deleted, those that were not. One this device simply does not have is also put on the waiting list, so it is written again. */
  private async notDeleted(paths: string[]): Promise<string[]> {
    const keep: string[] = [];
    for (const p of paths) if (!(await this.here.deleted(p))) keep.push(p);
    const head = await this.head(); if (!keep.length || !head) return keep;
    await this.loadState();
    const never = await this.notOnDisk(head);
    const held = { ...this.state.held };
    for (const p of keep) {
      if (held[p] || never.has(p) || this.neverHere(p) || await this.cannotTouch(p)) continue;
      if (!(await this.lstatOrNull(path.join(this.root, p)))) held[p] = { base: '', why: 'missing' };
    }
    await this.saveHeld(held);
    return keep;
  }
  /** Once this history holds a note, the older GitHub sync must never adopt it (mesh-roots.ts takeBackFromMesh): it would send notes to devices that write them out as the files. */
  private async markNotes(): Promise<void> {
    if (this.notesMarked) return;
    await this.rootStill(); await this.gone(() => ensureDirOne(this.meshDir));
    await writeFileDurable(path.join(this.meshDir, LARGE_MARK), Buffer.from('this history holds notes about large files\n'), 0o600, true);
    this.notesMarked = true;
  }
  private notesMarked = false;
  /** The file at this path is exactly the version `oid` of the history: its bytes, or (for a note) the file the note names. */
  private async fileIs(rel: string, oid: string): Promise<boolean> {
    const full = path.join(this.root, rel);
    const note = await this.hist.notes.of(oid);
    if (!note) return !!(await this.lstatOrNull(full))?.isFile() && (await this.blobIdOfFile(full)) === oid;
    const st = await this.lstatOrNull(full);
    return !!st?.isFile() && st.size === note.size && (await this.large.fingerprintOf(rel, st)) === note.sha;
  }
  // ---- large files: what waits, what can be served, putting an arrived one in place (files/large-fetch.ts drives these) -------------------------------------
  get largeDir(): string { return path.join(this.meshDir, 'large'); }
  private async headNotes(): Promise<Awaited<ReturnType<LargeStage['notesOf']>>> { const head = await this.head(); return head ? this.large.notesOf(head) : new Map(); }
  /** A folder was renamed or moved outside the app: the files waiting under its old name follow it, when every file that WAS here under it is now under one new folder. Anything less and they stay. */
  private async followMoves(head: string | null): Promise<void> {
    const arriving = Object.entries(this.state.held ?? {}).filter(([, h]) => h.why === 'arriving');
    if (!head || !arriving.length) return;
    const gone = new Map<string, string[]>();   // the outermost folder that no longer exists -> waiting paths under it
    for (const [p] of arriving) {
      const parts = p.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        if (await this.lstatOrNull(path.join(this.root, dir))) continue;
        gone.set(dir, [...(gone.get(dir) ?? []), p]); break;
      }
    }
    if (!gone.size) return;
    const tracked = await this.entriesOf(head); const notes = await this.large.notesOf(head);
    let fresh: string[] | null = null;
    for (const [dir, waiting] of gone) {
      const under = [...tracked].filter(([p]) => p.startsWith(`${dir}/`) && !waiting.includes(p) && this.state.held?.[p] === undefined);
      if (!under.length) continue;   // nothing of it was ever here: there is nothing to tell where it went
      fresh ??= (await this.sgit.run(['ls-files', '--others', '--exclude-standard', '-z'], { workTree: this.root })).out.split('\0').filter(Boolean);
      const first = under[0][0].slice(dir.length);   // "/a/b"
      const found: string[] = [];
      for (const c of fresh.filter((f) => f.endsWith(first))) {
        const to = c.slice(0, -first.length);
        if (!to || [...tracked.keys()].some((p) => p.startsWith(`${to}/`))) continue;
        let all = true;
        for (const [p, oid] of under) if (!(await this.fileIs(`${to}${p.slice(dir.length)}`, oid))) { all = false; break; }
        if (all) found.push(to);
      }
      if (found.length !== 1) continue;
      const to = found[0]; const held = { ...this.state.held };
      for (const p of waiting) {
        const n = notes.get(p); const at = `${to}${p.slice(dir.length)}`;
        if (!n || tracked.has(at) || this.neverHere(at) || await this.away(p) || await this.cannotTouch(at)) continue;
        // an older version that was here moved with the folder; anything else at the new name is left alone, and so is the note
        if (await this.lstatOrNull(path.join(this.root, at)) && !(held[p].base && await this.fileIs(at, held[p].base))) continue;
        // WHY this order: stopped anywhere, both names are still waiting and the round simply does it again; the old name goes last
        await this.here.add(p); await this.here.save();
        held[at] = held[p]; await this.saveHeld(held);
        this.o.crash?.('large:follow-waiting');
        await this.sgit.run(['update-index', '--add', '--cacheinfo', `${n.mode},${n.oid},${at}`]);
        await this.sgit.run(['update-index', '--skip-worktree', '--', at]);
        this.o.crash?.('large:follow-added');
        await this.sgit.run(['update-index', '--force-remove', '--', p]);
        this.o.crash?.('large:follow-removed');
        delete held[p]; await this.saveHeld(held);
      }
    }
  }
  /** `blocked`: nothing can be written there just now (a drive that is away, a read-only folder), so there is no point fetching it. */
  largeWanted(): Promise<Array<{ path: string; sha: string; size: number; hasOld: boolean; blocked: boolean }>> {
    return this.serial(async () => {
      await this.loadState();
      const notes = await this.headNotes(); const out: Array<{ path: string; sha: string; size: number; hasOld: boolean; blocked: boolean }> = [];
      for (const [p, h] of Object.entries(this.state.held ?? {})) { const n = notes.get(p); if (n && h.why === 'arriving') out.push({ path: p, sha: n.note.sha, size: n.note.size, hasOld: !!(await this.lstatOrNull(path.join(this.root, p))), blocked: await this.cannotTouch(p) }); }
      return out;
    });
  }
  /** The name of the device whose save put the current version of `rel` into the history, so it had the file then. */
  addedBy(rel: string): Promise<string | null> {
    return this.serial(async () => {
      const head = await this.head(); if (!head) return null;
      const author = (await this.sgit.run(['log', '-1', '--format=%an', head, '--', rel], { ok: true })).out.trim();
      return /^YouCoded Sync \((.*)\)$/.exec(author)?.[1] ?? null;
    });
  }
  /** A file on this disk whose bytes are exactly `sha`, and which the history names: the only thing another device is ever given. */
  private async largeSource(sha: string): Promise<string | null> {
    for (const [rel, n] of await this.headNotes()) {
      if (n.note.sha !== sha || await this.cannotTouch(rel)) continue;
      const st = await this.lstatOrNull(path.join(this.root, rel));
      if (st?.isFile() && st.size === n.note.size && await this.large.holds(rel, st, sha)) return path.join(this.root, rel);
    }
    return null;
  }
  /** One piece for another device; null when this device no longer has that exact file. Outside the queue: it only reads. */
  async largePiece(sha: string, offset: number, length: number): Promise<Buffer | null> {
    const file = await this.largeSource(sha); if (!file) return null;
    const fh = await fs.promises.open(file, 'r');
    try { const buf = Buffer.alloc(length); const { bytesRead } = await fh.read(buf, 0, length, offset); return buf.subarray(0, bytesRead); } finally { await fh.close(); }
  }
  /** The bytes missing on a second drive, when every name waiting for `sha` is on one without room; null when at least one can take it (names on the project's own disk are checked with the download). */
  largeRoomShort(sha: string): Promise<{ need: number; free: number } | null> {
    return this.serial(async () => {
      let least: { need: number; free: number } | null = null;
      for (const [rel, size] of await this.namesWaiting(sha)) {
        const short = await this.otherDiskShort(this.root, path.join(this.root, rel), size).catch((e: NodeJS.ErrnoException) => { if (!e.code) throw e; return null; /* benign: a drive that cannot be asked says so at the copy */ });
        if (!short) return null;
        if (!least || short.need < least.need) least = short;
      }
      return least;
    });
  }
  private async namesWaiting(sha: string): Promise<Array<[string, number]>> {
    await this.loadState();
    const out: Array<[string, number]> = [];
    for (const [rel, n] of await this.headNotes()) if (n.note.sha === sha && this.state.held?.[rel]?.why === 'arriving' && !(await this.cannotTouch(rel))) out.push([rel, n.note.size]);
    return out;
  }
  // ---- a drive that refuses a file: remembered, so it is not copied whole again every round -----------------------------------------------
  private readonly refusals = new Map<string, { sha: string; dev: number; free: number; wait: number; until: number }>();
  private async driveOf(rel: string): Promise<{ dev: number; free: number }> {
    try {
      let dir = path.dirname(path.join(this.root, rel));
      while (dir !== this.root && !(await this.lstatOrNull(dir))) dir = path.dirname(dir);
      return { dev: await this.devOf(dir), free: await (this.o.freeBytes ?? freeBytesNear)(dir) };
    } catch (e) { if (!(e as NodeJS.ErrnoException).code) throw e; return { dev: -1, free: 0 }; /* benign: a drive that cannot be asked waits out its time */ }
  }
  /** WHY these: another version, another drive or room freed on it may well be taken; otherwise only time says (a drive switched back from read-only shows no other sign). */
  private async stillRefused(rel: string, sha: string): Promise<boolean> {
    const r = this.refusals.get(rel);
    if (!r || r.sha !== sha || this.now() >= r.until) return false;
    const at = await this.driveOf(rel);
    return at.dev === r.dev && at.free < r.free + OTHER_DISK_SPARE;
  }
  private async refuse(rel: string, sha: string, cause: unknown): Promise<void> {
    if (!(cause as NodeJS.ErrnoException).code) throw cause;
    const had = this.refusals.get(rel);
    const wait = had?.sha === sha ? Math.min(had.wait * 2, 3_600_000) : 30_000;
    this.refusals.set(rel, { sha, ...await this.driveOf(rel), wait, until: this.now() + wait });
    if (had?.sha !== sha) reportFailure({ what: 'put a large project file in its place (it is tried again; the rest of the project goes on)', cause, where: 'mesh.files', scope: this.o.projectId });
  }
  /** Every name waiting for `sha` was refused and none is due another try. */
  largeRefused(sha: string): Promise<boolean> {
    return this.serial(async () => {
      const names = await this.namesWaiting(sha);
      for (const [rel] of names) if (!(await this.stillRefused(rel, sha))) return false;
      return names.length > 0;
    });
  }
  /** A person asked: try now. */
  forgetRefusals(sha: string): void { for (const [rel, r] of this.refusals) if (r.sha === sha) this.refusals.delete(rel); }
  private devOf(folder: string): Promise<number> { return this.o.devOf ? this.o.devOf(folder) : fs.promises.stat(folder).then((s) => s.dev); }
  private async otherDiskShort(fromDir: string, to: string, size: number): Promise<{ need: number; free: number } | null> {
    let dir = path.dirname(to);
    while (dir !== this.root && !(await this.lstatOrNull(dir))) dir = path.dirname(dir);
    if ((await this.devOf(dir)) === (await this.devOf(fromDir))) return null;
    const free = await (this.o.freeBytes ?? freeBytesNear)(dir).catch(() => Number.POSITIVE_INFINITY /* benign: cannot be read; a full disk says so at the copy */);
    const need = size + OTHER_DISK_SPARE - free;
    return need > 0 ? { need, free } : null;
  }
  /** The same bytes already here under another name (a rename, the same file twice): copied, not fetched. */
  async largeCopyHere(sha: string, to: string): Promise<boolean> {
    let file = await this.largeSource(sha);
    // (one still waiting to be moved to a drive that was full)
    for (const [rel, oid] of Object.entries(this.state.toTrash ?? {})) if (!file && (await this.hist.notes.of(oid))?.sha === sha && await this.stillIs(rel, oid)) file = path.join(this.root, rel);
    if (!file) return false;
    await fs.promises.copyFile(file, to); return true;
  }
  /** `part` holds the checked bytes of `sha`, already forced to disk: put it at every path that waits for it. WHY in this order: it counts as arrived only once it is on disk under its own name. */
  placeLarge(sha: string, part: string): Promise<void> {
    return this.serial(async () => {
      await this.loadState();
      const notes = await this.headNotes(); const held = { ...this.state.held }; const copies: string[] = []; let from = part;
      const busy = await this.beingWritten();
      for (const [rel, h] of Object.entries(held)) {
        if (h.why !== 'arriving' || notes.get(rel)?.note.sha !== sha) continue;
        if (await this.cannotTouch(rel) || await this.stillRefused(rel, sha)) continue;
        const full = path.join(this.root, rel);
        // WHY one try round the whole of it: whatever a drive answers (full, over its file size limit, read-only, failing) concerns this one file, never the round
        try {
          await ensureDir(path.dirname(full));
          const had = await this.lstatOrNull(full);
          if (had?.isDirectory()) continue;
          if (had?.isFile() && (await this.large.fingerprintOf(rel, had)) === sha) { delete held[rel]; this.refusals.delete(rel); continue; }
          const old = !!had && !!h.base && await this.fileIs(rel, h.base);
          // WHY left alone while it is being written: a program that opens it by name again would start a second file, and each would be set aside in turn
          if (had && !old && busy.has(rel)) continue;
          if (await this.otherDiskShort(path.dirname(from), full, notes.get(rel)!.note.size)) continue;
          // the slow part first: the bytes ready on the same disk as their name
          const onSameDisk = from === part && (await this.devOf(path.dirname(part))) === (await this.devOf(path.dirname(full)));
          const ready = onSameDisk ? part : `${full}${LARGE_TEMP}${process.pid}`;
          if (!onSameDisk) await this.copyWhole(from, full, ready);
          // then look at the real name again and act at once
          const now = await this.lstatOrNull(full);
          if (now) {
            // what was last written here leaves through the trash; anything else, or anything that changed just now, is the person's own and stays under a copy name
            if (old && had && now.size === had.size && now.mtimeMs === had.mtimeMs && now.ctimeMs === had.ctimeMs && now.ino === had.ino) { if ((await this.removeFile(rel)) === 'left') { if (!onSameDisk) await fs.promises.rm(ready, { force: true }); continue; } }
            else copies.push(await this.moveAside(rel));
          }
          await fs.promises.rename(ready, full);
        } catch (e) { await this.refuse(rel, sha, e); continue; }
        from = full; this.refusals.delete(rel);
        this.o.crash?.('large:after-place');
        await syncDir(path.dirname(full));
        await this.large.know(rel, sha); await this.here.see([rel]);
        delete held[rel];
      }
      await this.saveHeld(held); await this.large.saveSeen();
      if (from !== part) await fs.promises.rm(part, { force: true });
      if (copies.length) this.emit({ type: 'merged', project: this.o.projectId, copies });
    });
  }
  /** The same note is leaving one name and arriving at another: the file itself is moved. The new name; `stays`: no drive it is for can take it now, so it is where it was; null: not moved. */
  private async moveLarge(from: string, oid: string, to: string[]): Promise<string | 'stays' | null> {
    if (!to.length || !(await this.fileIs(from, oid))) return null;
    const { sha, size } = (await this.hist.notes.of(oid))!; let stays = false;
    for (const rel of to) {
      if (await this.cannotTouch(rel)) continue;
      try {
        if (await this.lstatOrNull(path.join(this.root, rel))) continue;
        if (await this.stillRefused(rel, sha) || await this.otherDiskShort(path.dirname(path.join(this.root, from)), path.join(this.root, rel), size)) { stays = true; continue; }
        await ensureDir(path.dirname(path.join(this.root, rel)));
        await this.here.forget(from);
        if (!(await this.moveFile(from, rel))) { await this.here.see([from]); return null; }
      } catch (e) { await this.refuse(rel, sha, e); await this.here.see([from]); stays = true; continue; }
      this.refusals.delete(rel);
      await this.here.see([rel]);
      await this.pruneEmptyDirs(path.dirname(path.join(this.root, from)));
      return rel;
    }
    return stays ? 'stays' : null;
  }
  /** The file cannot go to its new name yet and a new one takes the old name: kept as the finished download of itself, so it is placed once the drive takes it. */
  private async keepForLater(rel: string, oid: string): Promise<void> {
    const { sha } = (await this.hist.notes.of(oid))!;
    try {
      await fs.promises.mkdir(this.largeDir, { recursive: true });
      await this.here.forget(rel);
      await fs.promises.rename(path.join(this.root, rel), path.join(this.largeDir, `${sha}.part`));
    } catch (e) { if (!(e as NodeJS.ErrnoException).code) throw e; /* benign: from another disk; it leaves through the trash and is fetched again */ }
  }
  /** Copy to a temporary file beside `to`, on its disk, and force it there. */
  private async copyWhole(from: string, to: string, temp: string): Promise<void> {
    await clearTemps(to);
    try { await fs.promises.copyFile(from, temp); await syncFile(temp); }
    catch (e) { await fs.promises.rm(temp, { force: true }).catch(() => undefined /* benign: cleared at the next look */); throw e; }
  }
  /** A rename, or across two disks (a drive inside the project): copied, forced to disk, and only then removed from where it was. A file saved under the new name meanwhile is kept under a copy name.
   *  False: the file changed meanwhile and stays. */
  private async moveFile(fromRel: string, toRel: string): Promise<boolean> {
    const from = path.join(this.root, fromRel); const to = path.join(this.root, toRel);
    try { await fs.promises.rename(from, to); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e; }
    const before = await fs.promises.lstat(from);
    const temp = `${to}${LARGE_TEMP}${process.pid}`;
    await this.copyWhole(from, to, temp);
    const now = await fs.promises.lstat(from);
    if (now.size !== before.size || now.mtimeMs !== before.mtimeMs || now.ino !== before.ino) { await fs.promises.rm(temp, { force: true }); return false; }
    // looked at right before the rename: the copy can take minutes
    if (await this.lstatOrNull(to)) this.emit({ type: 'merged', project: this.o.projectId, copies: [await this.moveAside(toRel)] });
    await fs.promises.rename(temp, to); await syncDir(path.dirname(to));
    // (a drive that will not give the old one up: the caller keeps it out of the next save)
    await fs.promises.rm(from, { force: true }).catch((cause) => reportFailure({ what: 'remove a large file from where it was moved from', cause, where: 'mesh.files', scope: this.o.projectId }));
    return true;
  }
  private tellArriving(): void { if (Object.values(this.state.held ?? {}).some((h) => h.why === 'arriving')) this.o.onArriving?.(this.o.projectId); }
  /** Was this path at or under a name the last save left out? Only for counting deletions; before writing or removing, blocked() asks the disk. */
  private leftOutHere(rel: string): boolean { return (this.state.leftOut ?? []).some((l) => rel === l.path || rel.startsWith(`${l.path}/`)); }
  /** What an incoming version never does in this folder: hidden duplicate copies, secrets, names this device does not write. */
  private async notOnDisk(commit: string): Promise<Set<string>> {
    const scan = await this.ownScanOf(commit);
    return new Set([...scan.dropped, ...scan.unwritable, ...[...hiddenCopies(await this.entriesOf(commit))].filter((p) => !this.neverHere(p))]);
  }

  /** On a drive mounted inside the project that is not there just now. */
  away(rel: string): Promise<boolean> { return this.here.away(rel); }

  /** THE one check, on the disk as it is now: is this path at or under a shortcut, or a folder that is its own repository? Nothing is ever written or removed there. */
  private async blocked(rel: string): Promise<boolean> {
    if (await this.here.away(rel) || await this.unlisted(rel)) return true;
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const at = path.join(this.root, ...parts.slice(0, i));
      const st = await this.lstatOrNull(at);
      if (st?.isSymbolicLink()) return true;
      if (!st?.isDirectory()) return false;
      if (await this.lstatOrNull(path.join(at, '.git'))) return true;
    }
    return false;
  }

  /** Windows only: something on the way answers to this name and its folder lists no such name (a short name of another file). Such a path is never written, moved or removed.
   *  Asked only of parts with a "~", which every short name Windows makes has: listing a folder for every changed file would take minutes in a big one. */
  private async unlisted(rel: string): Promise<boolean> {
    if (!this.windowsNames) return false;
    const list = this.o.listFolder ?? ((dir: string) => fs.promises.readdir(dir));
    let dir = this.root;
    for (const part of rel.split('/')) {
      const at = path.join(dir, part);
      if (!part.includes('~')) { dir = at; continue; }
      if (!(await this.lstatOrNull(at))) return false;
      const name = part.toLowerCase();
      if (!(await list(dir)).some((n) => n.toLowerCase() === name)) return true;
      dir = at;
    }
    return false;
  }

  private async moveAside(rel: string): Promise<string> {
    const copy = await this.freeCopyPath(rel);
    await this.here.forget(rel);
    await fs.promises.rename(path.join(this.root, rel), path.join(this.root, copy));
    this.o.crash?.('put:after-aside');
    return copy;
  }

  /**
   * THE one writer of an incoming file. `base` = what was last on disk at the name ('' = nothing). Whatever of the person's is there is kept: under a copy name, or (`keepEdit`, an edit made since
   * the last save) in place, for the next save to put on top. `held` = this disk cannot take it now: nothing is touched, and the rest of the project goes on.
   */
  private async put(rel: string, next: { oid: string; mode: string }, base: string, keepEdit: boolean, copies: string[], busy?: ReadonlySet<string>): Promise<'written' | 'kept' | Why> {
    try {
      if (await this.unlisted(rel)) return 'unwritable';
      if (await this.blocked(rel)) return 'blocked';
      // a plain FILE where a folder is needed keeps its words under a copy name, as a merge does for a file against a folder
      const parts = rel.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        const st = await this.lstatOrNull(path.join(this.root, dir));
        if (st && !st.isDirectory()) {
          if (await this.keptOnlyHere(dir)) return 'blocked';
          copies.push(await this.moveAside(dir)); break;
        }
      }
      const full = path.join(this.root, rel);
      let st = await this.lstatOrNull(full);
      let seen = stampOf(st); let seenOid = '';
      if (st?.isDirectory()) {
        // an empty folder gives way; one with things in it keeps the name (the next save records that), and the incoming version goes beside it
        try { await fs.promises.rmdir(full); st = null; } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw e;
          if (await this.hist.notes.of(next.oid)) return 'blocked';
          const copy = await this.freeCopyPath(rel); await this.writeBlob(copy, next.oid, next.mode); copies.push(copy);
          await this.here.add(rel); await this.here.save();
          return 'kept';
        }
      }
      // a large file is never written from the history (there is only a note there): it is here already, or it is waited for. An old version that is still what it was stays until then.
      const coming = await this.hist.notes.of(next.oid) !== null;
      if (st) {
        if (await isUnreadable(full)) return 'unreadable';
        if (await this.fileIs(rel, next.oid)) { if (next.mode === '100755') await fs.promises.chmod(full, 0o755); await this.here.wrote(rel); return 'written'; } // already there (a re-run after a crash)
        // WHY not for a note: nothing is written from the history then, and hashing a video for nothing takes minutes
        if (!coming) seenOid = await this.blobIdOfFile(full);
        // WHY move aside: an untracked local file has this name. "An import never overwrites an existing path": the local bytes are kept under a copy name (by rename, so there is no moment when
        // they exist nowhere) and the incoming version takes the name
        if (!(base && await this.fileIs(rel, base))) {
          if (keepEdit && base) return 'kept';
          if (await this.keptOnlyHere(rel)) return 'blocked';
          if (coming && busy?.has(rel)) return 'arriving';
          copies.push(await this.moveAside(rel)); seen = ''; seenOid = ''; st = null;
        }
      }
      if (coming) { await this.markNotes(); return 'arriving'; }
      // WHY to the trash first: a large file has no old version in the history, so replacing it in place would lose it for good
      if (st && base && await this.hist.notes.of(base) && (await this.removeFile(rel)) === 'left') return 'unwritable';
      // WHY looked at again once the new content is ready: a person may have saved the file since the look above. Both are kept. A save in the instant between this look and the rename is still replaced.
      const stillSafe = async (): Promise<boolean> => {
        const now = await this.lstatOrNull(full);
        if (!now?.isFile() || stampOf(now) === seen || [next.oid, seenOid].includes(await this.blobIdOfFile(full))) return true;
        if (await this.keptOnlyHere(rel)) return false;
        copies.push(await this.moveAside(rel)); return true;
      };
      if (st?.isFile()) await this.o.replaced?.(full);
      if (!(await this.writeBlob(rel, next.oid, next.mode, stillSafe))) return 'blocked';
      await this.here.wrote(rel);
      return 'written';
    } catch (e) {
      // this one path cannot be read or written here (no permission, in use, a name too long): it waits. Anything else (a full disk, the folder gone) still stops the round and is said.
      if (!CANNOT_HERE.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      this.log(`held ${rel}: ${(e as NodeJS.ErrnoException).code}`);
      return (await isUnreadable(path.join(this.root, rel))) ? 'unreadable' : 'unwritable';
    }
  }

  /** A file that does not sync (a secret, or ignored) exists nowhere else: it is never moved or replaced. */
  private async keptOnlyHere(rel: string): Promise<boolean> {
    if (neverSyncRule(rel, await keynotesOnDisk(this.root, [rel])) !== null || this.keepOut?.(rel)) return true;
    // WHY the variable off: check-ignore refuses to run with literal pathspecs. `./` keeps a name starting with ":" a name. Anything but a clear "not ignored" (1) protects the file.
    return (await this.sgit.run(['check-ignore', '-q', '--no-index', '--', `./${rel}`], { workTree: this.root, ok: true, env: { GIT_LITERAL_PATHSPECS: '0' } })).code !== 1;
  }

  /** Is this path one nothing may be done to right now? */
  private async cannotTouch(rel: string): Promise<boolean> {
    try { return (await this.blocked(rel)) || (await isUnreadable(path.join(this.root, rel))); } catch (e) { if (!CANNOT_HERE.has((e as NodeJS.ErrnoException).code ?? '')) throw e; return true; }
  }

  private async beingWritten(): Promise<Set<string>> { return new Set(this.unsettledFn ? await this.unsettledFn() : []); }

  /** Write what waited, once the way is clear. WHY before the save: then the save sees the file and there is nothing to hold back. */
  private async writeHeld(): Promise<void> {
    await this.loadState();
    const held = { ...this.state.held }; const head = await this.head();
    if (!head || Object.keys(held).length === 0) return;
    const entries = await this.hist.treeEntries(head); const never = await this.notOnDisk(head); const copies: string[] = [];
    const busy = await this.beingWritten();
    for (const [rel, { base, why }] of Object.entries(held)) {
      if (why === 'arriving' && !(await this.cannotTouch(rel))) await clearTemps(path.join(this.root, rel));
      const e = entries.get(rel);
      const done = !e || never.has(rel) || this.neverHere(rel) ? 'written' : await this.put(rel, e, base, false, copies, busy);
      if (done === 'written' || done === 'kept') delete held[rel]; else held[rel] = { base, why: done };
    }
    await this.here.save();
    await this.saveHeld(held);
    if (copies.length) this.emit({ type: 'merged', project: this.o.projectId, copies });
  }
  private async stillIs(rel: string, oid: string): Promise<boolean> {
    const st = await this.lstatOrNull(path.join(this.root, rel));
    return !!st?.isFile() && (await this.fileIs(rel, oid).catch(() => false /* benign: unreadable now, asked again at the next round */));
  }
  private async retryTrash(): Promise<void> {
    const waiting = Object.entries(this.state.toTrash ?? {});
    if (!waiting.length) return;
    const head = await this.head(); const back = head ? await this.entriesOf(head) : null;
    for (const [rel, oid] of waiting) {
      // off the list when it is done, when the person changed the file, or when the project has a file of that name again
      if (!back?.has(rel)) {
      if (await this.cannotTouch(rel)) continue;   // a disk that is out, a folder left alone, a file that cannot be read
      let still = false;
      if ((await this.lstatOrNull(path.join(this.root, rel)))?.isFile()) {
        try { still = await this.fileIs(rel, oid); } catch { continue; /* benign: not readable just now, asked again at the next round */ }
      }
      if (still) {
        // a large file kept because the drive of its new name could not take it: moved now if it can
        const to = await this.hist.notes.of(oid) ? await this.waitingFor(oid) : [];
        const moved = to.length ? await this.moveLarge(rel, oid, to) : null;
        if (moved === 'stays') continue;
        if (moved) { const held = { ...this.state.held }; delete held[moved]; await this.saveHeld(held); if (!(await this.lstatOrNull(path.join(this.root, rel)))) delete this.state.toTrash![rel]; continue; }
        if ((await this.removeFile(rel)) === 'left') continue;
        await this.pruneEmptyDirs(path.dirname(path.join(this.root, rel)));
      }
      }
      delete this.state.toTrash![rel]; this.clearAttention('trash-failed', rel);
    }
    await this.saveState();
  }
  /** Carry out one deletion that arrived. 'waiting' and 'stuck' (the person is told) could not be done yet; 'changed': the person's newer file, which stays. */
  private async deleteHere(rel: string, was: string | null, movedTo: string[]): Promise<'done' | 'changed' | 'waiting' | 'stuck'> {
    const full = path.join(this.root, rel);
    try {
      if (await this.blocked(rel)) return 'waiting';
      // still under the old name (the drive it goes to cannot take it): it stays until it can, and is never saved as a new file
      if (movedTo.length && await this.moveLarge(rel, was!, movedTo)) return (await this.lstatOrNull(full)) ? 'waiting' : 'done';
      const st = await this.lstatOrNull(full);
      if (await isUnreadable(full)) return 'stuck';
      // remove the file only when it is still exactly the old version
      if (!st?.isFile()) return 'done';
      if (!was) return 'changed';
      let old: boolean;
      try { old = await this.fileIs(rel, was); } catch { return 'stuck'; /* benign: another program locked it since the look above */ }
      if (!old) return 'changed';
      if ((await this.removeFile(rel)) === 'left') return 'stuck';
      await this.pruneEmptyDirs(path.dirname(full));
      return 'done';
    } catch (e) { if (!CANNOT_HERE.has((e as NodeJS.ErrnoException).code ?? '')) throw e; return 'stuck'; }
  }
  /** The names still waiting for the file of the note `oid`. */
  private async waitingFor(oid: string): Promise<string[]> {
    const notes = await this.headNotes();
    return Object.entries(this.state.held ?? {}).filter(([p, h]) => h.why === 'arriving' && notes.get(p)?.oid === oid).map(([p]) => p);
  }
  private async saveHeld(held: Held): Promise<void> {
    // (only what came from the old held list is replaced: a skipped shortcut that is also held stays said as a shortcut)
    await this.saveLeft((this.state.leftOut ?? []).filter((l) => this.state.held?.[l.path]?.why !== l.why), held);
  }
  /** `fromSave` is what the last save left out; what waits to be written joins it in the one list. */
  private async saveLeft(fromSave: LeftOut[], held: Held): Promise<void> {
    const cant = this.cant ?? this.cantHave; const found = fromSave.filter((l) => !isCant(l) && !cant.some((c) => c.path === l.path));
    const leftOut = [...found, ...Object.entries(held).flatMap(([p, h]) => (h.why === 'arriving' || found.some((l) => l.path === p) ? [] : [{ path: p, why: h.why }])), ...cant];
    const told = JSON.stringify(this.cantHave);
    this.retryLocked(leftOut, held);
    if (JSON.stringify([this.state.leftOut ?? [], this.state.held ?? {}]) === JSON.stringify([leftOut, held])) return;
    const was = this.lacking();
    this.state.leftOut = leftOut; this.state.held = held; await this.saveState();
    const changed = told !== JSON.stringify(this.cantHave);
    if ((was === this.lacking() && !changed) || this.ackStopped) return;
    // WHY said at once: the other devices show "Waiting" from this word until the one that says it is all here
    for (const p of this.o.peers()) this.owe.add(p);
    this.o.onAttention?.();
    void this.pump().catch((cause) => reportFailure({ what: 'tell the other devices whether every file is here', cause, where: 'mesh.files', scope: this.o.projectId }));
    // WHY stored too: with the others off, a live message is lost, and this device may be off when they come back
    const head = changed ? await this.head() : null;
    if (head && this.o.peers().some((p) => this.o.online && !this.o.online(p))) {
      const note = await this.tipFrame(head, await this.hist.count(head), true);
      void this.o.link.keep?.({ group: this.o.group, ...note }).catch((e: Error) => this.log(`the list of files that cannot be here was not stored: ${e.message.slice(0, 80)}`));
    }
  }

  /** The files that cannot be read (so are not sent) or written (so are not taken in) here just now: open in another program, no permission. */
  private lockedFiles(leftOut = this.state.leftOut ?? [], held: Held = this.state.held ?? {}): { rel: string; why: 'unreadable' | 'unwritable' }[] {
    return [...leftOut.map((l) => ({ rel: l.path, why: l.why })), ...Object.entries(held).map(([rel, h]) => ({ rel, why: h.why }))]
      .filter((f): f is { rel: string; why: 'unreadable' | 'unwritable' } => f.why === 'unreadable' || f.why === 'unwritable');
  }
  get anyLocked(): boolean { return this.lockedFiles().length > 0; }
  private lockedTimer: ReturnType<typeof setTimeout> | null = null;
  private lockedWait = 0;
  // WHY its own timer: nothing tells the app a lock was let go, and the regular round is minutes away. While all stay locked it only opens them: no git runs.
  private retryLocked(leftOut?: LeftOut[], held?: Held): void {
    if (!this.lockedFiles(leftOut, held).length) { this.lockedWait = 0; return; }
    if (this.lockedTimer || this.ackStopped) return;
    const first = this.o.lockedRetryMs ?? LOCKED_RETRY_MS;
    this.lockedWait = Math.min(this.lockedWait * 2 || first, first * 6);
    this.lockedTimer = setTimeout(() => {
      void (async () => {
        const free = (await Promise.all(this.lockedFiles().map((f) => this.isFree(f)))).some(Boolean);
        this.lockedTimer = null;
        if (this.ackStopped) return;
        if (free) await this.pump(); else this.retryLocked();
      })().catch((cause) => reportFailure({ what: 'try again with a file that was in use', cause, where: 'mesh.files', scope: this.o.projectId }));
    }, this.lockedWait);
    this.lockedTimer.unref?.();
  }
  private async isFree(f: { rel: string; why: 'unreadable' | 'unwritable' }): Promise<boolean> {
    // (one locked only part-way opens fine: it is left until its own pause is over, not read again each time)
    if (this.large.paused(f.rel)) return false;
    const full = path.join(this.root, f.rel);
    try {
      if (f.why === 'unwritable') await fs.promises.access(path.dirname(full), fs.constants.W_OK);
      await (await fs.promises.open(full, f.why === 'unwritable' ? 'r+' : 'r')).close();
      return true;
    } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT'; /* benign: still locked; a file that is gone needs a round to say so */ }
  }

  private mergeBlockedSince: number | null = null;
  /** May this round merge what other devices sent? Not while a file is held back as still being written, for up to MERGE_BLOCK_MAX_MS: after that it merges anyway. WHY (S3): two files that never stop changing (a dev server's output) held the merge
   *  for ever and this device never applied the other's changes. The files still changing stay out of the commit; where the merge needs to write one of them the local copy counts as an edit made here (finishApply keeps it, the other device's
   *  version stays in the history, and the next commit that includes the file is on top of both). */
  private mayMerge(held: number | undefined, braked?: number): boolean {
    // WHY nothing is merged while a large deletion is held back: the folder is missing most of its files against the history, so a merge would see them as edits made here and raise a false "folder differs" alarm (and could bring back files the person just removed). It waits for the brake to let go (at most BRAKE_MAX_MS).
    if (braked) return false;
    if (!held) { this.mergeBlockedSince = null; this.clearAttention('file-kept-changing'); return true; }
    const now = this.now(); this.mergeBlockedSince ??= now;
    if (now - this.mergeBlockedSince >= 60_000) this.noteAttention('file-kept-changing');   // WHY a minute: a file being saved for a moment is not a problem; one that keeps changing for a minute holds the merge back
    return now - this.mergeBlockedSince >= MERGE_BLOCK_MAX_MS;
  }
  /** What needs the person's attention, for a screen to read later (review S2): a reason code, the file when there is one, and when. Memory only; no sentence. */
  private readonly attention = new Map<string, { reason: string; path?: string; device?: string; to?: string; at: number; since: number }>();
  // WHY a callback on a real change only: the screens ask again when the list changes (service.onProjectAttention); a repeat of the same note must not wake them.
  /** `device` (the first 8 hex digits of another device's id) is for entries about a device, never a file: screens must not show it as a file name. */
  noteAttention(reason: string, file?: string, device?: string, to?: string): void {
    const k = `${reason}|${file ?? device ?? ''}`; if (this.attention.has(k)) return;
    this.attention.set(k, { reason, ...(file ? { path: file } : {}), ...(device ? { device } : {}), ...(to ? { to } : {}), at: Date.now(), since: this.now() });
    const wait = SHOWN_ONLY_AFTER_MS[reason];
    if (wait === undefined) { this.o.onAttention?.(); return; }
    // WHY a timer: nothing else changes when the wait ends, and the screens only look again when told
    setTimeout(() => { if (!this.ackStopped && this.attention.has(k)) this.o.onAttention?.(); }, wait).unref?.();
  }
  clearAttention(reasonPrefix: string, file?: string): void { let n = 0; for (const k of [...this.attention.keys()]) if (k.startsWith(reasonPrefix) && (file === undefined || k.endsWith(`|${file}`))) { this.attention.delete(k); n++; } if (n) this.o.onAttention?.(); }
  /** The list as it is now, with no look at the folder or the history (status() runs git, which fails while the folder is away). */
  attentionNow(): Array<{ reason: string; path?: string; device?: string; to?: string; at: number }> {
    const t = this.now();
    return [...this.attention.values()].filter((a) => t - a.since >= (SHOWN_ONLY_AFTER_MS[a.reason] ?? 0)).map(({ since: _since, ...a }) => a);
  }
  /** An update this disk cannot hold (two folders, one name to it): nothing of it is written, and nothing is merged, until one is renamed elsewhere. */
  private tipClash: MeshProject['folderHeld'] = null;
  private folderHeld: (NonNullable<ReturnType<typeof folderClash>> & { names: string[] }) | null = null;
  private async clashIn(commit: string): Promise<MeshProject['folderHeld']> {
    if (!(this.o.foldsNames ?? (process.platform === 'win32' || process.platform === 'darwin'))) return null;
    const names = [...(await this.entriesOf(commit)).keys()].filter((p) => !this.neverHere(p));
    const clash = folderClash(names);
    return clash && { ...clash, names };
  }
  private async holdFolders(clash: MeshProject['folderHeld'], head: string | null): Promise<void> {
    if (clash?.here === this.folderHeld?.here && clash?.files.length === this.folderHeld?.files.length) return;
    this.folderHeld = clash;
    if (head) await this.observeHere(head);
    for (const p of this.o.peers()) if (this.state.peerHeads[p]) this.owe.add(p);   // they hear what this device cannot have
  }
  /** What this device can never have, by its own reading of the current version; kept in the left-out list (saveLeft) and said to the others with every tip. */
  private cant: LeftOut[] | null = null;
  private async noteCant(head: string, names: string[]): Promise<void> {
    const scan = await this.ownScanOf(head); const aside = new Set(scan.aside);
    this.cant = scan.unwritable.map((p) => ({ path: p, why: aside.has(p) ? 'capitals' as const : 'name' as const }));
    this.cant.push(...(this.folderHeld?.files ?? []).map((p) => ({ path: p, why: 'capitals' as const })));
    await this.saveHeld(this.state.held ?? {});
    await this.noteNames(names);
  }
  get cantHave(): LeftOut[] { return (this.state.leftOut ?? []).filter(isCant); }
  /** The files a Windows device cannot save: here, this device's own list (named with a device that has them), else each other device's list, with a name to give the file. */
  private async noteNames(names: string[]): Promise<void> {
    // WHY here: every caller passes our own names, and the pair of an update held back is only in the update's
    if (this.folderHeld) names = [...new Set([...names, ...this.folderHeld.names])];
    const has = new Set(names);
    const want = new Map<string, { to?: string; device?: string }>();
    // one that no longer keeps the project has no files missing from it (its list is kept, in case it takes the project up again)
    const theirs: Cannot[] = [];
    for (const p of this.o.peers()) if (this.state.peerCannot?.[p]?.length && (!this.o.peerHas || await this.o.peerHas(p))) theirs.push(...this.state.peerCannot[p]);
    const holder = (path_: string): string | undefined => this.o.peers().find((p) => this.state.peerHeads[p] && !(this.state.peerCannot?.[p] ?? []).some((c) => c.path === path_))?.slice(0, 8);
    for (const c of this.cantHave) if (c.why === 'name') want.set(c.path, { device: holder(c.path) });
    await this.noteCapitals(names, theirs);
    // no suggestion is a name already there, or one suggested to another
    const taken = [...names];
    for (const c of theirs) {
      if (c.why !== 'name' || !has.has(c.path) || want.has(c.path) || this.neverHere(c.path)) continue;
      const to = windowsName(c.path, taken); taken.push(to); want.set(c.path, { to });
    }
    for (const a of [...this.attention.values()]) {
      if (a.reason !== 'windows-name' || !a.path) continue;
      const w = want.get(a.path);
      if (!w || w.to !== a.to || w.device !== a.device) this.clearAttention('windows-name', a.path);
    }
    for (const [p, w] of want) this.noteAttention('windows-name', p, w.device, w.to);
  }
  /**
   * Two names that differ only in capitals: every device names them. The one that really has both (its disk tells them apart) offers one of them a new
   * name through "Rename all"; the others say where that can be done. Nothing is renamed until the person presses it.
   */
  private async noteCapitals(names: string[], theirs: readonly Cannot[]): Promise<void> {
    const fold = (p: string): string => p.split('/').map(foldComponent).join('/');
    const has = new Set(names);
    const pairs = new Map<string, string[]>();
    for (const c of [...this.cantHave, ...theirs.filter((t) => has.has(t.path) && !this.neverHere(t.path))]) {
      if (c.why !== 'capitals') continue;
      // WHY skip: a folder pair sets aside every file under it, and each look-up reads every name (seconds on the main process)
      const key = fold(c.path);
      if ([...pairs.keys()].some((k) => key === k || key.startsWith(`${k}/`))) continue;
      const pair = capitalsPair(c.path, names);
      if (pair) pairs.set(fold(pair[0]), pair.sort());   // sorted: two devices that each keep a different one still mean the same rename
    }
    const lines = new Map<string, { to: string; device?: string }>(); const renames = new Map<string, string>();
    const folds = this.o.foldsNames ?? (process.platform === 'win32' || process.platform === 'darwin');
    // (every file and folder name in use, as a disk that folds names sees them)
    const taken = new Set<string>();
    if (pairs.size) for (const n of names) { const parts = fold(n).split('/'); parts.forEach((_, i) => taken.add(parts.slice(0, i + 1).join('/'))); }
    const onDisk = (rel: string): Promise<boolean> => this.lstatOrNull(path.join(this.root, rel)).then((s) => !!s);
    for (const [kept, moved] of pairs.values()) {
      const mine = names.filter((n) => (n === moved || n.startsWith(`${moved}/`)) && !this.neverHere(n));
      let offered = !folds && mine.length > 0 && await onDisk(kept);
      for (const n of offered ? mine : []) if (!(await onDisk(n))) { offered = false; break; }
      // (a device that lists no such pair of its own has both)
      const holder = offered ? undefined : this.o.peers().find((p) => this.state.peerHeads[p] && !(this.state.peerCannot?.[p] ?? []).some((c) => c.why === 'capitals'))?.slice(0, 8);
      lines.set(moved, { to: kept, ...(holder ? { device: holder } : {}) });
      if (!offered) continue;
      const parent = path.posix.dirname(moved); const base = path.posix.basename(moved);
      for (const other of await fs.promises.readdir(path.join(this.root, parent))) taken.add(fold(path.posix.join(parent, other)));
      const dot = has.has(moved) && base.lastIndexOf('.') > 0 ? base.lastIndexOf('.') : base.length;
      let next = '';
      for (let i = 2; !next || taken.has(fold(next)); i++) next = path.posix.join(parent, `${base.slice(0, dot)} ${i}${base.slice(dot)}`);
      taken.add(fold(next));
      for (const n of mine) renames.set(n, next + n.slice(moved.length));
    }
    for (const a of [...this.attention.values()]) {
      if (!a.path) continue;
      const line = lines.get(a.path);
      const held = this.folderHeld?.here === a.path || this.folderHeld?.there === a.path;
      if ((a.reason === 'capitals-name' || a.reason === 'capitals-folders') && (line?.to !== a.to || line?.device !== a.device || held !== (a.reason === 'capitals-folders'))) this.clearAttention(a.reason, a.path);
      if (a.reason === 'capitals-rename' && renames.get(a.path) !== a.to) this.clearAttention('capitals-rename', a.path);
    }
    // (on the device that holds the whole update back, the words are different: nothing of the project is arriving)
    for (const [p, l] of lines) this.noteAttention(this.folderHeld?.here === p || this.folderHeld?.there === p ? 'capitals-folders' : 'capitals-name', p, l.device, l.to);
    for (const [p, to] of renames) this.noteAttention('capitals-rename', p, undefined, to);
  }
  /** `transfer-stopped` is shown exactly while some outgoing transfer is stopped (it clears itself when the transfer is dropped or restarted). */
  private syncStoppedAttention(): void { if ([...this.out.values()].some((t) => t.stopped)) this.noteAttention('transfer-stopped'); else this.clearAttention('transfer-stopped'); }
  private readonly overReported = new Set<string>();
  private readonly remoteOver = new Set<string>();
  /** Say once, by name, that a file stays on this device only because it is over the size limit (machine reason `file-over-limit:<path> <bytes>`, no content). Forgotten when the file is under the limit again, so a later growth is said again. */
  private async noteOverLimit(now: string[], sizes?: Map<string, number>): Promise<void> {
    // WHY the disk decides, not the list of this round (review S2): a round that stages nothing lists nothing, although the file is still over the limit. A file is forgotten only when it is under the limit again or gone (a later growth is then said again); one reported by ANOTHER device stays until a restart
    if (!sizes) for (const p of [...this.overReported]) {
      if (now.includes(p)) continue;
      const size = await fs.promises.stat(path.join(this.root, p)).then((st) => st.size, () => -1 /* benign: gone */);
      const limit = this.o.maxFileBytes ?? MAX_SYNC_FILE_BYTES;
      // WHY a remote note ends differently: the author's big file is NOT here (we removed our copy), so "gone" is its normal state; it ends when a copy within the limit is here again (it synced back after shrinking)
      if (this.remoteOver.has(p)) { if (size >= 0 && size <= limit) { this.remoteOver.delete(p); this.overReported.delete(p); this.clearAttention('file-over-limit', p); } continue; }
      if (size <= limit) { this.overReported.delete(p); this.clearAttention('file-over-limit', p); }
    }
    for (const p of now) {
      if (this.overReported.has(p)) continue;
      this.overReported.add(p); this.noteAttention('file-over-limit', p);
      let size = sizes?.get(p) ?? -1;
      if (size < 0) { try { size = (await fs.promises.stat(path.join(this.root, p))).size; } catch { size = 0; /* benign: the file is gone since; the size is only for the note */ } }
      this.log(`file-over-limit: ${p} (${size} bytes) stays out of the other devices' copies`);
      reportFailure({ what: 'keep a file in sync (it is over the size limit and stays on the device that has it)', cause: new Error(`file-over-limit:${p} ${size}`), where: 'mesh.files', scope: this.o.projectId });
    }
  }
  /** The other half: the commits just applied name files their author took out of sync for size (a line in the commit message). Reported once each. */
  private async noteLeftSync(from: string | null, to: string): Promise<void> {
    const log = (await this.sgit.run(['log', '--format=%B%x00', from ? `${from}..${to}` : to], { ok: true })).out;
    const sizes = new Map<string, number>(); const names: string[] = [];
    for (const line of log.split('\n')) {
      const m = /^file-over-limit: (\{.*\})$/.exec(line); if (!m) continue;
      try { const j = JSON.parse(m[1]) as { p?: unknown; s?: unknown }; if (typeof j.p === 'string' && typeof j.s === 'number') { sizes.set(j.p, j.s); names.push(j.p); } } catch { /* benign: a line this app did not write is not a note */ }
    }
    for (const n of names) this.remoteOver.add(n);
    if (names.length) await this.noteOverLimit(names, sizes);
  }
  /** Files that are still being written (set by the folder watcher). */
  private unsettledFn: (() => Promise<string[]>) | null = null;
  setUnsettled(fn: (() => Promise<string[]>) | null): void { this.unsettledFn = fn; }
  /** The files held back from the last commit as still being written (relative paths). */
  private heldPaths = new Set<string>();
  /** Unstaging puts a waiting path back as the last commit had it. A note this device has just moved there (followMoves) has no earlier entry to go back to: unstaging would throw it away. */
  private async heldToUnstage(head: string | null): Promise<string[]> {
    const held = Object.keys(this.state.held ?? {}); if (!head || !held.length) return held;
    const committed = await this.entriesOf(head); const out: string[] = [];
    for (const p of held) {
      if (!committed.has(p) && this.state.held![p].why === 'arriving') {
        const oid = (await this.sgit.run(['ls-files', '-s', '-z', '--', p])).out.split(/\s+/)[1];
        if (oid && await this.hist.notes.of(oid)) continue;
      }
      out.push(p);
    }
    return out;
  }
  /** What a save would take in through a name its folder does not list (see unlisted). Read from the disk, so it holds with no saved record. */
  private async unlistedToSave(): Promise<string[]> {
    if (!this.windowsNames) return [];
    // (asked after the save has staged, so what it is about to commit is the staged list)
    const staged = (await this.sgit.run(['diff', '--cached', '--name-only', '--no-renames', '-z'])).out.split('\0').filter((p) => p.includes('~'));
    const out: string[] = [];
    for (const p of staged) if (await this.unlisted(p)) out.push(p);
    return out;
  }
  private async holdBack(): Promise<string[]> {
    // WHY also what the large-file look left out: it asked before the add, and a big add outlasts the settle wait, so the answer now would let that file into history whole
    const r = [...new Set([...(this.unsettledFn ? await this.unsettledFn() : []), ...this.large.notYet])]; this.heldPaths = new Set(r);
    // WHY what is never on disk too, and not only its skip-worktree mark: `add -A` over a shortcut (or a file) standing where its folder was drops the entry, the mark with it, and the absence then read as a deletion
    const head = await this.head();
    // (a file still waiting for the trash is left out only while it is still the deleted version: changed since, it is the person's new file)
    const waiting: string[] = [];
    // (one that cannot be read just now cannot be seen to have changed: it stays out, or a momentary lock would bring the deleted file back)
    for (const [rel, oid] of Object.entries(this.state.toTrash ?? {})) if ((await this.lstatOrNull(path.join(this.root, rel)))?.isFile() && await this.fileIs(rel, oid).catch(() => true /* benign: unreadable now, kept out until it can be compared */)) waiting.push(rel);
    return [...r, ...waiting, ...await this.unlistedToSave(), ...await this.heldToUnstage(head), ...(head ? await this.notOnDisk(head) : []), ...(await this.here.awayFolders())];
  }

  /** Before ANY write under the project folder: it is there and it is this project's. WHY (fourth live run, E2): a write with "create the folders on the way" brought a renamed-away project folder back to life as a stub holding only hidden bits, which then looked like a different folder and could not be renamed back. */
  /** The cheap look before a write in the project's hidden folder (review S6): the folder is there and is this project's (two stats), at most once every 5 seconds; the write itself never creates the root (no recursive mkdir of it), so the gap cannot bring back a stub. */
  private rootLookedAt = -Infinity;
  private async rootStill(): Promise<void> {
    const t = performance.now(); if (t - this.rootLookedAt < 5000) return;
    const isDir = await fs.promises.stat(this.root).then((s) => s.isDirectory(), (e: NodeJS.ErrnoException) => { throw new ProjectRootGone(e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'missing' : 'unreadable'); });
    if (!isDir) throw new ProjectRootGone('missing');
    if (!this.o.unpacking) { const ident = await meshFolderIdentity(this.root, this.o.projectId); if (ident !== 'ok') throw new ProjectRootGone(ident === 'none' ? 'history-gone' : 'other'); }
    this.rootLookedAt = t;
  }
  /** A hidden-folder write that found its parent missing: say what is wrong (the root is gone) instead of a bare ENOENT. */
  private async gone<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') { this.rootLookedAt = -Infinity; await this.rootOurs(); } throw e; }
  }
  /** Make the folders under the project root for a file (never the root itself). */
  private async mkdirBelowRoot(dir: string): Promise<void> {
    const rel = path.relative(this.root, dir); if (!rel || rel.startsWith('..')) return;
    let cur = this.root;
    for (const seg of rel.split(path.sep)) {
      const parent = cur; cur = path.join(cur, seg);
      const had = await this.lstatOrNull(cur); await ensureDirOne(cur);
      if (!had) await flushFolder(parent);   // a new folder is only as durable as its entry in the folder above
    }
  }
  private async rootOurs(): Promise<void> {
    try { await fs.promises.readdir(this.root); }
    catch (e) { throw new ProjectRootGone((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR' ? 'missing' : 'unreadable'); }
    // WHY the identity too (fourth live run, E2): a DIFFERENT folder that appears at this path (another project, or one that was emptied) must never be written into or adopted; it is reported (`project-root-gone:other`) and the real folder is picked up again the moment it is back
    if (!this.o.unpacking) { const ident = await meshFolderIdentity(this.root, this.o.projectId); if (ident !== 'ok') throw new ProjectRootGone(ident === 'none' ? 'history-gone' : 'other'); }
  }
  /** S6(a): the folder must exist, be readable and, when the history has files, hold something besides this app's hidden folder. */
  private async guardRoot(head: string | null): Promise<void> {
    let names: string[];
    try { names = await fs.promises.readdir(this.root); }
    catch (e) { throw new ProjectRootGone((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR' ? 'missing' : 'unreadable'); }
    if (!head) return;
    if (names.some((n) => n !== '.youcoded')) return;
    // WHY not counting what is still on its way: a folder whose only files are large ones that have not arrived is empty and fine
    await this.loadState();
    if ([...(await this.entriesOf(head)).keys()].some((p) => !this.state.held?.[p])) throw new ProjectRootGone('empty');
  }

  private brake: { sig: string; since: number; first: number } | null = null;
  /** S6(b): a round that would delete more than half of the tracked files AND more than 20 waits until the folder has not changed for a minute (a branch switch, a build wipe or a tool rewriting files
   *  passes through such a state). Returns how many files it would delete while held, 0 when the round may go. Nothing new for the person to learn: a big deletion just arrives a minute later. */
  private async massDeleteBrake(head: string | null): Promise<number> {
    if (!head) return 0;
    const names = async (args: string[]): Promise<number> => (await this.sgit.run(args, { workTree: this.root })).out.split('\0').filter(Boolean).length;
    await this.loadState();
    // (a file under a left-out name, or one still waiting to be written here, is not saved as deleted, so it does not count)
    const missing = (await this.sgit.run(['diff', '--name-only', '--diff-filter=D', '-z', head], { workTree: this.root })).out.split('\0').filter((p) => p && !this.leftOutHere(p));
    let deleted = missing.length;
    if (deleted > 20) { deleted = 0; for (const p of missing) if (await this.here.deleted(p)) deleted++; }
    if (deleted <= 20) { this.brake = null; return 0; }
    const total = await names(['ls-tree', '-r', '--name-only', '-z', head]);
    if (deleted * 2 <= total) { this.brake = null; return 0; }
    const sig = `${deleted}/${await names(['diff', '--name-only', '-z', head])}/${await names(['ls-files', '--others', '--exclude-standard', '-z'])}`;
    const now = this.now();
    if (!this.brake) { this.brake = { sig, since: now, first: now }; this.log(`holding a large deletion (${deleted} of ${total} files) until the folder is quiet`); return deleted; }
    if (this.brake.sig !== sig) this.brake = { sig, since: now, first: this.brake.first };
    // WHY a ceiling of ten minutes in all (review, small items): the signature is only counts, so under constant churn the quiet minute never came and a real large deletion was held for ever
    if (now - this.brake.first >= (this.o.brakeMaxMs ?? BRAKE_MAX_MS)) {
      this.brake = null; this.log(`sending the large deletion (${deleted} of ${total} files) after waiting ten minutes`);
      reportFailure({ what: `send a large deletion (${deleted} of ${total} files) after holding it for ten minutes: large-deletion-sent-after-wait`, where: 'mesh.files', scope: this.o.projectId });
      return 0;
    }
    if (now - this.brake.since < (this.o.brakeMs ?? 60_000)) return deleted;
    this.brake = null; this.log(`sending the large deletion (${deleted} of ${total} files): the folder has been quiet`);
    return 0;
  }

  // ---- what is hidden or kept out of the folder -----------------------------------------------------------------------------------

  /** `received`: another device's tip, whose listing is cut off. WHY: a few objects can stand for millions of entries, far past the entry limit, and the listing is read whole before that limit is looked at. */
  private async scanOf(commit: string, received = false): Promise<Scan> {
    // (-t: folders are listed too, so ones that hold nothing count towards the cut)
    const r = await this.sgit.run(['ls-tree', '-r', '-t', '-l', '-z', commit], received ? { maxStdout: MAX_LISTING_BYTES, ok: true } : {});
    if (r.tooBig) return { issues: [{ code: 'too-many', path: '', detail: 'more entries than any project holds' }], dropped: [], unwritable: [], aside: [] };
    if (r.code !== 0) throw new CarrierGitError(['ls-tree'], r.code, r.err);
    const entries = parseLsTree(r.out).filter((e) => e.type !== 'tree');
    return scanTree(entries, { ...this.scanOptions(), setAside: new Set(this.state.aside), keynoteBlobs: await this.keynoteBlobs(entries) });
  }
  private async ownScanOf(commit: string): Promise<Scan> {
    await this.loadState();   // WHY: which of two same names is set aside is remembered there
    let s = this.ownScan.get(commit);
    if (!s) { s = await this.scanOf(commit); this.ownScan.set(commit, s); }
    return s;
  }
  private async entriesOf(commit: string | null): Promise<Map<string, string>> {
    if (!commit) return new Map();
    const m = new Map<string, string>();
    for (const [p, e] of await this.hist.treeEntries(commit)) m.set(p, e.oid);
    return m;
  }

  /** Make the folder and the index agree with `cur` where a plain checkout would not: hidden duplicate copies are removed from the folder
   *  (they stay in history), copies that stopped being duplicates are written, and secrets and hidden copies are marked skip-worktree so
   *  the next `add -A` neither records their absence as a deletion nor picks up this device's own version (change 4; design "secrets rule"). */
  private async syncView(prev: string | null, cur: string | null): Promise<void> {
    if (!cur) return;
    const curEntries = await this.entriesOf(cur);
    const prevEntries = await this.entriesOf(prev);
    const hiddenCur = new Set([...hiddenCopies(curEntries)].filter((p) => !this.neverHere(p)));
    const hiddenPrev = new Set([...hiddenCopies(prevEntries)].filter((p) => !this.neverHere(p)));
    const scan = await this.ownScanOf(cur);
    // WHY the old blob too: an update can change a copy AND make it a duplicate in one step. The file on disk then still holds the OLD text, which
    // matches neither the new bytes nor "unchanged", so comparing with the new blob alone left a stale file that no later check could see (the file is
    // skip-worktree, so `status` is silent): heads equal, status clean, folders different (seed 4002)
    for (const p of hiddenCur) { if (!(await this.removeIfUnchanged(p, curEntries.get(p)!)) && prevEntries.has(p)) await this.removeIfUnchanged(p, prevEntries.get(p)!); }
    // (a name set aside until now and no longer so is written like a copy that stopped being a duplicate)
    const backAgain = (this.state.asideWas ?? []).filter((p) => !(this.state.aside ?? []).includes(p));
    for (const p of [...hiddenPrev, ...backAgain]) {
      if (hiddenCur.has(p) || !curEntries.has(p) || scan.dropped.includes(p) || this.neverHere(p)) continue;
      if (!(await this.lstatOrNull(path.join(this.root, p)).catch(() => null /* benign: put looks again */))) {
        const done = await this.put(p, (await this.hist.treeEntries(cur)).get(p)!, '', false, []);
        if (done !== 'written' && done !== 'kept') await this.saveHeld({ ...this.state.held, [p]: { base: '', why: done } });
      }
    }
    const notes = await this.large.notesOf(cur);
    if (notes.size) await this.markNotes();
    const skip = [...new Set([...hiddenCur, ...scan.dropped, ...scan.unwritable, ...notes.keys()])].filter((p) => curEntries.has(p));
    // clear the mark first for paths that are visible again, so a stale mark never hides a real edit
    if (skip.length) await this.sgit.run(['update-index', '--skip-worktree', '-z', '--stdin'], { input: skip.join('\0') + '\0' });
    const unmark = [...hiddenPrev, ...backAgain, ...(prev ? (await this.ownScanOf(prev)).dropped : [])].filter((p) => !skip.includes(p) && curEntries.has(p));
    if (unmark.length) await this.sgit.run(['update-index', '--no-skip-worktree', '-z', '--stdin'], { input: unmark.join('\0') + '\0' });
  }

  private async lstatOrNull(p: string): Promise<fs.Stats | null> {
    try { return await fs.promises.lstat(p); } catch (e) { const c = (e as NodeJS.ErrnoException).code; if (c === 'ENOENT' || c === 'ENOTDIR') return null; throw e; }
  }
  /** git's id for a file's bytes, with no conversion of any kind. */
  private async blobIdOfFile(file: string): Promise<string> { return (await this.sgit.out(['hash-object', '--no-filters', '--', file])).trim(); }
  private async removeIfUnchanged(rel: string, oid: string): Promise<boolean> {
    const full = path.join(this.root, rel);
    if (await this.cannotTouch(rel)) return false;
    const st = await this.lstatOrNull(full);
    if (!st || !st.isFile() || !(await this.fileIs(rel, oid))) return false;
    return (await this.removeFile(rel)) !== 'left';
  }

  private trashSkipUntil = -Infinity;
  /** A file another device deleted leaves this folder through the trash (or the holding place), never by unlinking (owner decision Q-4). `left` = both failed: the file stays and is reported. */
  private async removeFile(rel: string): Promise<'trashed' | 'held' | 'left'> {
    // WHY the system trash is skipped for five minutes after it timed out or failed once (review S3): each deletion would otherwise wait the full limit (10 s) inside this project's queue, so 100 deletions took about 17 minutes. The holding place is used straight away; one log line says so.
    const skip = this.now() < this.trashSkipUntil;
    await this.here.forget(rel);
    const r = await removeToTrash(this.root, rel, { trash: skip ? undefined : this.o.trash, trashMs: this.o.trashMs, log: (m) => this.log(m), onTrashFailed: () => { if (!skip) { this.trashSkipUntil = this.now() + 5 * 60_000; this.log('the system trash is not working: removed files go to the holding place for five minutes'); } } });
    if (r === 'left') { this.noteAttention('trash-failed', rel); reportFailure({ what: 'move a file that another device deleted to the trash (it stays where it is)', cause: new Error(`trash-failed:${rel}`), where: 'mesh.files', scope: this.o.projectId }); }
    return r;
  }
  #lastHoldSweep = 0; private holdSweepReported = false;
  /** Once a day at most: clear what the holding place has kept for longer than 30 days. */
  private async sweepHoldingDaily(): Promise<void> {
    const t = Date.now(); if (t - this.#lastHoldSweep < 6 * 3_600_000) return; this.#lastHoldSweep = t;
    await sweepHolding(this.root, new Date(), (why) => { if (!this.holdSweepReported) { this.holdSweepReported = true; reportFailure({ what: 'clear the holding place for removed files (it was left alone)', cause: new Error(why), where: 'mesh.files', scope: this.o.projectId }); } }).catch((cause) => reportFailure({ what: 'clear the holding place for removed files', cause, where: 'mesh.files', scope: this.o.projectId }));
  }

  private tmpCounter = 0;
  /** Write one blob into the folder atomically: temp file in our own folder (same file system), then rename. */
  private async writeBlob(rel: string, oid: string, mode: string, stillSafe?: () => Promise<boolean>): Promise<boolean> {
    // WHY a second guard here, under every caller: a note written out as the person's file would be taken for their video
    if (await this.hist.notes.of(oid)) throw new Error('a large-file note is never written into the folder');
    const bytes = (await this.sgit.bytes(['cat-file', 'blob', oid])).out;
    const tmpDir = path.join(this.meshDir, 'tmp');
    await this.rootStill(); await this.gone(() => ensureDirOne(tmpDir));
    const tmp = path.join(tmpDir, `w-${process.pid}-${this.tmpCounter++}`);
    // WHY flushed before the rename, and the folder after it: the history moves on only after this. A power cut must not leave an empty or missing file behind a history that says it arrived:
    // the next save would record that as this person's change (or deletion) and send it to every device
    const h = await fs.promises.open(tmp, 'w', mode === '100755' ? 0o755 : 0o644);
    try { await h.writeFile(bytes); await h.datasync(); } finally { await h.close(); }
    const full = path.join(this.root, rel);
    await this.gone(() => this.mkdirBelowRoot(path.dirname(full)));
    if (stillSafe && !(await stillSafe())) { await fs.promises.rm(tmp, { force: true }); return false; }
    try { await fs.promises.rename(tmp, full); }
    catch (e) {
      // (removed, or every retry of a locked file would leave one more full copy)
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') { await fs.promises.rm(tmp, { force: true }); throw e; }
      // a drive mounted inside the project: the new content is put beside the file on that drive first, under the name the sync already ignores, so the last step is still a rename
      const beside = path.join(path.dirname(full), `.youcoded-import-${path.basename(tmp)}.part`);
      try {
        await fs.promises.copyFile(tmp, beside, fs.constants.COPYFILE_EXCL);
        const b = await fs.promises.open(beside, 'r+');
        try { await b.datasync(); } finally { await b.close(); }
        await fs.promises.rename(beside, full);
      } finally { await fs.promises.rm(beside, { force: true }); await fs.promises.rm(tmp, { force: true }); }
    }
    await flushFolder(path.dirname(full));
    return true;
  }

  private async freeCopyPath(rel: string): Promise<string> {
    // WHY the person's own day (not the UTC day): a copy made in the evening must not carry tomorrow's date
    const n = new Date(this.now()); const day = new Date(Date.UTC(n.getFullYear(), n.getMonth(), n.getDate(), 12));
    let cand = conflictCopyName(rel, this.o.deviceName, day); let i = 2;
    while (await this.lstatOrNull(path.join(this.root, cand))) cand = conflictCopyName(rel, `${this.o.deviceName} ${i++}`, day);
    return cand;
  }

  // ---- applying a head to the folder (journaled) ----------------------------------------------------------------------------------

  private journalFile(): string { return path.join(this.meshDir, 'journal.json'); }

  /** Move this device's history and folder from `from` to `to`. Nothing is overwritten without being kept; a crash is finished by recover(). */
  private async apply(from: string | null, to: string): Promise<string[]> {
    // the final tree is checked once more: it is made of our own tree and scanned tips, so a problem here is OURS (for example a link in this
    // project) and must be said, not written around
    const scan = await this.ownScanOf(to);
    if (scan.issues.length) {
      this.emit({ type: 'blocked', project: this.o.projectId, why: `the combined project holds files this app will not write (${scan.issues[0].detail}: ${scan.issues[0].path})` });
      throw new Error('blocked: unsafe entries in the combined project');
    }
    await this.keepOneName(from, to);
    await this.rootOurs(); await this.gone(() => writeFileDurable(this.journalFile(), Buffer.from(JSON.stringify({ from, to })), 0o600, true));   // the full look once per apply
    this.o.crash?.('apply:after-journal');
    return this.finishApply(from, to);
  }

  /**
   * Choose, of names this device takes for one ("report.txt" and "Report.txt"), which is written: the one it already has, and then the
   * same one for as long as both exist. Saved before the folder is touched, so a finished-after-a-crash apply chooses the same.
   */
  private async keepOneName(from: string | null, to: string): Promise<void> {
    const list = async (c: string): Promise<TreeEntry[]> => parseLsTree((await this.sgit.run(['ls-tree', '-r', '-l', '-z', c])).out);
    const was = this.state.aside ?? [];
    // (what is in `from` and was not set aside is what the folder holds: it is preferred over anything that only now arrives)
    const had = new Set(from ? (await list(from)).map((e) => e.path) : []);
    for (const p of was) had.delete(p);
    const next = await list(to);
    const arriving = next.map((e) => e.path).filter((p) => !had.has(p));
    const aside = scanTree(next, { ...this.scanOptions(), keynoteBlobs: await this.keynoteBlobs(next), setAside: new Set(had.size ? [...was, ...arriving] : was) }).aside;
    this.state.asideWas = was; this.state.aside = aside;
    if (was.length || aside.length) { this.ownScan.clear(); await this.saveState(); }
  }

  // (a large file's note costs nothing here: the file comes later, and is checked against the room then)
  // WHY all the files TOGETHER against the room left: each file is under the size cap, but their sum was never looked at, and git keeps identical content
  // once, so a transfer of a few kilobytes can unpack into more than the disk holds. Small updates always go through (a nearly full disk still syncs notes).
  // WHY it waits (false) instead of throwing: a throw would end the whole round, so this device's own changes would stop going out too.
  private async hasRoomFor(from: string | null, to: string): Promise<boolean> {
    const list = async (c: string): Promise<TreeEntry[]> => parseLsTree((await this.sgit.run(['ls-tree', '-r', '-l', '-z', c])).out);
    const had = new Map((from ? await list(from) : []).map((e) => [e.path, e.oid] as const));
    const notes = await this.large.notesOf(to);
    const need = (await list(to)).reduce((n, e) => n + (had.get(e.path) === e.oid || notes.has(e.path) ? 0 : e.size ?? 0), 0);
    if (need <= SMALL_UPDATE_BYTES) return true;
    const free = await (this.o.freeBytes ?? freeBytesNear)(this.root).catch(() => Number.POSITIVE_INFINITY /* benign: free space cannot be read, so the write itself reports a full disk */);
    if (need + KEEP_FREE_BYTES <= free) { this.warnedNoRoom = null; return true; }
    if (this.warnedNoRoom !== to) { this.warnedNoRoom = to; this.emit({ type: 'blocked', project: this.o.projectId, noRoom: true, why: `not enough room on this device for the incoming files (${formatMbWhole(need)})` }); }
    return false;
  }
  private warnedNoRoom: string | null = null;

  private async finishApply(from: string | null, to: string): Promise<string[]> {
    const fromTree = from ? (await this.hist.meta(from)).tree : EMPTY_TREE;
    const toTree = (await this.hist.meta(to)).tree;
    const toEntries = await this.hist.treeEntries(to);
    await this.loadState();
    const skip = await this.notOnDisk(to);
    const raw = (await this.sgit.run(['diff-tree', '-r', '--raw', '-z', '--no-renames', fromTree, toTree])).out.split('\0');
    const changes: Array<{ path: string; base: string | null; next: { oid: string; mode: string } | null }> = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      if (!raw[i]) break;
      const f = raw[i].slice(1).split(' ');
      const gone = /^0+$/.test(f[3]);
      // a link or repository entry (only an older history holds one) leaving the history: what is in the folder under that name is left as it is
      if (gone && (f[0] === '120000' || f[0] === '160000')) continue;
      changes.push({ path: raw[i + 1], base: /^0+$/.test(f[2]) ? null : f[2], next: gone ? null : { mode: f[1], oid: f[3] } });
    }
    const held = { ...this.state.held };
    const copies: string[] = []; const keptLocal: string[] = [];
    const toTrash = { ...this.state.toTrash };
    // deletions first: a file that the merge turns into a folder (or the reverse) must be gone before the new path can be written
    // WHY: on such a file system the path of a set-aside name reaches the file of the kept one, which its deletion must not take
    const notMine = new Set(this.state.asideWas);
    for (const c of changes) {
      if (skip.has(c.path) || notMine.has(c.path) || this.neverHere(c.path)) continue;
      const was = held[c.path]?.base || c.base;
      // a large file whose note went to another name (moved, or both devices changed it and this one's version got a copy name) is moved there: nothing else holds those bytes
      const movedTo = was && c.next?.oid !== was && await this.hist.notes.of(was) ? changes.filter((n) => n !== c && n.next?.oid === was).map((n) => n.path) : [];
      if (c.next !== null) { if (movedTo.length && !(await this.cannotTouch(c.path)) && await this.moveLarge(c.path, was!, movedTo) === 'stays') await this.keepForLater(c.path, was!); continue; }
      delete held[c.path];
      const out = await this.deleteHere(c.path, was, movedTo);
      if (out === 'stuck' || out === 'changed') keptLocal.push(c.path);
      // THE list of deletions this device has not carried out. This is the one place that adds to it; retryTrash is the one that takes off.
      if ((out === 'waiting' || out === 'stuck') && was) toTrash[c.path] = was;
    }
    for (const c of changes) {
      if (skip.has(c.path) || c.next === null) continue;
      // (a file that comes back to the name of one still waiting to go replaces that old version, not a person's edit of it)
      const base = held[c.path]?.base ?? c.base ?? toTrash[c.path] ?? '';
      const done = await this.put(c.path, c.next, base, true, copies);
      if (done === 'written' || done === 'kept') delete held[c.path]; else held[c.path] = { base, why: done };
      if (done === 'kept') keptLocal.push(c.path);
    }
    await this.here.save();
    // WHY saved before the history moves: from then on the next save must know these are waiting, not deleted
    this.state.toTrash = toTrash;
    await this.saveHeld(held);
    await this.saveState();   // saveHeld writes nothing when only the list of deletions changed
    this.tellArriving();
    this.o.crash?.('apply:after-files');
    // the index now matches the new head; a crash before the ref moves is finished by recover()
    await this.sgit.run(['read-tree', to]);
    this.o.crash?.('apply:after-index');
    await this.sgit.run(['update-ref', 'refs/heads/main', to, from ?? '0000000000000000000000000000000000000000']);
    this.o.crash?.('apply:after-ref');
    await this.syncView(from, to);
    await this.observeHere(to);
    await this.verifyFolder(new Set([...keptLocal, ...copies, ...Object.keys(held)]), new Set(hiddenCopies(new Map([...toEntries].map(([p, e]) => [p, e.oid])))));
    await fs.promises.rm(this.journalFile(), { force: true });
    if (keptLocal.length) this.emit({ type: 'kept-local', project: this.o.projectId, paths: keptLocal });
    await this.noteLeftSync(from, to);
    return copies;
  }

  /** Safety net after every apply: the folder must equal the new head for every path that is not deliberately hidden (secrets) or knowingly kept
   *  (a newer local edit, a file moved aside). A tracked file that differs, or a hidden copy still on disk, is reported BY NAME: a quiet difference
   *  between devices in a user's project files is the failure this project must never have. Reports; never rewrites the user's files. */
  private async verifyFolder(allowed: Set<string>, hidden: Set<string>): Promise<void> {
    const st = (await this.sgit.run(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=no'], { workTree: this.root })).out.split('\0').filter(Boolean);
    const bad = new Set(st.map((l) => l.slice(3)).filter((p) => !allowed.has(p)));
    for (const p of hidden) if (!this.neverHere(p) && await this.lstatOrNull(path.join(this.root, p))) bad.add(p);
    // what stands behind a shortcut differs from the history by design (nothing is written there), whether or not this update touched it
    for (const p of bad) if (await this.cannotTouch(p)) bad.delete(p);
    if (bad.size) this.emit({ type: 'folder-mismatch', project: this.o.projectId, paths: [...bad].sort().slice(0, 50) });
  }

  private async pruneEmptyDirs(dir: string): Promise<void> {
    let d = dir;
    while (d.startsWith(this.root + path.sep) && !d.startsWith(path.join(this.root, '.youcoded'))) {
      try { await fs.promises.rmdir(d); } catch (e) { const c = (e as NodeJS.ErrnoException).code ?? ''; if (c === 'ENOTEMPTY' || c === 'ENOENT' || c === 'EEXIST' || CANNOT_HERE.has(c)) return; /* benign: an empty folder stays, and the round goes on */ throw e; }
      d = path.dirname(d);
    }
  }

  /** Finish an apply a crash interrupted: the journal names where it was going, and every step is safe to repeat. */
  private async recoverLocked(): Promise<boolean> {
    // WHY here too: a half-done update is finished before anything is saved, so a lock left by a crash would otherwise never reach the save that removes old locks
    this.inner.reapStaleLocks(this.o.space);
    const b = await readFileIfExists(this.journalFile());
    if (!b) return false;
    const { from, to } = JSON.parse(b.toString('utf8')) as { from: string | null; to: string };
    const head = await this.head();
    if (head === to) { await fs.promises.rm(this.journalFile(), { force: true }); await this.syncView(from, to); await this.observeHere(to); return true; }
    if (head !== from) { // neither where it started nor where it was going: someone else moved the branch; leave the folder alone and say so
      await fs.promises.rm(this.journalFile(), { force: true });
      this.emit({ type: 'blocked', project: this.o.projectId, why: 'an interrupted update found the history somewhere unexpected; it was dropped and will be redone from the latest copies' });
      return true;
    }
    await this.finishApply(from, to);
    return true;
  }
  /** Public: finish any interrupted update now. */
  recover(): Promise<boolean> { return this.serial(() => this.recoverLocked()); }

  // ---- importing -------------------------------------------------------------------------------------------------------------

  /** A verified `files.tip` frame from `sender`. */
  onTip(sender: string, b: TipBody): Promise<void> {
    return this.serial(async () => {
      await this.loadState();
      if (!HEX32.test(sender)) return;
      // WHY not for an answer that repeats the same head: a device that holds our update and cannot write it yet answers that way, and would be sent it for ever
      if (!b.ack || this.state.peerHeads[sender] !== b.tip) this.tookIn.delete(sender);
      this.state.peerHeads[sender] = b.tip;
      // WHY remembered apart: an all-zero tip from a tip frame means "this device holds the project and has nothing in it"; the same zeros are also a placeholder written when a device only ASKED us for something (onWant), which says nothing about its history
      if (/^0+$/.test(b.tip)) this.emptyPeers.add(sender); else this.emptyPeers.delete(sender);
      // WHY remembered (review S1): two devices that both rebuilt their history each wait for the other's; the flag lets them break the tie (see sendRound)
      if (b.rejoin) this.rejoiningPeers.set(sender, this.now()); else this.rejoiningPeers.delete(sender);
      this.theirStopped.set(sender, b.stopped ?? null);
      if (b.lacking) this.lackingPeers.add(sender); else this.lackingPeers.delete(sender);
      const before = JSON.stringify(this.state.peerCannot?.[sender] ?? []);
      (this.state.peerCannot ??= {})[sender] = b.cannot ?? [];
      await this.saveState();
      const head = await this.head();
      if (head && before !== JSON.stringify(b.cannot ?? [])) await this.noteNames([...(await this.entriesOf(head)).keys()]);
      await this.noteAgreed(sender, b.tip);
      if (!b.ack) this.owe.add(sender);
      // WHY a hello is a reason to resume: a device that comes back (or starts) says where it is, and a transfer that went quiet while it was away is offered to it again now, from what it says it holds
      const t = this.out.get(sender);
      if (t?.stopped) { this.out.delete(sender); await fs.promises.rm(t.file, { force: true }); this.syncStoppedAttention(); }   // a hello after a stop: start from a fresh cut
      else if (t) t.lastMove = -Infinity;
      this.offlineNoted.delete(sender);
      // F6 repair: a tip we do not hold may only mean its bundle is still on the way; it is asked about at a later pump if it is STILL missing (askForMissing)
      if (!/^0+$/.test(b.tip) && !this.unheldTips.has(`${sender}:${b.tip}`)) this.unheldTips.set(`${sender}:${b.tip}`, { sender, tip: b.tip, since: this.now(), asked: 0, lastAsk: 0 });
    });
  }

  /** A peer says it does not hold the tip we told it about although we sent its bundle (the carrier said "stored" and lost it, or the bundle was refused on arrival). Forget that we "already sent"
   *  so the next pump sends the bundle again. (The asking device spaces its requests: askForMissing.) */
  onWant(sender: string, _want: WantBody): void {
    if (!HEX32.test(sender)) return;
    // WHY before the rate limit: a device that asks does not have our tip, so the GitHub version is no longer taken for something it holds (it may have lost its history)
    this.askedBy.add(sender);
    // WHY a request is also a hello: a device that asks for our update holds this project (it is the only reason to ask), so it is served. Without this a device whose own hello was lost, and that has no history to send
    // yet, asked for ever and was never answered.
    void this.serial(async () => { await this.loadState(); if (!this.state.peerHeads[sender]) { this.state.peerHeads[sender] = '0'.repeat(40); await this.saveState(); } })
      .catch((cause) => reportFailure({ what: 'note that another device holds this project', cause, where: 'mesh.files', scope: this.o.projectId }));
    this.tookIn.delete(sender);   // it does not hold what it said it took in
    // WHY not cut again: cutting again starts over, and on a slow link that never ends. What is on its way is finished; its missing pieces are sent again
    const t = this.out.get(sender);
    // WHY a stopped one is left to its wait: a device that cannot take the update goes on asking for it
    if (t?.stopped) return;
    if (t) { t.lastMove = -Infinity; t.unanswered = 0; this.log(`asked to send again by ${sender.slice(0, 8)}: finishing what is on its way`); return; }
    void this.dropTransfer(sender);
    this.log(`asked to send again by ${sender.slice(0, 8)}`);
  }

  /** Ask for every tip we were told about, do not hold, and have waited long enough for (its bundle may simply be late). WANT_TRIES asks spaced out, then one now and then until it arrives or the device has a newer one. */
  private async askForMissing(): Promise<void> {
    // WHY it clears here: `update-never-arrived` ends when that device's latest announced head is in our history (the update came another way, or a later one did)
    for (const a of [...this.attention.values()]) if (a.reason === 'update-never-arrived' && a.device) {
      const peer = Object.keys(this.state.peerHeads).find((k) => k.startsWith(a.device!)); const tip = peer ? this.state.peerHeads[peer] : undefined;
      const head = await this.head();
      if (!tip || /^0+$/.test(tip) || (head && (await this.hist.has(tip)) && (await this.hist.isAnc(tip, head)))) this.clearAttention('update-never-arrived', a.device);
    }
    for (const [key, u] of [...this.unheldTips]) {
      const cur = this.state.peerHeads[u.sender];
      if (cur && cur !== u.tip) { this.unheldTips.delete(key); continue; }   // superseded: the newer one is waited for on its own
      // WHY: nothing can arrive from a device that is off, so asking it would only use up the tries. Nor is anything wrong: a "never arrived" said
      // just before it was seen to be off is taken back (the quiet "has newer files and is offline" says it), and counted again when it returns.
      if (this.o.online && !this.o.online(u.sender)) {
        if (u.told) { u.told = false; u.asked = 0; this.clearAttention('update-never-arrived', u.sender.slice(0, 8)); }
        continue;
      }
      if (this.now() - u.since < WANT_AFTER_MS || this.now() - u.lastAsk < WANT_AFTER_MS) continue;
      const held = (await this.hist.has(u.tip)) || !!this.state.refused[u.tip] || this.state.diverged[u.sender] === u.tip;
      if (held) { this.unheldTips.delete(key); continue; }
      if (u.asked >= WANT_TRIES && !u.told) {
        // WHY loud (review of the live content change): when the quick asks have not helped this device must say so, not drop the matter silently
        u.told = true;
        this.noteAttention('update-never-arrived', undefined, u.sender.slice(0, 8));
        reportFailure({ what: `get an update another device announced (it never arrived after ${WANT_TRIES} requests): update-never-arrived ${u.sender.slice(0, 8)}`, where: 'mesh.files', scope: this.o.projectId });
      }
      if (u.asked >= WANT_TRIES && this.now() - u.lastAsk < WANT_SLOW_MS) continue;
      u.asked++; u.lastAsk = this.now();
      this.o.link.sendLive({ group: this.o.group, kind: KIND_WANT, body: wantBody({ project: this.o.projectId, tip: u.tip }), to: Buffer.from(u.sender, 'hex') });
    }
  }

  /** A verified `files.bundle-chunk` frame from `sender`. When it completes a bundle the bundle is imported. Every piece is answered (live) with what this device now holds of that bundle, which
   *  is the sender's pace and its resume. Resolves true when a bundle was completed (only then is a round worth running). */
  onChunk(sender: string, c: ChunkBody): Promise<boolean> {
    return this.serial(async () => {
      // WHY first: the inbox writes pieces (and makes its folders); with the project folder away that would rebuild a stub of it
      try { await this.rootStill(); } catch (e) { if (e instanceof ProjectRootGone) return false; throw e; }
      await this.loadState();
      if (!HEX32.test(sender)) return false;
      let done: Assembled | null = null;
      // WHY said again, and kept across a restart: the link that carries the last piece often drops the "done". The sender asks by sending pieces again, and "I hold nothing"
      // reads as a refusal (onHave): the whole project again, and after three the sync stops.
      const transfer = `${sender}:${c.bundle.toString('hex')}`;
      if (this.state.took?.includes(transfer)) { this.sendHave(sender, c.bundle, Buffer.alloc(0), true, false); return false; }
      // WHY a refusal, a finish and a failure answer at once and drop the pending progress answer: the sender must hear those without delay
      const reply = (have: Buffer, finished: boolean): void => {
        // WHY forgotten here: a finish or a refusal ends the transfer's answers; nothing about it is kept
        { const k = `${sender}:${c.bundle.toString('hex')}`; this.clearAckTimer(k); this.ackLast.delete(k); }
        this.sendHave(sender, c.bundle, have, finished, false);
      };
      try { done = await this.inbox.accept(sender, c); }
      catch (e) {
        if (e instanceof InboxRefusal) {
          this.stats.rejected++; this.emit({ type: 'bundle-rejected', project: this.o.projectId, sender: sender.slice(0, 8), why: e.message });
          // the transfer was thrown away (damaged, or it would not fit): the sender is told this device holds nothing of it, and starts over a bounded number of times
          reply(Buffer.alloc(0), false); return false;
        }
        // WHY not an error (review S6): the folder went away between the look and the write; the piece is dropped and the sender asks again when it is back
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') { this.rootLookedAt = -Infinity; return false; }
        throw e;
      }
      if (done) {
        // WHY `done` only for a real import (review S3): it tells the sender to delete its cut and mark the head as sent. After a refusal or a parked bundle the receiver does NOT hold the update, so it answers "nothing held" (a start-over); the sender then recuts from scratch
        const took = await this.importBundle(done.sender, done.file, done.newTip);
        if (took) await this.took(done.sender, done.newTip);
        if (took) { this.state.took = [...(this.state.took ?? []), transfer].slice(-TOOK_KEPT); await this.saveState(); }
        reply(Buffer.alloc(0), took); return took;
      }
      // WHY: an update that is arriving is not a missing one, however long it takes; it is neither asked for again nor called lost
      for (const u of this.unheldTips.values()) if (u.sender === sender) { u.since = this.now(); u.asked = 0; u.told = false; }
      this.clearAttention('update-never-arrived', sender.slice(0, 8));
      // WHY at most one answer per quarter second per transfer, all copies together under the connection's own limit (RELAY_ACK_MAX per window), and a late one for the stragglers (review: an answer per piece is one relay message per piece, never refused, on top of the pieces themselves): see relay-limits.ts for the arithmetic.
      // The sender's window (SEND_WINDOW 6) still sees an answer several times a second; the timer covers a stream that stops between answers and one that found the shared limit used up.
      const key = `${sender}:${c.bundle.toString('hex')}`; const nowT = this.now();
      if (nowT - (this.ackLast.get(key) ?? -Infinity) >= (this.o.ackMinMs ?? ACK_MIN_MS)) {
        const have = await this.inbox.have(sender, c.bundle, c.total);
        if (this.sendHave(sender, c.bundle, have, false, true)) this.ackLast.set(key, nowT); else this.ackLater(key, sender, c.bundle, c.total, this.o.link.ackInMs?.() ?? ACK_LATE_MS);
      } else this.ackLater(key, sender, c.bundle, c.total, this.o.ackLateMs ?? ACK_LATE_MS);
      return false;
    });
  }
  private sendHave(sender: string, bundle: Buffer, have: Buffer, finished: boolean, progress: boolean): boolean {
    return this.o.link.sendLive({ group: this.o.group, kind: KIND_HAVE, body: haveBody({ project: this.o.projectId, bundle, have, done: finished }), to: Buffer.from(sender, 'hex'), ...(progress ? { ack: true } : {}) });
  }
  /** A progress answer later (once), with what is held THEN; tries again if the shared limit is still used up. */
  private ackLater(key: string, sender: string, bundle: Buffer, total: number, ms: number): void {
    if (this.ackTimers.has(key) || this.ackStopped) return;
    const tm = setTimeout(() => {
      this.ackTimers.delete(key);
      void this.serial(async () => {
        if (this.ackStopped) return;
        const have = await this.inbox.have(sender, bundle, total);
        if (this.sendHave(sender, bundle, have, false, true)) this.ackLast.set(key, this.now()); else this.ackLater(key, sender, bundle, total, this.o.link.ackInMs?.() ?? ACK_LATE_MS);
      }).catch((cause) => reportFailure({ what: 'tell another device which pieces of an update arrived', cause, where: 'mesh.files', scope: this.o.projectId }));
    }, ms); tm.unref?.(); this.ackTimers.set(key, tm);
  }
  private ackStopped = false;
  /** Nothing is answered after the project stops, and what was waiting is forgotten. */
  dropAcks(): void { this.ackStopped = true; if (this.lockedTimer) clearTimeout(this.lockedTimer); for (const t of this.ackTimers.values()) clearTimeout(t); this.ackTimers.clear(); this.ackLast.clear(); }
  private readonly ackLast = new Map<string, number>();
  private readonly ackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private clearAckTimer(key: string): void { const t = this.ackTimers.get(key); if (t) { clearTimeout(t); this.ackTimers.delete(key); } }

  /** A verified `files.bundle-have` frame: the other device says which pieces of our bundle it holds. Sends the next pieces (or, once the whole bundle was taken in, the tip). */
  onHave(sender: string, h: HaveBody): Promise<boolean> {
    return this.serial(async () => {
      const t = this.out.get(sender);
      if (!t || !t.id.equals(h.bundle)) return false;                     // an answer about a bundle that was replaced or finished: nothing to do
      if (t.stopped) return false;
      t.lastMove = this.now(); t.unanswered = 0;
      if (h.done) {
        if (this.stopReported.delete(sender)) this.o.onAttention?.();
        for (const p of t.inflight.values()) p.ticket?.arrived(); t.inflight.clear();
        this.out.delete(sender); await fs.promises.rm(t.file, { force: true });
        this.stats.bundlesSent++;
        await this.took(sender, t.head);
        // (a report, not a hello: it asks for no answer; the other device states its own head when its folder moves)
        this.o.link.sendLive({ group: this.o.group, ...(await this.tipFrame(t.head, t.count, true)), to: Buffer.from(sender, 'hex') });
        if (t.head === await this.head()) return false;
        return true;   // we have moved on (or this was one step of the way): a round now cuts the rest
      }
      // WHY an empty answer is a refusal (review, S2): the receiver threw the transfer away (a damaged piece, or no room) and holds nothing. The old test also required nothing in flight, which was never true (the piece that
      // caused it is still counted), so the sender sent it again at wire speed for ever and never said so. Now each such answer counts as one start-over, the next try waits for the quiet-transfer timer (20 s) instead of
      // following at once, and after MAX_RESTARTS the transfer stops, is reported once, and tries again from a fresh cut on the slow retry or the receiver's next hello.
      if (h.have.every((x) => x === 0)) {
        // WHY a thin bundle (cut on top of what we believed the receiver had) that was refused or parked is not sent again as it is: the receiver lacks its base, so the next cut is a FULL one (nothing is assumed held)
        if (t.base !== null) { this.forceFull.add(sender); await this.dropTransfer(sender); this.log(`${sender.slice(0, 8)} could not use a thin update: a full one follows`); return true; }   // true: a round now cuts the full update
        t.have.clear(); this.freeRoom(t);
        if (++t.restarts > MAX_RESTARTS) {
          t.stopped = true; this.syncStoppedAttention();
          const before = this.stopReported.get(sender);
          this.stopReported.set(sender, Math.min(2 * (before ?? STOPPED_RETRY_MS / 2), STOPPED_RETRY_MAX_MS));
          if (before === undefined) { reportFailure({ what: 'send this project\'s changes to another device (it keeps refusing the update)', where: 'mesh.files', scope: this.o.projectId }); }   // once per device until one of our updates is taken in
          this.log(`${sender.slice(0, 8)} keeps refusing the update (${t.restarts - 1} starts over): stopped; a fresh cut is tried later`);
        }
        return false;
      }
      const was = t.have.size;
      t.have.clear(); for (let i = 0; i < unitsOf(t.total); i++) if ((i >> 3) < h.have.length && (h.have[i >> 3] & (1 << (i & 7)))) t.have.add(i);
      // WHY (review note): real progress ends the count of start-overs, so a slow but moving transfer is never given up on. "Progress" = a whole window more than at ANY earlier try of this transfer: a refusal that always
      // strikes at the same place is not progress, though when its answers go out leaves a little more or less held each time
      if (t.have.size > t.best + SEND_WINDOW * CHUNK_BYTES / BUNDLE_UNIT) { t.best = t.have.size; if (t.have.size > was) t.restarts = 0; }
      // a piece is written whole, so its first unit tells whether it arrived
      for (const [u, p] of t.inflight) if (t.have.has(u)) { t.inflight.delete(u); p.ticket?.arrived(); }
      await this.sendPieces(sender, t);
      return false;
    });
  }

  /** Bring one assembled bundle into the history, under a ref only the checks read. Missing earlier history parks it; anything else wrong refuses it. */
  /** Peers whose last thin update was refused or parked: the next cut for them is a full one. */
  private readonly forceFull = new Set<string>();
  private async importBundle(sender: string, file: string, claimedTip: string): Promise<boolean> {
    const keep = (): Promise<void> => fs.promises.rm(file, { force: true });
    const reject = async (why: string): Promise<false> => { this.stats.rejected++; await keep(); this.emit({ type: 'bundle-rejected', project: this.o.projectId, sender: sender.slice(0, 8), why }); return false; };
    await this.checkStore();
    let heads: string;
    try { heads = (await this.sgit.run(['bundle', 'list-heads', file])).out; } catch (e) { return reject(`not a readable bundle (${(e as Error).message.slice(0, 80)})`); }
    const lines = heads.split('\n').filter(Boolean);
    // WHY exactly this one name: refs outside refs/mesh/* are refused (design 5.7); the name comes from the VERIFIED sender, not the bundle
    if (lines.length !== 1 || lines[0].split(' ')[1] !== `refs/tips/${sender}`) return reject('the bundle carries a reference this app does not accept');
    if (lines[0].split(' ')[0] !== claimedTip) return reject('the bundle does not hold the head it says it does');
    const v = await this.sgit.run(['bundle', 'verify', file], { ok: true });
    if (v.code !== 0) {
      if (/prerequisite/i.test(v.err)) { await this.park(sender, file); return false; }
      return reject('the bundle failed git\'s own check');
    }
    // WHY one reference per tip (refs/mesh/<sender>/<tip>) and never a moving one per sender: durable frames can arrive late or twice, and an OLD bundle
    // landing after a newer one must not move anything backwards (found by the four-device schedule 4001)
    const f = await this.sgit.run(['fetch', '--quiet', file, `+refs/tips/${sender}:refs/mesh/${sender}/${claimedTip}`], { ok: true });
    if (f.code !== 0) {
      // (the fault can be in this device's own history, with no round here ever failing on it; not awaited: a repair waits its turn behind this)
      void this.repairIfDamaged(new CarrierGitError(['fetch'], f.code, f.err));
      return reject(`git refused the bundle's objects (${f.err.trim().split('\n').pop()?.slice(0, 120) ?? ''})`);
    }
    await keep();
    this.stats.imports++;
    await this.retryParked();
    // WHY here: a history received as one pack lands next to loose copies of the same files; they go before the working files are written (the disk's peak is lower)
    await this.tidyStore(true);
    return true;
  }

  private async park(sender: string, file: string): Promise<void> {
    const dir = path.join(this.meshDir, 'parked'); await this.rootStill(); await this.gone(() => ensureDirOne(dir));
    const dest = path.join(dir, `${sender}-${path.basename(file)}`);
    await fs.promises.rename(file, dest);
    this.stats.parked++;
    // bounded: at most 8 parked bundles per sender; the oldest goes (the sender re-sends what its peer still lacks)
    const named = (await fs.promises.readdir(dir)).filter((n) => n.startsWith(`${sender}-`));
    const aged = await Promise.all(named.map(async (n) => ({ n, t: (await fs.promises.stat(path.join(dir, n))).mtimeMs })));
    const mine = aged.sort((a, b) => a.t - b.t).map((x) => x.n);
    while (mine.length > 8) await fs.promises.rm(path.join(dir, mine.shift()!), { force: true });
  }

  /** A bundle that was waiting for earlier history is tried again after any later import. */
  private async retryParked(): Promise<void> {
    const dir = path.join(this.meshDir, 'parked');
    let progress = true;
    while (progress) {
      progress = false;
      let names: string[] = [];
      try { names = await fs.promises.readdir(dir); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      for (const n of names) {
        const sender = n.split('-')[0]; const file = path.join(dir, n);
        const v = await this.sgit.run(['bundle', 'verify', file], { ok: true });
        if (v.code !== 0) continue;
        const tip = (await this.sgit.run(['bundle', 'list-heads', file], { ok: true })).out.split(' ')[0];
        if (SHA.test(tip) && (await this.importBundleQuiet(sender, file, tip))) progress = true;
      }
    }
  }
  private async importBundleQuiet(sender: string, file: string, tip: string): Promise<boolean> {
    const f = await this.sgit.run(['fetch', '--quiet', file, `+refs/tips/${sender}:refs/mesh/${sender}/${tip}`], { ok: true });
    await fs.promises.rm(file, { force: true });
    if (f.code !== 0) { this.emit({ type: 'bundle-rejected', project: this.o.projectId, sender: sender.slice(0, 8), why: 'git refused a parked bundle' }); return false; }
    this.stats.imports++; return true;
  }

  // ---- integrating -----------------------------------------------------------------------------------------------------------

  private async candidates(head: string | null): Promise<string[]> {
    this.joinCopies = [];
    await this.checkStore();
    // WHY: a history put back to earlier can still hold what another device says it has. That is then never asked for (we hold it), and the other device may wrongly believe we have it
    // (a "got it" sent before, arriving after our hello over the other route), so nothing would ever bring it in. Taken in from here like anything that arrives.
    for (const [peer, tip] of Object.entries(this.state.peerHeads)) {
      if (tip === head || /^0+$/.test(tip) || this.state.refused[tip] || this.state.diverged[peer] === tip) continue;
      // WHY only one strictly ahead of ours: an older statement can name a history that is no longer related (before a rebuild), which would raise "same project?"
      if (head && (await this.hist.has(tip)) && (await this.hist.isAnc(head, tip))) await this.sgit.run(['update-ref', `refs/mesh/${peer}/${tip}`, tip]);
    }
    const refs = (await this.sgit.run(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/mesh/'])).out.split('\n').filter(Boolean);
    let clash: MeshProject['folderHeld'] = null;
    const cands: string[] = [];
    for (const line of refs) {
      const [ref, tip] = line.split(' ');
      const [sender, named] = ref.slice('refs/mesh/'.length).split('/');
      if (!HEX32.test(sender) || !SHA.test(tip) || named !== tip) continue;
      // a tip that is already inside our history needs no more attention, and its reference is removed so the list stays short
      const drop = (): Promise<unknown> => this.sgit.run(['update-ref', '-d', ref]);
      // (and one whose commit is gone, after a damaged file was removed: the device is asked for it again)
      if (!(await this.hist.has(tip)) || (head && (await this.hist.isAnc(tip, head)))) { await drop(); continue; }
      // WHY only THAT tip: when the person answers "same project" on the other device, its next tip has ours inside it and must be taken, or this device would stay diverged for good
      if (this.state.refused[tip]) { await drop(); continue; }
      if (this.state.diverged[sender] === tip) continue;
      // 3. the whole tree, before anything of it is merged or written
      let scan = this.scanCache.get(tip);
      if (!scan) { scan = await this.scanOf(tip, true); this.scanCache.set(tip, scan); }
      if (scan.issues.length) {
        this.state.refused[tip] = `${scan.issues[0].code}: ${scan.issues[0].detail}`;
        await this.saveState();
        this.emit({ type: 'refused', project: this.o.projectId, sender: sender.slice(0, 8), tip, issues: scan.issues.slice(0, 20) });
        await drop();
        continue;
      }
      const two = await this.clashIn(tip);
      if (two) { clash = two; continue; }   // (the reference stays: it is looked at again, and the next tip replaces it)
      // 4. unrelated history is never merged, except after a re-setup (rejoin): then it is joined against an EMPTY base, which can only add files, never delete or replace one
      const bases = head ? await this.hist.mergeBases(head, tip) : [];
      // after a Stop both histories are new: joined here without asking only when nothing on the other side would be lost
      const since = head && bases.length === 0 && !this.state.rejoin ? await this.sinceStop(head, tip, this.stopped) : null;
      let take = since === 'join' ? await this.hist.joinKeeping(head!, tip) : tip;
      if (head && bases.length === 0 && this.state.rejoin) take = await this.joinAgreed(sender, head, tip);
      else if (since === 'join') { /* joined keeping this device's files */ }
      // this device changed nothing since the stop: the other one joins, and its joined version arrives next. No time limit, and no question while the other is off.
      // WHY the other's choice is worked out here, by its own rule, and not waited to be said: it would be said once, and a live message can be lost
      else if (since === 'theirs' && await this.otherJoins(sender, head!, tip)) { this.noteWaiting(sender, tip); continue; }
      // WHY an unrelated tip is only a divergence while it is that device's CURRENT one (review S1, three devices): a device that rebuilt says hello with its brand-new root and then moves on to the joined history; marking the stale root diverged shut out every later tip of that device for good.
      // A device that says it is rebuilding right now is waited for the same way: it takes ours in first, and its next tip is related.
      else if (head && bases.length === 0 && this.waitsForRebuild(sender, tip)) continue;
      else if (head && bases.length === 0) {
        this.state.diverged[sender] = tip; await this.saveState(); this.noteAttention('diverged', undefined, sender.slice(0, 8));
        this.emit({ type: 'diverged', project: this.o.projectId, sender: sender.slice(0, 8), tip });
        continue;
      }
      if (this.waitingOn.delete(sender)) this.o.onAttention?.();
      if (this.state.diverged[sender]) { delete this.state.diverged[sender]; await this.saveState(); if (!Object.keys(this.state.diverged).length) this.clearAttention('diverged'); }
      // WHY no hold for files that execute (owner, 2026-12-11: continuous sync "should literally be the same as enabling the existing sync feature for a project"): they are applied like any other file; the whole-tree scan above still refuses unsafe names and links.
      if (scan.dropped.length && !this.state.noted.includes(tip)) {
        this.state.noted.push(tip); await this.saveState();
        this.emit({ type: 'dropped', project: this.o.projectId, sender: sender.slice(0, 8), paths: scan.dropped });
      }
      cands.push(take);   // (`rejoined` is set by integrateLocked only after the merge itself succeeded: a refused or failed merge must not let our unrelated history go out)
    }
    await this.endRejoinIfRelated(head);
    this.tipClash = clash;
    return cands;
  }

  /** A replaced history takes the other device's version of every file not changed here since both last agreed; with no such list, the empty base: it can only add. */
  private async joinAgreed(sender: string, head: string, tip: string): Promise<string> {
    const record = await this.agreed.read(sender);
    // WHY the folder is named in it: a list that travelled with a copied folder says nothing about what this computer ever had
    if (!record || record.folder !== await this.here.identity()) return tip;
    const mine = await this.hist.treeEntries(head);
    const base = new Map<string, { mode: string; oid: string }>();
    const never = await this.notHere(tip);
    // WHY asked: a history that does not hold what was agreed was rebuilt (or slipped back) too, from its own folder. What it lacks may simply never have been on that computer, so its lack removes
    // nothing here; its own deletions are its own join's to say.
    const theirs = (await this.hist.has(record.commit)) && (await this.hist.covered(record.commit, tip)) ? null : await this.hist.treeEntries(tip);
    for (const [p, e] of record.files) {
      // WHY in doubt it stays out: a file left out of the list comes back, one wrongly counted as deleted is removed from the other device
      if (never.has(p) || this.neverHere(p) || (theirs && !theirs.has(p))) continue;
      // WHY only a file that is really gone counts as deleted here: one that is on disk but left out of the history (too big, unreadable) must not be deleted on the other device
      const gone = mine.has(p) || (!(await this.blocked(p)) && await fs.promises.lstat(path.join(this.root, p)).then(() => false, (x: NodeJS.ErrnoException) => x.code === 'ENOENT'));
      if (gone) base.set(p, e);
    }
    const joined = await this.hist.joinOn(head, tip, base);
    this.joinCopies.push(...joined.copies);
    return joined.id;
  }
  /** Note what this device and `peer` both hold, once it is true: the peer says it is at `tip`, and that is already part of this history. */
  private async noteAgreed(peer: string, tip: string): Promise<void> {
    const head = await this.head();
    if (!head || !SHA.test(tip) || this.agreedAt.get(peer) === tip || !(await this.hist.has(tip)) || !(await this.hist.isAnc(tip, head))) return;
    const before = await this.agreed.read(peer); const folder = await this.here.identity();
    const last = this.agreedAt.get(peer) ?? before?.commit;
    // WHY never back: an old message arriving late must not put an older list over a newer one
    if (last && last !== tip && await this.hist.isAnc(tip, last)) return;
    try {
      const never = await this.notHere(tip);
      const files = new Map<string, { mode: string; oid: string }>();
      // WHY looked for on the disk, one by one: only a file that was really written HERE may later count as deleted here. A name this computer cannot write, a secret, a large file not fetched, a first copy
      // half done: each is in the history and was never on this disk
      // (one the last list already had was written here; missing now, it has been deleted and the other device has not heard yet)
      const had = before?.folder === folder ? before.files : null;
      for (const [p, e] of await this.hist.treeEntries(tip)) if (!never.has(p) && !this.neverHere(p) && (had?.has(p) || (await this.lstatOrNull(path.join(this.root, p)))?.isFile())) files.set(p, e);
      await this.agreed.write(peer, { folder, commit: tip, files }); this.agreedAt.set(peer, tip);
    }
    catch (e) { this.log(`the list of what both devices hold could not be written: ${e instanceof Error ? e.message : String(e)}`); }
  }
  /** What `commit` holds that this device does not keep as a file of that name: never written, waiting to be written, or waiting to go. */
  private async notHere(commit: string): Promise<Set<string>> {
    return new Set([...await this.notOnDisk(commit), ...Object.keys(this.state.held ?? {}), ...Object.keys(this.state.toTrash ?? {}), ...(this.state.aside ?? []), ...(this.state.asideWas ?? [])]);
  }
  /** Does this history still contain everything another device was seen to share with it? */
  private async holdsAgreed(head: string): Promise<boolean> {
    for (const peer of await this.agreed.peers()) {
      const r = await this.agreed.read(peer);
      // (`covered`, not ancestry: taking the other device's merge of the same work is not going back)
      if (r && !this.state.older?.includes(r.commit) && !(await this.hist.has(r.commit) && await this.hist.covered(r.commit, head))) return false;
    }
    return true;
  }
  /** WHY ended only when every peer's last known history is joined to ours: a peer that was away keeps its unrelated history until it is merged; ending earlier would refuse it as unrelated for good. */
  private async endRejoinIfRelated(head: string | null): Promise<void> {
    if (!this.state.rejoin || !this.state.rejoined || !head) return;
    // WHY not while a peer says it is rebuilding too (review S1, three devices): its history shares nothing with ours until it has taken ours in; ending now would refuse its tip as unrelated for good
    if (this.activeRejoiningPeers().length) return;
    for (const tip of Object.values(this.state.peerHeads)) {
      if (/^0+$/.test(tip)) continue;
      if (!(await this.hist.has(tip)) || (await this.hist.mergeBases(head, tip)).length === 0) return;
    }
    // WHY also waited for: a device this one has agreed with before and not heard from since it rebuilt. Two that rebuilt together and joined each other would otherwise call that device's history a
    // stranger for good. Nothing is shown for the wait: what can be joined has been.
    const unheard = (await this.agreed.peers()).some((p) => this.o.peers().includes(p) && !this.state.peerHeads[p]);
    if (!unheard) { this.state.rejoin = false; this.state.rejoined = false; await this.saveState(); }
    this.clearAttention('history-rebuilt');
  }
  /** Re-setup after the hidden history was lost: from now on other devices' unrelated histories are joined with no common base (see State.rejoin). Our own history is not sent until one has been taken in. */
  rejoinWithoutBase(): Promise<void> { return this.serial(() => this.rejoinNow()); }
  private async rejoinNow(): Promise<void> { await this.loadState();
    // the lists name versions of the history that is gone: they still say what was held, but nothing is "slipped back" for lacking them
    this.state.older = (await Promise.all((await this.agreed.peers()).map((p) => this.agreed.read(p)))).flatMap((r) => (r ? [r.commit] : []));
    this.state.rejoin = true; this.state.rejoined = false; this.state.diverged = {};
    // WHY what we believed about the peers is forgotten: it named OLD heads of ours; with nothing remembered the next round says hello again, so each peer learns our new history and answers with its own
    this.state.peerHeads = {}; this.tookIn.clear(); this.unheldTips.clear(); await this.saveState(); this.clearAttention('diverged'); this.noteAttention('history-rebuilt'); }
  /** After rejoinWithoutBase(): has another device's history been taken in yet? */
  async hasJoined(): Promise<boolean> {
    await this.loadState(); if (!this.state.rejoin || this.state.rejoined) return true;
    // WHY also this: asked a second time (the app restarted after the first merge) there is nothing left to take in: the other device's history is already inside ours
    const head = await this.head(); if (!head) return false;
    for (const tip of Object.values(this.state.peerHeads)) if (!/^0+$/.test(tip) && (await this.hist.has(tip)) && (await this.hist.isAnc(tip, head))) {
      // WHY also marked: with nothing to take in, nothing else ever does, and our own saves would be held back for good (a folder that kept its history, moved by hand)
      this.state.rejoined = true; await this.saveState(); return true;
    }
    return false;
  }
  async hasDiverged(): Promise<boolean> { await this.loadState(); return Object.keys(this.state.diverged).length > 0; }

  /** Refusals and divergences, for a screen to show. */
  async status(): Promise<{ refused: Record<string, string>; diverged: Record<string, string>; head: string | null; peers: Record<string, string>; attention: Array<{ reason: string; path?: string; device?: string; at: number }>; leftOut: LeftOut[] }> {
    await this.loadState();
    return {
      refused: { ...this.state.refused }, diverged: { ...this.state.diverged }, head: await this.head(), peers: { ...this.state.peerHeads },
      attention: [...this.attention.values()].map(({ since: _since, ...a }) => a), leftOut: [...(this.state.leftOut ?? [])],
    };
  }

  /** `heldPaths`: files still being written here (kept out of the last commit). A merge that would change one of them waits (see below). */
  private async integrateLocked(heldPaths?: Set<string>): Promise<{ updated: boolean; copies: string[] }> {
    await this.loadState();
    const head = await this.head();
    const cands = await this.candidates(head);
    const r = cands.length ? await this.hist.chooseHead(head, cands) : null;
    // (each side fine by itself, the two together not: both devices made the folder)
    const two = r?.head && r.head !== head ? await this.clashIn(r.head) : null;
    await this.holdFolders(two ?? this.tipClash, head);   // once a pass, so a standing clash is not said again and again
    if (two || !r?.head || r.head === head) return { updated: false, copies: [] };
    // WHY a merge that would change a file still being written here waits for it (review of S3): the other device's version of that file would be written over, or kept out by, an edit that is not in the history yet; when the local file
    // then settled and was committed on top of the merged head, the other device's edit to the same file was lost with no conflict copy. Waiting makes the settled local file a head of its own, so the ordinary merge keeps BOTH versions
    // (or lets an edit beat a deletion), the same on every device. Nothing needs saving across a restart: a restarted device holds nothing back and commits the file as it is before it merges. The wait is bounded (the folder
    // watcher commits a file after ten minutes of continuous change). Merges that touch other files only go ahead.
    if (heldPaths?.size) {
      const changed = (await this.sgit.run(['diff', '--name-only', '-z', '--no-renames', head ?? EMPTY_TREE, r.head])).out.split('\0').filter(Boolean);
      if (changed.some((f) => heldPaths.has(f))) { this.log('an incoming change to a file that is still being written here waits until it settles'); return { updated: false, copies: [] }; }
    }
    if (!(await this.hasRoomFor(head, r.head))) return { updated: false, copies: [] };
    const placed = await this.apply(head, r.head);
    for (const p of this.o.peers()) if (this.state.peerHeads[p]) this.owe.add(p);   // our head moved: each device hears where this one stands
    for (const [peer, tip] of Object.entries(this.state.peerHeads)) await this.noteAgreed(peer, tip);
    // WHY here and not when a tip became a candidate (review S2): a merge that failed or was refused left `rejoined` set, our unrelated root went out and the peer marked us diverged for good. Once another device's history is really taken in, ours is no longer a stranger there and may be sent.
    if (this.state.rejoin && !this.state.rejoined) { this.state.rejoined = true; await this.saveState(); }
    await this.endRejoinIfRelated(await this.head());
    const copies = [...this.joinCopies.splice(0), ...r.copies, ...placed];
    if (copies.length) this.emit({ type: 'merged', project: this.o.projectId, copies });
    return { updated: true, copies };
  }

  // ---- sending ---------------------------------------------------------------------------------------------------------------

  private storeSig = '';
  private lastTidy = -Infinity; private tidyToldOnce = false;
  /** One tidy now (a project just started: an older layout shrinks without waiting for the next change). */
  /** The older sync's `git gc --auto` for this history, run INSIDE the queue (live run 10: it ran beside a snapshot, and gc's packing of the references made the snapshot's commit fail with "cannot lock ref 'HEAD': is at ... but expected ..."). */
  /** The files in `out` that a transfer to another device is using right now. */
  liveOutFiles(): string[] { return [...[...this.out.values()].map((t) => t.file), ...this.cutting]; }
  /** Bundle files being cut right now (named BEFORE git creates them). WHY (review note): the sweep of leftover files deletes anything in `out` that no transfer uses; a cut that takes minutes had no transfer yet, so its half-written file or its `.lock` could be deleted under git. */
  private readonly cutting = new Set<string>();
  private async cutting_<T>(file: string, run: () => Promise<T>): Promise<T> { this.cutting.add(file); try { return await run(); } finally { this.cutting.delete(file); } }
  // WHY skipped when anything else is waiting (review note): the tidy-up holds this project's queue for as long as git takes to repack, which on a big history is minutes, and a save or a received update waits behind it the whole time.
  // The tidy-up is a "once every N rounds" job, so skipping one under load only moves it to a quieter round; the alternative (letting it run beside a snapshot) is what made a snapshot fail with "cannot lock ref" (live run 10).
  // WHY it still runs after GC_MAX_SKIPS skips in a row (review T8): on a project that is never quiet the counter that decides when the tidy-up is due only advances when it runs, so skipping for ever would mean it never ran.
  #gcSkipped = 0;
  gcLocked(): Promise<void> { return this.serial(async () => { if (this.consolidating) return; if (this.#pending > 1 && this.#gcSkipped < GC_MAX_SKIPS) { this.#gcSkipped++; return; } this.#gcSkipped = 0; await this.inner.maybeGc(this.o.space); }); }
  /** Does that device already hold this commit (its last reported head is the commit or builds on it)? Used to let go of a prepared copy of the whole project once the device that asked for it has the project. */
  peerHolds(device: string, tip: string): Promise<boolean> {
    return this.serial(async () => {
      await this.loadState();
      const ph = this.state.peerHeads[device];
      if (!ph || /^0+$/.test(ph)) return false;
      if (ph === tip) return true;
      return (await this.hist.has(ph)) && (await this.hist.has(tip)) && (await this.hist.isAnc(tip, ph));
    });
  }
  private consolidating: Promise<void> | null = null;
  /** Resolves when no gathering of the history's packs is running. */
  storeIdle(): Promise<void> { return this.consolidating ?? Promise.resolve(); }
  /** Resolves when nothing queued for this project is still running. WHY a stop waits for it: its git calls run inside the folder, and Windows will not move or delete a folder a program is in. */
  async idle(): Promise<void> {
    for (let seen: Promise<unknown> | null = null; seen !== this.chain;) { seen = this.chain; await seen; }
    await this.storeIdle();
  }
  /** Gather the history's packs and prune loose copies OUTSIDE the project's queue (review S8).
   *  WHY that is safe: git's own repack is built to run beside other git commands on the same repository. `git repack -A -d` (git-repack(1)) only removes the packs it just combined, turns unreachable objects of those packs into loose files instead of deleting them, and
   *  never touches objects written after it started (a commit or fetch running at the same time writes new loose files or a new pack); `git prune-packed` (git-prune-packed(1)) removes only loose files that a pack already holds; readers re-scan the pack list when a pack goes away (the
   *  same guarantees `git gc` relies on while people keep working). It repacks only when more than four packs have piled up, so after one gathering it costs a single `count-objects` call until the count grows again. One run at a time per project. */
  private consolidateSoon(logParts: boolean): void {
    if (this.consolidating) return;
    this.consolidating = (async () => {
      try {
        const c = await consolidateHistory(this.sgit);
        if (c.repacked) this.log('store: history gathered into one pack');
        if (logParts || c.repacked) await this.logStoreParts();
      } catch (e) { this.log(`store tidy (packs) failed (nothing changed that matters): ${(e as Error).message.slice(0, 120)}`); }
      finally { this.consolidating = null; }
    })();
  }
  /** One short line: where the hidden folder's bytes are (numbers first). Computed at most once a minute (a walk of the hidden folder). */
  private lastParts = -Infinity;
  private async logStoreParts(): Promise<void> {
    const t = this.now(); if (t - this.lastParts < 60_000) return; this.lastParts = t;
    const hid = path.join(this.root, '.youcoded'); const mb = (b: number): string => formatMbWhole(b);
    const [hist, held] = await Promise.all([dirBytes(path.join(hid, 'sync.git')), dirBytes(path.join(hid, 'deleted'))]);
    const mf = path.join(hid, 'mesh-files'); const prepared = await dirBytes(path.join(mf, 'out')); const rest = await dirBytes(mf) - prepared;
    // WHY three short lines: the service's logger keeps 80 characters of a note and the project's name takes about 47 of them, so a line must fit in about 33
    this.log(`disk: history ${mb(hist)}`);
    this.log(`disk: prepared ${mb(prepared)}`);
    this.log(`disk: held ${mb(held)}, other ${mb(Math.max(0, rest))}`);
  }
  /** Keep the project's disk use near one copy of the history: gather packs and loose history files.
   *  Never throws (a failed tidy leaves the layout it found, which works), at most once a minute unless `force`. Runs inside the queue, so no other
   *  operation is touching the history at the same time. */
  private async tidyStore(force: boolean): Promise<void> {
    const t = this.now(); if (!force && t - this.lastTidy < 60_000) return;
    this.lastTidy = t;
    const first = !this.tidyToldOnce;
    try {
      // WHY after an import (force): a history received as one pack arrives next to the loose copies of the same files this device already made (a re-setup makes its own first commit); git keeps both until the loose ones are pruned.
      // WHY also at the first tidy of a session, and a gathering of many packs (live run 8: an older project sat at 2.7 times its size): the history's own store can hold the same objects several times over (loose copies next to packs, a pack per received history). Git's own safe cleanup, see consolidateHistory.
      // WHY not awaited here (review S8): gathering the packs rewrites the whole history; hellos, pumps and deletions must not queue behind it. See consolidateSoon.
      if (force || first) this.consolidateSoon(first);
      await packLoose(this.sgit);
    } catch (e) {
      this.log(`store tidy failed (nothing changed that matters): ${(e as Error).message.slice(0, 160)}`);
    }
    this.tidyToldOnce = true;
  }
  /** The history is inside the project folder, which may have come from anywhere: an unexpected setting (a helper program, an include, an
   *  alternate object store) refuses the project loudly, before an update from another device is brought into it. */
  private async checkStore(): Promise<void> {
    let sig = 'none';
    try {
      const cs = await fs.promises.stat(path.join(this.histDir, 'config')); const hs = await this.lstatOrNull(path.join(this.histDir, 'hooks'));
      const as = await this.lstatOrNull(path.join(this.histDir, 'objects', 'info', 'alternates'));
      sig = `${cs.mtimeMs}:${cs.size}:${hs ? hs.mtimeMs : 'nohooks'}:${as ? `${as.mtimeMs}:${as.size}` : 'noalt'}`;
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    if (sig === this.storeSig) return;
    const bad = await inspectSyncRepo(this.histDir, this.root);
    if (bad) throw untrustedRepoError(bad);
    this.storeSig = sig;
  }

  private async tipFrame(head: string, count: number, ack: boolean): Promise<{ kind: string; body: CborValue }> {
    return { kind: KIND_TIP, body: tipBody({ project: this.o.projectId, tip: head, count, ack, rejoin: !!this.state.rejoin && !this.state.rejoined, stopped: this.stopped ?? undefined, lacking: this.lacking(), cannot: this.cantHave.slice(0, CANNOT_MAX) as Cannot[], run: await this.o.run?.() }) };
  }

  /** Not the same everywhere because of this device: a file locked here, or big files on their way (not where those are only listed until asked for). */
  private lacking(): boolean { return this.anyLocked || this.cantHave.length > 0 || (this.o.fetchesLarge !== false && Object.values(this.state.held ?? {}).some((h) => h.why === 'arriving')); }
  /** Devices that last said so: they are not up to date, whatever their history says. */
  private readonly lackingPeers = new Set<string>();

  /** A Stop: what this device stored for the others is taken back. */
  async dropStored(): Promise<void> {
    await this.o.link.dropKept?.(this.o.group, Number.MAX_SAFE_INTEGER);
    await this.serial(async () => { await this.loadState(); this.state.kept = undefined; await this.saveState(); });
  }

  /** With no history: say hello (the all-zero head) only to peers that never reported to us, or that told us where they are and are waiting for an answer. Nothing is sent once both know. */
  private async helloUnheard(): Promise<void> {
    for (const p of this.o.peers()) {
      const owed = this.owe.delete(p);
      if (this.state.peerHeads[p] && !owed) continue;
      this.o.link.sendLive({ group: this.o.group, ...(await this.tipFrame('0'.repeat(40), 0, owed)), to: Buffer.from(p, 'hex') });
    }
  }

  /** Tell every peer our head (a hello). */
  /** Ask every other device, now, to send what it has (a request is also a hello: a device that asks is served). Used after a re-setup, so the join starts at once instead of at the next timer. */
  askPeersNow(): Promise<void> {
    return this.serial(async () => { for (const p of this.o.peers()) this.o.link.sendLive({ group: this.o.group, kind: KIND_WANT, body: wantBody({ project: this.o.projectId, tip: '0'.repeat(40) }), to: Buffer.from(p, 'hex') }); });
  }
  async hello(): Promise<void> {
    // WHY the same repair as a round's: a project that starts is greeted before its first round, and a damaged history fails right here (which would take the project back out)
    try { await this.helloOnce(); }
    catch (e) { if (!(await this.repairIfDamaged(e))) throw e; await this.helloOnce(); }
  }
  /** Is an update still on its way to a device that is connected? */
  /** Changes here that off devices lack and nothing is holding for them: what a quit leaves behind. */
  get leftBehind(): boolean { return this.keeping.left; }
  get sending(): boolean { return this.keeping.busy || (this.keeping.unstored && this.now() < this.hurryUntil) || [...this.out].some(([peer, t]) => !t.stopped && (!this.o.online || this.o.online(peer))); }
  private helloOnce(): Promise<void> {
    return this.serial(async () => {
      await this.loadState();
      const head = await this.head();
      // no history yet: say so with the all-zero id, so peers send the whole project instead of assuming what we hold
      const tip = head ?? '0'.repeat(40);
      const count = head ? await this.hist.count(head) : 0;
      for (const p of this.o.peers()) { const f = await this.tipFrame(tip, count, false); this.o.link.sendLive({ group: this.o.group, ...f, to: Buffer.from(p, 'hex') }); }
    });
  }

  /** Runs INSIDE the queue: decides who gets what and cuts the bundles, and starts the sends. It does NOT wait for the other devices to take them: `finish`
   *  does that, after the queue is released (see pump). */
  private async sendRound(head: string): Promise<SendPlan> {
    const out = await this.ownScanOf(head);
    if (out.issues.length) {
      // WHY not sent: the other devices would refuse it anyway and say "unsafe"; the user is told here, where the cause is
      if (!this.warnedOutgoing.has(head)) { this.warnedOutgoing.add(head); this.emit({ type: 'unsafe-outgoing', project: this.o.projectId, issues: out.issues.slice(0, 20) }); }
      return { sent: 0, finish: async () => 0 };
    }
    // WHY here too: the device that waited its turn may get no further merge, and would say its history is being rebuilt for good
    await this.endRejoinIfRelated(head);
    const count = await this.hist.count(head);
    let sent = 0; let cutFailures = 0;
    const away: Away[] = [];
    const peers = this.o.peers();
    for (const p of [...this.out.keys()]) if (!peers.includes(p)) await this.dropTransfer(p);   // no longer one of the person's devices
    for (const peer of peers) {
      const ph = this.state.peerHeads[peer];
      // WHY nothing but a hello for a device that has never told us it holds this project: a project goes only to devices that turned it on (they say so with a tip). Cutting and uploading the whole history for
      // every paired device would put the person's files on the relay for devices that did not ask. The hello is a live tip: a device that has the project answers it and is served from the next round.
      if (ph === undefined) { const f = await this.tipFrame(head, count, false); this.o.link.sendLive({ group: this.o.group, ...f, to: Buffer.from(peer, 'hex') }); continue; }
      // WHY nothing but the hello above while a re-setup has not yet taken in another device's history: our new history shares nothing with theirs, so they would refuse it as unrelated. The merged history is sent instead.
      // WHY a device that said it holds this project with NOTHING in it (an all-zero tip) does not hold the wait: there is no history there for ours to diverge from, so ours is sent and the wait is over. A device that is away, or has a history, still waits for it to be taken in.
      if (this.state.rejoin && !this.state.rejoined) {
        if (ph && /^0+$/.test(ph) && this.emptyPeers.has(peer)) { this.state.rejoined = true; await this.saveState(); }
        // WHY the smaller device id goes first (review S1): a peer that ALSO rebuilt its history waits for ours exactly as we wait for its, for ever. The same rule on both sides picks one sender; the other takes it in against an empty base (adds only) and sends the joined history back.
        // WHY also this: their history is already inside ours, so there is nothing left to take in and nothing else would ever end the wait
        else if (ph && (await this.hist.has(ph)) && (await this.hist.isAnc(ph, head))) { this.state.rejoined = true; await this.saveState(); }
        else if (this.activeRejoiningPeers().includes(peer) && this.o.selfId < peer) { /* send */ }
        // WHY still answered: the tip says we rebuilt too. Unheard, the device that goes first never learns it has to, and both wait for ever
        else { if (this.owe.delete(peer)) this.o.link.sendLive({ group: this.o.group, ...(await this.tipFrame(head, count, true)), to: Buffer.from(peer, 'hex') }); continue; }
      }
      const known = ph && (await this.hist.has(ph));
      if (known && (this.state.lastHeld ??= {})[peer] !== ph) { this.state.lastHeld[peer] = ph; await this.saveState(); }
      if (this.o.online && !this.o.online(peer)) { this.tookIn.delete(peer); }   // it may come back holding less
      const has = this.forceFull.has(peer) ? null : await this.heldOr(this.tookIn.get(peer));
      if ((known && (await this.hist.isAnc(head, ph))) || (has && (await this.hist.isAnc(head, has)))) {
        // it has everything we have; answer a tip ONCE so it learns where we are (answers are not answered)
        await this.dropTransfer(peer);
        if (this.stopReported.delete(peer)) this.o.onAttention?.();   // it has them, however it got them: nothing is being refused any more
        if (this.owe.delete(peer)) { this.o.link.sendLive({ group: this.o.group, ...(await this.tipFrame(head, count, true)), to: Buffer.from(peer, 'hex') }); sent++; }
        continue;
      }
      const owed = this.owe.delete(peer);
      // A device that is not connected gets no live transfer: what it lacks is stored for it after this loop (files/keep.ts)
      if (this.o.online && !this.o.online(peer)) {
        // (a history it holds that ours does not reach, or an empty folder, is no point to start from)
        const base = known ? ph : /^0+$/.test(ph) ? null : (await this.heldOr(this.state.lastHeld?.[peer])) ?? (await this.heldOr(this.state.sharedBase));
        if (base && (await this.hist.isAnc(head, base))) continue;   // nothing of ours is newer than what it was seen to hold
        away.push({ peer, base });
        if (!this.offlineNoted.has(peer)) { this.offlineNoted.add(peer); this.log(`${peer.slice(0, 8)} is not connected: what it lacks is stored for it`); }
        continue;
      }
      // WHY "fresh" is about what we last assumed the peer had: a bundle is cut relative to the peer's REPORTED head, so it can never name history
      // the peer lacks. Sending again is only useful when our head moved or the peer reported a different head since. (A timer-based re-send made
      // two devices that both hold a tip they will not merge answer each other for ever.)
      // WHY the GitHub version as a second base: a device whose head we do not know most likely has what both last got from GitHub; sending from there spares the whole history (which can exceed the size limit).
      // If it does not have it, it asks and gets everything (forceFull).
      // WHY not for a device that asked or says it is rebuilding: it may hold those objects and still wait for our history before it sends its own, so a bare tip would leave both waiting for good.
      const shared = !has && !known && ph && !/^0+$/.test(ph) && !this.forceFull.has(peer) && !this.askedBy.has(peer) && !this.activeRejoiningPeers().includes(peer) && this.state.sharedBase && (await this.hist.has(this.state.sharedBase)) ? this.state.sharedBase : null;
      // nothing of ours is newer than what it already has from GitHub: our tip is enough, and it sends us the rest
      if (shared && (await this.hist.isAnc(head, shared))) {
        if (this.owe.delete(peer)) { this.o.link.sendLive({ group: this.o.group, ...(await this.tipFrame(head, count, true)), to: Buffer.from(peer, 'hex') }); sent++; }
        continue;
      }
      const base = has ?? (known && !this.forceFull.has(peer) ? ph : shared);
      // WHY the head as well as any update: the other device must know it is behind for as long as the update takes to reach it
      if (owed) this.o.link.sendLive({ group: this.o.group, ...(await this.tipFrame(head, count, true)), to: Buffer.from(peer, 'hex') });
      const t = this.out.get(peer);
      // WHY whatever has changed since: a transfer under way is never replaced by a newer version, or a slow link would finish none. The difference follows once it is taken in.
      if (t) {
        if (!t.stopped) {
          if (this.now() - t.lastMove < IDLE_RESEND_MS) continue;
          t.lastMove = this.now(); t.unanswered = 0; this.freeRoom(t);
          // WHY caught here: one device's trouble must not leave the devices after it unserved
          try { await this.sendPieces(peer, t); continue; }   // (which also starts the self-resend again)
          catch (e) {
            cutFailures++; this.log(`could not go on sending to ${peer.slice(0, 8)}: ${(e as Error).message}`);
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') continue;   // the prepared file is gone: it is cut again below
          }
        } else if (this.now() - t.lastMove < (this.stopReported.get(peer) ?? STOPPED_RETRY_MS)) continue;
        await this.dropTransfer(peer);   // the slow retry: a fresh cut below
      }
      try { await this.sendBundle(peer, head, base); sent++; if (base === null) this.forceFull.delete(peer); }
      catch (e) { cutFailures++; this.log(`could not send to ${peer.slice(0, 8)}: ${(e as Error).message}`); }
    }
    if (!(this.state.rejoin && !this.state.rejoined)) {
      try {
        const may = away.length && this.o.mayKeep ? await this.o.mayKeep() : true;
        await this.keeping.look(head, may ? away : [], peers.map((p) => this.state.peerHeads[p]).filter((h): h is string => !!h), this.now() < this.hurryUntil);
      } catch (e) { this.log(`could not store the change for a device that is off: ${(e as Error).message.slice(0, 120)}`); }
    }
    return { sent, finish: async () => cutFailures };
  }

  private async heldOr(id: string | undefined): Promise<string | null> { return id && (await this.hist.has(id)) ? id : null; }
  private keeping_: Keeping | null = null;
  private get keeping(): Keeping {
    return (this.keeping_ ??= new Keeping({
      link: this.o.link, group: this.o.group, projectId: this.o.projectId, git: this.sgit, selfId: this.o.selfId,
      outDir: async () => { await this.rootStill(); await this.gone(() => ensureDirOne(this.outDir)); return this.outDir; },
      isAnc: (a, b) => this.hist.isAnc(a, b), has: (id) => this.hist.has(id),
      // WHY looked at again: a change that is now stored turns "Waiting" into "Synced", and no round may follow to say so
      get: () => this.state.kept, set: async (k) => { this.state.kept = k; await this.saveState(); if (k) void this.noteBehind(k.head).catch((cause) => reportFailure({ what: 'see who still lacks a stored change', cause, where: 'mesh.files', scope: this.o.projectId })); },
      serial: (fn) => this.serial(fn), tip: async (head) => this.tipFrame(head, await this.hist.count(head), true),
      now: () => this.now(), log: (m) => this.log(m), run: this.o.run,
    }));
  }
  /** The app is quitting: what a device that is off lacks is stored now, however soon after the last time. */
  private hurryUntil = 0;
  keepNow(): void {
    this.hurryUntil = this.now() + HURRY_MS;
    if (this.keeping.unstored) void this.pump().catch((cause) => reportFailure({ what: 'store project changes before quitting', cause, where: 'mesh.files', scope: this.o.projectId }));
  }

  /** The devices that are off and said they are at a version this one does not have: their newer files are not here. */
  async newerElsewhere(): Promise<string[]> {
    const out: string[] = [];
    for (const p of this.o.peers()) {
      const tip = this.state.peerHeads[p];
      if (tip && !/^0+$/.test(tip) && this.o.online && !this.o.online(p) && !(await this.hist.has(tip))) out.push(p);
    }
    return out;
  }
  /** What this device's folder has that is not syncing, for the project's box. */
  get notSyncing(): LeftOut[] { return this.state.leftOut ?? []; }
  /** Devices that are off and lack our newest change while it is held for them: the project reads "Synced" and its box names them. */
  missingIt: string[] = [];
  private async heldFor(peer: string, theirs: string, head: string): Promise<boolean> {
    const h = await this.o.holding?.();
    if (!h) return false;
    const has = (d: string): boolean => (this.state.peerHeads[d] === head || this.tookIn.get(d) === head) && !this.lackingPeers.has(d) && !this.state.peerCannot?.[d]?.length;
    if (h.superHosts.includes(this.o.selfId) || h.superHosts.some((d) => d !== peer && !!this.o.online?.(d) && has(d))) return true;
    const kept = this.state.kept;
    if (!h.server || kept?.head !== head || this.now() - kept.at >= KEPT_FOR_MS || kept.base === null || !(await this.hist.isAnc(kept.base, theirs))) return false;
    // WHY the large files: only the note of one is stored, so a large file that device lacks is still only on the devices
    const before = await this.large.notesOf(theirs);
    for (const [rel, n] of await this.large.notesOf(head)) if (before.get(rel)?.oid !== n.oid) return false;
    return true;
  }
  /** The devices this project is not yet in step with: connected ones whose version differs, off ones when they have something newer or lack a change nothing holds for them. While there are any, the project is not "Synced". */
  behind: string[] = [];
  behindOff(): string | undefined { return this.behind.find((p) => !!this.o.online && !this.o.online(p)); }
  private async noteBehind(head: string | null): Promise<void> {
    if (head && Object.values(this.state.peerCannot ?? {}).some((l) => l.length)) await this.noteNames([...(await this.entriesOf(head)).keys()]);
    const now: string[] = []; const missing: string[] = [];
    for (const p of this.o.peers()) {
      // WHY its own statement of OUR version comes first: a late "got it" for an earlier one can be noted after it (messages have two routes), and would read "Waiting" for good with every file the same
      const said = this.state.peerHeads[p]; const tip = said === head ? said : this.tookIn.get(p) ?? said;
      const lacks = this.lackingPeers.has(p) || !!this.state.peerCannot?.[p]?.length;
      if (!head || !tip || /^0+$/.test(tip) || (tip === head && !lacks) || this.state.diverged?.[p] || this.state.refused[tip]) continue;
      const older = !lacks && !!this.o.online && !this.o.online(p) && (await this.hist.has(tip));
      // one that no longer keeps the project is not waited for
      if (this.o.peerHas && !(await this.o.peerHas(p))) continue;
      (older && (await this.heldFor(p, tip, head)) ? missing : now).push(p);
    }
    if (now.join() !== this.behind.join() || missing.join() !== this.missingIt.join()) { this.behind = now; this.missingIt = missing; this.o.onAttention?.(); }
  }
  private async noteNewer(): Promise<void> {
    const now = (await this.newerElsewhere()).map((p) => p.slice(0, 8));
    for (const a of [...this.attention.values()]) if (a.reason === 'newer-files-elsewhere' && !now.includes(a.device!)) this.clearAttention('newer-files-elsewhere', a.device);
    for (const d of now) this.noteAttention('newer-files-elsewhere', undefined, d);
  }

  /** Cut an incremental bundle (everything since `base`, or the whole history when the peer's head is unknown) and start sending it to a CONNECTED device as live pieces. It stays in `out` until the
   *  receiver says the whole bundle was taken in (onHave sends the tip then), across restarts. */
  private async sendBundle(peer: string, head: string, base: string | null): Promise<void> {
    await this.dropTransfer(peer);
    await this.rootStill(); await this.gone(() => ensureDirOne(this.outDir));
    await this.sgit.run(['update-ref', `refs/tips/${this.o.selfId}`, head]);
    const to = await this.stepToward(head, base);
    if (to !== head) await this.sgit.run(['update-ref', `refs/tips/${this.o.selfId}`, to]);
    const id = randomBytes(16);
    const file = path.join(this.outDir, `${peer}-${id.toString('hex')}-${to}-${base ?? 'all'}.bundle`);
    this.cutting.add(file);
    try {
      // (git writes under a lock name and renames, so a bundle under this name is whole)
      await this.sgit.run(['bundle', 'create', '--quiet', file, `refs/tips/${this.o.selfId}`, ...(base ? [`^${base}`] : [])]);
      const t = await this.transferOf(file, id, to, base);
      if (t.total > (this.o.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES)) throw new Error('the update is bigger than the limit for one transfer');
      this.out.set(peer, t); this.cutting.delete(file);   // from here the transfer names the file
      await this.sendPieces(peer, t);
    } catch (e) { this.cutting.delete(file); await this.dropTransfer(peer); await fs.promises.rm(file, { force: true }); throw e; }
  }

  private async transferOf(file: string, id: Buffer, head: string, base: string | null): Promise<Transfer> {
    const total = (await fs.promises.stat(file)).size;
    // WHY hashed from the file in pieces: a bundle can be hundreds of megabytes and is not read into memory whole
    const sha = await new Promise<Buffer>((resolve, reject) => { const h = createHash('sha256'); fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest())); });
    return { best: 0, id, file, total, sha, head, count: await this.hist.count(head), base, have: new Set(), inflight: new Map(), lastMove: this.now(), restarts: 0 };
  }

  /** Updates cut before the app stopped are still owed: they go on under the same transfer id, so the receiver keeps the pieces it has. */
  private async resumeSends(): Promise<void> {
    const names = await fs.promises.readdir(this.outDir).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return [] as string[]; throw e; });
    for (const n of names) {
      const m = OUT_NAME.exec(n); if (!m || this.out.has(m[1])) continue;
      const [, peer, id, head, base] = m; const file = path.join(this.outDir, n);
      if (!(await this.hist.has(head))) { await fs.promises.rm(file, { force: true }); continue; }   // cut from a history that was replaced since
      const t = await this.transferOf(file, Buffer.from(id, 'hex'), head, base === 'all' ? null : base);
      this.out.set(peer, { ...t, lastMove: -Infinity });
    }
  }

  /** How far towards `head` one transfer can go from `base`: `head` itself when everything fits, else the furthest commit on the way that does (the rest follows once that one is taken in). */
  private async stepToward(head: string, base: string | null): Promise<string> {
    // WHY three quarters: the sizes on disk are a close guess at the bundle's, not the same number
    const room = (this.o.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES) * 0.75;
    const since = base ? [`^${base}`] : [];
    const size = async (to: string): Promise<number> => Number((await this.sgit.run(['rev-list', '--objects', '--disk-usage', to, ...since])).out.trim());
    if (await size(head) <= room) return head;
    const way = (await this.sgit.run(['rev-list', '--reverse', '--topo-order', head, ...since])).out.split('\n').filter(Boolean);
    let fits = 0; let low = 0; let high = way.length - 2;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (await size(way[mid]) <= room) { fits = mid; low = mid + 1; } else high = mid - 1;
    }
    return way[fits] ?? head;
  }
  /** peer -> the newest version IT has said it took in, until it says anything newer about itself (a hello, or a different head). Never a note of what was sent to it: a device put back from
   *  an old copy says an old version again and is sent everything since. */
  private readonly tookIn = new Map<string, string>();
  /** (never older than what it last stated: a bundle or a "done" can arrive after a newer tip) */
  private async took(peer: string, head: string): Promise<void> {
    const said = this.state.peerHeads[peer];
    if (said && said !== head && (await this.hist.has(said)) && (await this.hist.isAnc(head, said))) return;
    this.tookIn.set(peer, head);
  }

  /** Stop sending the bundle in flight to `peer` (replaced, or the peer already has our head) and delete its file. */
  private async dropTransfer(peer: string): Promise<void> {
    const t = this.out.get(peer); if (!t) return;
    this.out.delete(peer); this.freeRoom(t); await fs.promises.rm(t.file, { force: true }); this.syncStoppedAttention();
  }
  private freeRoom(t: Transfer): void { for (const p of t.inflight.values()) p.ticket?.done(); t.inflight.clear(); }

  /** Send the pieces the receiver does not hold yet, up to SEND_WINDOW in flight. A live send that the link could not make (offline) stops the round; the transfer waits for the next hello or round. */
  private readonly emptyPeers = new Set<string>();
  /** peer -> when it last said (in a tip) that it is rebuilding. */
  private readonly rejoiningPeers = new Map<string, number>();
  /** Peers that said they are rebuilding, are still paired, are connected and said so within the last 10 minutes. WHY (review): the flag is only memory; a peer that rebuilt and then went away for good (or was unpaired) must not keep this device's own rebuild wait on, because while it is on every unrelated tip is joined against an empty base. */
  private activeRejoiningPeers(): string[] {
    const t = this.now(); const members = new Set(this.o.peers()); const out: string[] = [];
    for (const [p, at] of [...this.rejoiningPeers]) {
      if (!members.has(p) || t - at > REJOIN_FLAG_MS || (this.o.online && !this.o.online(p))) { if (!members.has(p) || t - at > REJOIN_FLAG_MS) this.rejoiningPeers.delete(p); continue; }
      out.push(p);
    }
    return out;
  }
  /** Two unrelated histories of one project against what this folder held at its Stop: 'join' = keep these files; 'theirs' = the other device's to join; 'ask' = the person decides. */
  private async sinceStop(head: string, tip: string, stopped: string | null): Promise<'join' | 'theirs' | 'ask'> {
    const mine = (await this.hist.meta(head)).tree; const theirs = (await this.hist.meta(tip)).tree;
    if (mine === theirs) return 'join';
    if (stopped === null) return 'ask';
    // WHY a file the other one lacks still asks at once: it will not join over a removal, so waiting for it would be waiting for nothing
    if (mine === stopped) return (await this.removes(head, tip)) ? 'ask' : 'theirs';
    if (theirs !== stopped) return 'ask';
    // WHY a removal still asks: the history was set aside so that what was removed while sync was off is never sent on as a removal
    return (await this.removes(tip, head)) ? 'ask' : 'join';
  }
  /** `to` lacks a file `from` has (a rename counts). */
  private async removes(from: string, to: string): Promise<boolean> { return !!(await this.sgit.run(['diff', '--name-only', '--no-renames', '--diff-filter=D', from, to])).out.trim(); }
  /** Whether `sender`, holding `tip`, joins `head` by itself. True too until a tip of its has been heard: nothing is asked on a guess. */
  private async otherJoins(sender: string, head: string, tip: string): Promise<boolean> {
    const stopped = this.theirStopped.get(sender);
    return stopped === undefined || (await this.sinceStop(tip, head, stopped)) === 'join';
  }
  /** The tree held at this device's last Stop, and at each other device's as its tips say it (null: never stopped). */
  private stopped: string | null = null;
  private readonly theirStopped = new Map<string, string | null>();
  /** Which tip of each device this one is waiting for it to join, for the screen. */
  private readonly waitingOn = new Map<string, string>();
  /** The devices this one is waiting on that are off: nothing of theirs can arrive until they are back. */
  waitingForOff(): string[] { return [...this.waitingOn.keys()].filter((p) => !this.state.diverged?.[p] && !!this.o.online && !this.o.online(p)); }
  private noteWaiting(peer: string, tip: string): void {
    if (this.waitingOn.get(peer) === tip) return;
    this.waitingOn.set(peer, tip);
    this.o.onAttention?.();
  }
  private readonly unrelatedSince = new Map<string, { last: number; waited: number }>();
  /** An unrelated tip that is not (yet) a divergence: the device has a newer tip (this one is stale), or the device says it is rebuilding right now (waited for at most 10 minutes, then it is a divergence, said loudly). WHY the bound (review): a quiet skip for ever is a result nobody sees. A placeholder (all zeros) or no entry says nothing about a newer tip, so it never makes a tip look stale. */
  private waitsForRebuild(sender: string, tip: string): boolean {
    const cur = this.state.peerHeads[sender];
    const stale = !!cur && !/^0+$/.test(cur) && cur !== tip;
    if (stale) return true;   // superseded by a newer tip of that device: it is never the divergence (marking it would shut out the newer, related tips for good)
    // no current tip known (nothing reported yet, or only the all-zero placeholder an ask leaves) or a rebuilding device: waited for, but only for a bounded time
    const unknown = !cur || /^0+$/.test(cur);
    if (!unknown && !this.activeRejoiningPeers().includes(sender)) { this.unrelatedSince.delete(`${sender}:${tip}`); return false; }
    // WHY only time the sender is ONLINE counts (review): a rebuild on a device that is away for hours has made no progress we could have seen; the ten minutes are ten minutes of waiting
    // while it is connected, so a slow rebuild on a long-offline peer is never turned into a permanent divergence by the clock alone.
    return this.waited(sender, tip);
  }
  /** True while this unrelated tip has been waited for less than the limit. */
  private waited(sender: string, tip: string): boolean {
    const k = `${sender}:${tip}`; const t = this.now(); const w = this.unrelatedSince.get(k) ?? { last: t, waited: 0 };
    if (!this.o.online || this.o.online(sender)) w.waited += Math.min(t - w.last, REJOIN_FLAG_MS);
    w.last = t; this.unrelatedSince.set(k, w);
    return w.waited < REJOIN_FLAG_MS;
  }
  private async sendPieces(peer: string, t: Transfer): Promise<void> {
    const fh = await fs.promises.open(t.file, 'r'); let room = 0;
    try {
      const covered = new Set<number>(t.have);
      for (const [u, p] of t.inflight) for (let i = u; i < u + p.units; i++) covered.add(i);
      const all = unitsOf(t.total);
      for (let u = 0; u < all && t.inflight.size < SEND_WINDOW;) {
        if (covered.has(u)) { u++; continue; }
        // PROTOCOL.md "Files and live messages": only as much under way as the link can carry in about half a second (at least one piece)
        const pace = this.o.link.pace?.('out', peer);
        const most = (pace?.pieceBytes() ?? CHUNK_BYTES) / BUNDLE_UNIT;
        let units = 1; while (units < most && u + units < all && !covered.has(u + units)) units++;
        const start = u * BUNDLE_UNIT; const bytes = Buffer.alloc(Math.min(units * BUNDLE_UNIT, t.total - start));
        await fh.read(bytes, 0, bytes.length, start);
        const ticket = pace ? pace.take(bytes.length, false, `project:${this.o.projectId}`) : null;
        if (pace && !ticket) { if (t.inflight.size === 0) room = 100; break; }
        const body = chunkBody({ project: this.o.projectId, bundle: t.id, at: start, total: t.total, sha: t.sha, newTip: t.head, baseTip: t.base, bytes });
        if (!this.o.link.sendLive({ group: this.o.group, kind: KIND_CHUNK, body, to: Buffer.from(peer, 'hex'), bulk: true })) {
          // WHY the wait is remembered: when no room is the reason, nothing may be in flight to bring an answer
          ticket?.done(); room = this.o.link.roomInMs?.() ?? 0;
          break;
        }
        t.inflight.set(u, { units, ...(ticket ? { ticket } : {}) }); u += units;
      }
    } finally { await fh.close(); }
    this.watchSend(peer, t, room);
  }
  /** WHY a timer of its own and not only the next round: a link that drops takes the pieces under way with it, and a round comes only with a saved file or a device coming or going. */
  private watchSend(peer: string, t: Transfer, room: number): void {
    clearTimeout(t.quiet);
    // (`room`: the link refused for lack of room: come back when it has some, and count nothing as unanswered)
    t.quiet = setTimeout(() => {
      void this.serial(async () => {
        if (this.ackStopped || t.stopped || this.out.get(peer) !== t) return;
        if (room) return this.sendPieces(peer, t);
        // WHY a device that is not there counts too: nothing here may tick for as long as the app runs (a phone's battery). Its return brings a round, which sends again.
        if ((t.unanswered = (t.unanswered ?? 0) + 1) > RESENDS_UNANSWERED) return;
        if (!this.o.peers().includes(peer)) return this.watchSend(peer, t, 0);
        t.lastMove = this.now(); this.freeRoom(t); await this.sendPieces(peer, t);
      }).catch((cause) => reportFailure({ what: 'send an update to another device again', cause, where: 'mesh.files', scope: this.o.projectId }));
    }, room || (this.o.resendMs ?? IDLE_RESEND_MS)); t.quiet.unref?.();
  }

  // ---- copying the whole project to a device that has none ("copy this chat's project to this device") --------------------------------

  /** What would travel if another device asked for this project now, and what stays behind. Runs in the project's queue (so it sees one consistent head), asks git
   *  only through async calls, and stops early when `signal` fires. WHY the snapshot first: files edited a moment ago must be in the copy, and the list of files that were
   *  left out for size (`oversize`) only exists after staging. */
  offer(signal?: AbortSignal): Promise<ProjectOffer> {
    return this.serial(() => this.sgit.readingListsOnce(async () => {
      await this.loadState();
      const snap = await this.endableSnapshot();
      const head = await this.head();
      if (!head) return { head: null, count: 0, files: 0, bytes: 0, historyBytes: 0, dropped: [], oversize: snap.oversize, issues: [] };
      const entries = parseLsTree((await this.sgit.run(['ls-tree', '-r', '-l', '-z', head], { signal })).out);
      const scan = scanTree(entries, { ...this.scanOptions(), keynoteBlobs: await this.keynoteBlobs(entries) });
      const hidden = hiddenCopies(new Map(entries.map((e) => [e.path, e.oid] as const)));
      const dropped = new Set([...scan.dropped, ...hidden]);
      const travelling = entries.filter((e) => !dropped.has(e.path));
      const notes = await this.large.notesOf(head);
      const largeBytes = travelling.reduce((n, e) => n + (notes.get(e.path)?.note.size ?? 0), 0);
      return {
        ...(largeBytes ? { largeBytes } : {}), head, count: await this.hist.count(head), files: travelling.length, bytes: travelling.reduce((n, e) => n + (notes.has(e.path) ? 0 : e.size ?? 0), 0),
        historyBytes: await this.inner.gitDirSizeBytes(this.o.space), dropped: [...dropped], oversize: snap.oversize, issues: scan.issues.slice(0, 20),
      };
    }));
  }

  /** Write one bundle of the WHOLE history (what a device with nothing needs) to `file`. Returns the head it holds and how many commits. The same snapshot-then-cut a normal send does.
   *  `offered`: the head an offer() just saved and checked. While it is still the head, no second snapshot is taken (a dozen program starts on Windows); a change
   *  made since goes out as any later change does. */
  cutWholeBundle(file: string, signal?: AbortSignal, offered?: string): Promise<{ tip: string; count: number }> {
    return this.serial(async () => {
      await this.loadState();
      if (!offered || (await this.head()) !== offered) await this.endableSnapshot();
      const head = await this.head(); if (!head) throw new Error('this project has no history to copy yet');
      await this.sgit.run(['update-ref', `refs/tips/${this.o.selfId}`, head]);
      const count = await this.hist.count(head);
      // WHY no search for look-alike files in a young history: with one or two versions there is almost nothing to share between files, and the search made packing 270 MB of an ordinary project take
      // minutes (measured on 300 MB: 138 s -> 5 s for text, 30 s -> 5 s for random data, the same size on the wire). A long history keeps the search (its versions of one file are close to each other).
      const young = count <= 3 ? ['-c', 'pack.window=0', '-c', 'pack.depth=0'] : [];
      await this.cutting_(file, () => this.sgit.run([...young, 'bundle', 'create', '--quiet', file, `refs/tips/${this.o.selfId}`], { signal, timeoutMs: 6 * 60 * 60 * 1000 }));
      return { tip: head, count };
    });
  }

  /** Files that differ from what the history says. WHY: "copied" must mean the files on disk ARE what the history says (git compares each file's bytes with the stored version). */
  private async dirtyFiles(): Promise<string[]> {
    const all = (await this.sgit.run(['status', '--porcelain', '-z', '--untracked-files=no'], { workTree: this.root })).out.split('\0').filter(Boolean).map((l) => l.slice(3));
    // a large file still on its way differs from its note on purpose
    const out: string[] = [];
    for (const p of all) if (this.state.held?.[p]?.why !== 'arriving' || await this.lstatOrNull(path.join(this.root, p))) out.push(p);
    return out;
  }
  /** Where this folder's history ends and which files differ from it (a copy that was placed just before the app stopped is checked with this). */
  verifyHere(): Promise<{ head: string | null; dirty: string[] }> {
    return this.serial(async () => { await this.loadState(); const head = await this.head(); return { head, dirty: head ? await this.dirtyFiles() : [] }; });
  }

  /** The other half: a whole bundle that was downloaded from `sender` is brought in through the SAME checks an arriving update gets (the carrier repository, the whole-tree scan, the
   *  refusals, secrets kept out of the folder) and written into this folder. `file` is removed. Returns what was brought in and what was refused or held; never throws for a refusal. */
  adoptWholeBundle(sender: string, file: string, tip: string): Promise<{ head: string | null; refused: string | null; dirty: string[] }> {
    return this.serial(() => this.sgit.readingListsOnce(async () => {
      await this.loadState();
      const seen: FilesEvent[] = [];
      const prev = this.o.onEvent; (this.o as { onEvent?: (e: FilesEvent) => void }).onEvent = (e) => { seen.push(e); prev?.(e); };
      try {
        const ok = await this.importBundle(sender, file, tip);
        if (!ok) { const r = seen.find((e) => e.type === 'bundle-rejected'); return { head: null, refused: r && 'why' in r ? r.why : 'the copy could not be read', dirty: [] }; }
        await this.integrateLocked();
      } finally { (this.o as { onEvent?: (e: FilesEvent) => void }).onEvent = prev; }
      const head = await this.head();
      const refused = seen.find((e) => e.type === 'refused' || e.type === 'diverged' || e.type === 'blocked');
      const dirty = head ? await this.dirtyFiles() : [];
      if (this.folderHeld) return { head, refused: 'folders', dirty };
      // WHY no-room by itself: the caller tells the person why the copy failed, and "out of room" must not read as "unsafe files"
      return { head, refused: refused ? (refused.type === 'refused' ? `unsafe: ${refused.issues[0]?.code ?? ''}` : refused.type === 'blocked' && refused.noRoom ? 'no-room' : refused.type) : null, dirty };
    }));
  }

  // ---- the loop --------------------------------------------------------------------------------------------------------------

  /** One round: finish a crashed update, snapshot, import-and-merge what arrived, send. Safe to call as often as you like. */
  pump(): Promise<PumpResult> {
    // WHY only the local work is queued and the wait for acknowledgements is not: see sendBundle. Receiving chunks, approvals and the next pump are
    // never held up by this device's own sends being waited on.
    const round = this.serial(async () => {
      void this.sweepHoldingDaily();   // WHY not awaited: housekeeping must never delay a round
      await this.rootOurs();   // before anything runs git inside the folder: a folder that is gone is named as such, not as a program failure
      await this.loadState();
      await this.recoverLocked();
      await this.lookForSlip();
      await this.leftoverBundles();
      await this.askForMissing();
      const snap = await this.endableSnapshot();
      if (snap.braked) this.noteAttention('large-deletion'); else this.clearAttention('large-deletion');
      // WHY nothing is merged while a file is held back as still being written: an edit that is not in the history yet would look like a change made AFTER the other device's version arrived, and the clash rule
      // (both versions kept) would be lost (found by the same-file test under load). The round after the file settles merges everything; the watcher comes back for it on a timer.
      const merged = this.mayMerge(snap.held, snap.braked) ? await this.integrateLocked(snap.held ? this.heldPaths : undefined) : { updated: false, copies: [] as string[] };
      await this.tidyStore(false);   // WHY after the merge and before sending: an older project's second copy shrinks on its own here
      const head = await this.head();
      // WHY a device with no history yet still says hello to a device that has not heard from it (and answers a tip it was sent): a lost hello must not leave it unserved for ever
      const plan = head ? await this.sendRound(head) : (await this.helloUnheard(), { sent: 0, finish: async () => 0 });
      await this.noteNewer();
      return { snap, merged, head, plan };
    });
    return round.then(async ({ snap, merged, head, plan }) => {
      // WHY not awaited: it may ask another device which projects it has, and no file waits on an answer about the screen
      void this.noteBehind(head).catch((cause) => reportFailure({ what: 'see whether another device is at a different version', cause, where: 'mesh.files', scope: this.o.projectId }));
      const sendFailures = await plan.finish();
      return { unstored: this.keeping.unstored, committed: snap.commit, braked: snap.braked, held: snap.held, oversize: snap.oversize, updated: merged.updated, copies: merged.copies, sent: plan.sent, sendFailures, head };
    }, async (e: unknown) => {
      // ended by a Stop: not a failure. What git was holding when it was ended is cleared; the save is made again once sync is on again
      if (this.halt.signal.aborted) return this.serial(async () => { this.inner.reapStaleLocks(this.o.space, 0); return { braked: undefined, oversize: [], updated: false, copies: [], sent: 0, sendFailures: 0 } as unknown as PumpResult; });
      // WHY here (and not at each caller): the watcher, an arriving message and a test all drive rounds through pump. repairIfDamaged answers true at most once per run, so this cannot loop.
      if (await this.repairIfDamaged(e)) return this.pump();
      throw e;
    });
  }

  /** Bundles that were whole on disk when a crash hit before they were imported are imported now. */
  private async leftoverBundles(): Promise<void> {
    await this.inbox.sweep(this.o.peers());
    for (const l of await this.inbox.leftovers()) {
      const tip = (await this.sgit.run(['bundle', 'list-heads', l.file], { ok: true })).out.split(' ')[0];
      if (HEX32.test(l.sender) && SHA.test(tip)) await this.importBundle(l.sender, l.file, tip);
      else await fs.promises.rm(l.file, { force: true });
    }
  }

  /** Can every commit and file of the history be read? (Used before a repair would replace it.) */
  private async historyReadable(at = 'refs/heads/main'): Promise<'readable' | 'broken' | 'unknown'> {
    const named = await this.sgit.run(['rev-parse', '-q', '--verify', at], { ok: true });
    const h = named.out.trim();
    if (!SHA.test(h)) return named.code === 0 || named.code === 1 || saysBroken(named) ? 'broken' : 'unknown';
    // WHY a time limit, and "unknown" when it runs out (review): this runs inside the project's queue and reads every object of a possibly big history. A check that did not finish proves nothing either way: it neither says "readable, so safe to wait" nor "broken, so replace it"; the caller waits and says so.
    const r = await this.sgit.run(['rev-list', '--objects', '--quiet', h], { ok: true, timeoutMs: 20_000 });
    return r.code === 0 ? 'readable' : saysBroken(r) ? 'broken' : 'unknown';
  }
  /** Reads the contents of everything `commit` reaches. Slow on a big history: only for a repair that is already under way. */
  private async readsWhole(commit: string): Promise<'readable' | 'broken' | 'unknown'> {
    const until = Date.now() + WHOLE_READ_MS;
    const run = async (args: string[], input?: string): Promise<{ out: string; bad: 'broken' | 'unknown' | null }> => {
      const r = await this.sgit.run(args, { ok: true, input, timeoutMs: Math.max(1, until - Date.now()) });
      return { out: r.out, bad: saysBroken(r) || (r.code === 0 && /^(error|fatal):/m.test(r.err)) ? 'broken' : r.code !== 0 ? 'unknown' : null };
    };
    const listed = await run(['rev-list', '--objects', '--no-object-names', commit]);
    if (listed.bad) return listed.bad;
    const sizes = await run(['cat-file', '--batch-check=%(objectname) %(objectsize)'], listed.out);
    if (sizes.bad) return sizes.bad;
    let batch: string[] = []; let held = 0;
    const lines = sizes.out.split('\n').filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const [id, size] = lines[i].split(' ');
      if (size === 'missing') return 'broken';
      batch.push(id); held += Number(size);
      if (held < WHOLE_READ_BATCH && i < lines.length - 1) continue;
      const read = await run(['cat-file', '--batch'], `${batch.join('\n')}\n`);
      if (read.bad) return read.bad;
      batch = []; held = 0;
    }
    return 'readable';
  }
  /** Set once this run has repaired (or tried to): damage that comes back is something a repair does not fix, and it is left for the person to hear about. */
  private repairSpent = false;
  private repairing: Promise<boolean> | null = null;
  /** This object was let go of (sync stopped or restarted): a round it still has running changes nothing about the history. */
  retired = false;
  // A Stop ends the SAVE under way (and the cutting of what is to be sent) instead of sitting it out. WHY only these: they write only this app's hidden history, which an
  // interrupted git leaves whole; an update being written into the person's own files is never cut, only waited for.
  private halt = new AbortController();
  private saving: AbortSignal | undefined;
  endSave(): void { this.halt.abort(); }
  /** A stop that failed: the project saves again. */
  resumeSaving(): void { this.halt = new AbortController(); }
  private async endableSnapshot(): ReturnType<MeshProject['snapshot']> {
    this.saving = this.halt.signal;
    try { const snap = await this.snapshot(); this.halt.signal.throwIfAborted(); return snap; } finally { this.saving = undefined; }
  }
  /** A round or a start failed. If the history itself is damaged, repair it and answer true (try again). The person's files are never touched: everything repaired is inside `.youcoded`. */
  private repairIfDamaged(cause: unknown): Promise<boolean> {
    // WHY shared: a watcher round and a message's round can fail together; the second waits for the one repair
    if (this.repairing) return this.repairing;
    const code = (cause as { syncErrorCode?: string } | null)?.syncErrorCode;
    // WHY excluded: a folder that is gone is not damage, a phone without git cannot look, and a history holding settings this app did not write is refused on purpose (never "repaired" into use)
    if (this.retired || this.halt.signal.aborted || this.repairSpent || cause instanceof ProjectRootGone || cause instanceof CarrierProgramsRefused || code === 'sync-repo-untrusted') return Promise.resolve(false);
    this.repairing = (async () => {
      try {
        if (!(await this.damaged(cause))) return false;
        this.repairSpent = true;
        // (the reason stays in the log: a damage nobody can explain is only found from this)
        this.log(`the hidden history is damaged: repairing it (${String((cause as Error | null)?.message ?? cause).slice(0, 300)})`);
        // (a small repair that git itself fails part way through has not been enough; a check that ran out of time proves nothing)
        const mended = await this.mend().catch((e: unknown) => { if (e instanceof CarrierGitError && e.code !== 124) return false; throw e; });
        if (mended) return true;
        await this.repair();
        return true;
      } catch (e) {
        reportFailure({ what: 'repair a project\'s damaged history', cause: e, where: 'mesh.files', scope: this.o.projectId });
        return false;   // the caller still gets the round's own failure
      }
    })().finally(() => { this.repairing = null; });
    return this.repairing;
  }
  private async damaged(cause: unknown): Promise<boolean> {
    if (await inspectSyncRepo(this.histDir, this.root)) return false;
    // WHY gone is not damaged: Stop moves a history aside while a round is still running, and a new one built here would hide from "same project?" what was removed
    if (this.retired || !(await this.lstatOrNull(this.histDir))) return false;
    if ((cause as { syncErrorCode?: string } | null)?.syncErrorCode === 'repo-corrupt') return true;
    if (saysBroken(await this.sgit.run(['rev-parse', '--git-dir'], { ok: true }))) return true;
    // (an index left empty or garbled, also in a history that has not saved anything yet: every round stops on it)
    if (saysBroken(await this.sgit.run(['ls-files', '-s', '--', 'no-such-file'], { ok: true }))) return true;
    const head = await this.sgit.run(['rev-parse', '-q', '--verify', 'refs/heads/main'], { ok: true });
    // WHY the file is looked for: a project that never saved anything has no branch either, and that is not damage
    if (head.code !== 0) return (head.code === 1 || saysBroken(head)) && !!(await this.lstatOrNull(path.join(this.histDir, 'refs', 'heads', 'main')));
    if ((await this.historyReadable()) === 'broken') return true;
    if (saysBroken(await this.sgit.run(['diff-index', '--cached', '--quiet', head.out.trim()], { ok: true }))) return true;
    // WHY once, and only after git itself failed: reading every file's contents is slow, and a round can keep failing for other reasons
    if (!(cause instanceof CarrierGitError) || cause.code === 124 || this.readChecked) return false;
    this.readChecked = true;
    return (await this.readsWhole(head.out.trim())) === 'broken';
  }
  private readChecked = false;
  /** The person asked to try again: a history that was repaired, or looked sound, earlier in this run is looked at afresh. */
  async tryAgain(): Promise<void> {
    this.repairSpent = false; this.readChecked = false;
    // the person asked: a transfer that was waiting is cut again at the next round
    await this.serial(async () => { for (const [peer, t] of [...this.out]) if (t.stopped) await this.dropTransfer(peer); this.syncStoppedAttention(); });
    await this.rootOurs();
    if (await this.lstatOrNull(path.join(this.histDir, 'HEAD'))) await this.repairIfDamaged(new CarrierGitError(['try-again'], 1, ''));
  }
  /** A device that is on keeps refusing this one's changes: they are not getting across, whatever the last round here said. */
  get notGettingAcross(): boolean { return [...this.stopReported.keys()].some((d) => this.o.online?.(d) ?? true); }
  /** What a power cut leaves (an empty HEAD or branch file, an empty newest object): the branch goes back to the newest place in git's own log of it that can still be read. The folder is untouched, so
   *  whatever was newer than that place is simply saved again. WHY this matters: replacing the history instead brings deleted files back and keeps changed ones twice. */
  private async rewindToLogged(): Promise<void> {
    const headFile = path.join(this.histDir, 'HEAD');
    if (!(await fs.promises.readFile(headFile, 'utf8').catch(() => '' /* benign: as good as empty */)).startsWith('ref: ')) await writeFileDurable(headFile, Buffer.from('ref: refs/heads/main\n'), 0o600, true);
    if ((await this.historyReadable()) !== 'broken') return;
    // (git does not flush this log to the disk, so its last lines can be missing: an older place is as safe, only more is saved again)
    const log = await fs.promises.readFile(path.join(this.histDir, 'logs', 'refs', 'heads', 'main'), 'utf8').catch(() => '' /* benign: no log: nothing to go back to */);
    // (the last head this device sent out is a second place, for when the log is gone too)
    const sent = (await this.sgit.run(['rev-parse', '-q', '--verify', `refs/tips/${this.o.selfId}`], { ok: true })).out.trim();
    const ids = [...new Set([...log.split('\n').map((l) => l.split(' ')[1]).reverse(), sent].filter((id) => SHA.test(id ?? '')))];
    for (const id of ids.slice(0, LOG_PLACES_TRIED)) {
      if ((await this.historyReadable(id)) !== 'readable') continue;
      // WHY one rename, never remove-then-write: a missing branch reads as "never saved" and starts a new history for good
      // WHY written beside refs/ first: a temporary file left empty inside refs/ by a power cut makes git refuse every update from other devices
      const next = path.join(this.histDir, 'main.rewind');
      await writeFileDurable(next, Buffer.from(`${id}\n`), 0o600, true);
      await fs.promises.rename(next, path.join(this.histDir, 'refs', 'heads', 'main'));
      this.log(`the history goes back to ${id.slice(0, 8)}, the newest place in it that can be read`);
      return;
    }
  }
  /** The small repair, tried first: empty object files and a garbled index are rebuilt from the folder; the history itself is kept. False: not enough, the history has to be replaced. */
  private mend(): Promise<boolean> {
    return this.serial(async () => {
      await this.storeIdle();
      deleteZeroByteObjects(this.histDir);
      // WHY the index goes: it names objects that may just have been removed, and without it the next round reads every file again and stores what is missing
      await fs.promises.rm(path.join(this.histDir, 'index'), { force: true });
      this.resetCaches();
      await this.rewindToLogged();
      const head = await this.sgit.run(['rev-parse', '-q', '--verify', 'refs/heads/main'], { ok: true });
      // WHY only 'broken' goes on to replacing the history: a check that ran out of time proves nothing
      if (head.code !== 0 || (await this.historyReadable()) === 'broken') return false;
      // WHY every file's contents are read here, and only here: a list of versions can be whole while what they hold is garbled, and a history kept like that fails every round from then on
      // WHY what was agreed must still be in it: gone back past that, the next save would treat deletions as never made; joining the other device's history keeps them
      if ((await this.readsWhole(head.out.trim())) === 'broken' || !(await this.holdsAgreed(head.out.trim()))) return false;
      await this.loadState();
      await this.sgit.run(['read-tree', head.out.trim()]);
      // WHY after read-tree: a new index forgets which tracked files are deliberately not written here; without this the next save would record them as deleted
      await this.syncView(null, head.out.trim());
      return true;
    });
  }
  /** GitTransport's repair. WHY the rejoin: its second tier moves a broken history aside (kept beside it) and starts an EMPTY one, whose first snapshot
   *  is a new root that shares nothing with the other devices ("diverged"). Joined with no common base nothing is deleted or replaced anywhere; the
   *  folder is untouched. Loud: the list of problems says so until the histories are joined again. */
  repair(): Promise<RepairOutcome | void> {
    return this.serial(async () => {
      // WHY a running gathering of packs finishes first: a repair replaces the history's store
      await this.storeIdle();
      return this.replaceHistory();
    });
  }
  private async replaceHistory(): Promise<RepairOutcome | void> {
      const r = await this.inner.repair(this.o.space);
      this.resetCaches();
      await this.loadState();
      // (a second repair before any device was heard from again has forgotten them: the lists, or the unfinished rejoin, still say the project is shared)
      if (!(await this.head()) && (this.state.rejoin || Object.keys(this.state.peerHeads).length > 0 || (await this.agreed.peers()).length > 0)) {
        await this.rejoinNow();
        reportFailure({ what: 'repair a project\'s history (it was rebuilt from the files and is joined with the other devices again)', cause: new Error('history-rebuilt'), where: 'mesh.files', scope: this.o.projectId });
      }
      return r;
  }
  /** A history that has slipped back (a power cut, an old copy put back into the hidden folder) reads fine and fails nothing: its next save would write every file deleted since back into the
   *  folder. It no longer holds what another device was seen to share with it, so it is replaced and joined again. Asked once a start: nothing else moves a history backwards. */
  private async lookForSlip(): Promise<void> {
    if (this.slipLooked) return;
    const head = await this.head();
    if (head && !(await this.holdsAgreed(head))) {
      this.log('the hidden history is older than what was shared with another device: it is joined again');
      await this.storeIdle();
      await this.replaceHistory();
    }
    this.slipLooked = true;
  }
  private slipLooked = false;

  /** Forget remembered answers (after the hidden history was repaired). */
  resetCaches(): void { this.hist.reset(); this.agreedAt.clear(); this.scanCache.clear(); this.ownScan.clear(); this.emptyTreeMade = false; this.storeSig = ''; }
}

