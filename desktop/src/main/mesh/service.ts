// MeshService: starts the device layer (key store, roster log, relay client, link, pairing) and exposes the operations
// a screen or the test rig drives. Constructed ONLY by boot-hook.ts after config.ts said "on"; nothing here runs, creates
// a file or opens a socket otherwise.
//
// WHAT "IN A SET" MEANS: this device has keys, a set id, at least one set secret AND a non-empty roster log. Until then
// it only holds its identity (made on first enable) and waits for createSet() or a pairing.
//
// CHATS: in test mode with the replicator flag the service also runs the chat store, the replicator and (given `chatRoots`) the chat feed that copies the app's real chat files
// into the store (chat-feed.ts), and exposes the read path (`chats()`, `chatLines()`; chat-read.ts). No screen uses it yet.
// WHAT IS NOT HERE (later parts, listed so nobody assumes): switching the chat copying on outside test mode (it needs a relay address there first), who MAY add or
// remove whom (today ANY member may remove ANY other, the first device included: a deliberate reading of "all devices are equal" that the
// product owner still has to confirm; pinned by a test), and a durable outbox for frames (the roster needs none: see below).
//
// CONVERGENCE (second-round review). The roster is a pure function of the set of signed entries a device holds (crypto/roster.ts) and the
// shared secret follows it (crypto/generation.ts); every decision about entries and secrets lives in device-core.ts, which the convergence
// fuzz (tests/mesh/convergence-fuzz.test.ts) drives unchanged. This file only connects it to files, the relay and the screen.
//  * A device's roster entries are durable in roster.log the moment they are made. Nothing else has to survive a crash: the heads every device
//    repeats let any member that holds an entry another lacks send it, and entries that arrive before what they rest on are parked and asked for.
//  * A REMOVAL: the signed `remove` entry is written to the log, queued for the relay (relay-sync.json) and published. The next shared secret is
//    made by whoever's turn it is (members ranked by id, the next rank takes over after genTakeoverMs without one), sealed to every member and
//    sent in a bundle; any holder re-seals the same secret to a member that lacks it. removeDevice() answers 'done' when the relay accepted the
//    entry AND this device holds the new secret; otherwise 'pending' and it finishes in the background. Until a secret for the removals this
//    device knows of is held, nothing new is sealed (notes wait), so a removed device never reads anything sent after the removal is known.
//  * A device that sees itself removed goes quiet (no secrets, no hello, no notes) but keeps reading and asking: the removal may be voided.
//  * PAIRING (host): the relay is told first, the log written second, so a refusal leaves the host untouched. The new device signs a first entry
//    of its own when it joins; until then it is "pending" (status().pendingDevices). NOTHING removes a pending device by itself (the old 15-minute
//    rollback removed good devices, review N8).
//  * RECEIVING a generation bundle: see device-core.ts acceptBundle.
// PAIRING OVER THE RELAY. openPairingViaRelay() / joinWithCode() run the pairing exchange through the relay's meeting point
// (meeting-client.ts). The older openPairing() / joinStart() / hostPairingMessage() / joinMessage() surface stays as the DIRECT
// test carrier (unit tests and the rig's hostile-pipe case move the bytes themselves).
// ROSTER CHANGES AT THE RELAY are signed statements (putAtRelay), not plain add/remove messages.
import { derivedId, versionName, writeResumedChat } from './version-resume';
import { doneFlag, doneLines, stillListed } from './version-done';
import { StoreError } from './store/errors';
import { holdsSame } from './side-files/place';
import path from 'path';
import { toHex } from './crypto/bytes';
import { initAdapterState } from './store/adapter';
import { defaultChainSeeds } from './store/chain';
import { legacySetIds, readFeedBase, writeFeedBase, type SwitchStep } from './join-sets';
import { type HoldingCounts } from './crypto/pairing';
import { type Discovery } from './direct/discovery';
import { FrameReject, Link, type Carrier, type LinkFrame } from './link';
import { ChatFeed, type ChatRoot, type FeedStatus } from './chat-feed';
import { listChats, readChatLines, type ChatRow, needsContinue, NEVER_USED_FLAG } from './chat-read';
import { isHelperHeader } from './side-files/helper-header';
import { SideFiles, type SideChat, type SideResult } from './side-files/sync';
import { recordedPick } from './record-model';
import { defaultProjectFolder, findChatFile, splitChatId, placeTranscript } from './transcript-place';
import { oldChatsBytes } from './old-chats-size';
import { GROUP_NEW_CHAT, NewChats, isNewChatKind, type NewChatRecord } from './new-chat';
import { startNewHere } from './move-follow';
import { ChatMover, GROUP_MOVE, isMoveKind, type MoveOutcome, type MoveRefusal, type MoveTargetPort, type MoveWish, type PortAnswer, type FreshChat } from './move-chat';
import { HandOver, ensureRunning, withOnDemandStart, type Asker, type StartAnswer } from './move-follow';
import { randomBytes } from 'crypto';
import { Presses } from './presses';
import type { CopyStep } from './move-chat';
import { talkOnlyNote, FILES_BACK_NOTE } from './talk-only-words';
import { ChatProviderRecordDamaged, ChatProviderRecords } from './chat-provider-record';
import { moveHost, type StartRefusal } from './move-bridge';
import type { MissingToStart } from '../../shared/mesh-devices-types';
import { activeMeshUi } from './active';
import { stillPaired, WatchOpens } from './open-watch';
import { ControlLog, CONTROL_KINDS } from './control';
import { containedIn } from './entry-copy';
import { askEverything, pickCarried } from './carried-mode';
import { carryWaiting } from './waiting-words';
import { cleanedSetting, tokensOf, UNREADABLE } from './control/settings';
import { isRecordKey, fieldFits, SETTING_FIELDS, SET_PREFS_KEY, type SettingValue } from './control/settings';
import { HostChange } from './host-change';
import { becomeHost, type BecomeHostResult, type BesideInfo } from './become-host';
import { ChatFiles } from './chat-files';
import { finishedThroughOf, messageLinesOf, queuedPromptsInStore } from './store/file-messages';
import { foldedChats } from './chat-fold';
import { realFs, type Fs } from './store/fsio';
import { descendsFrom } from './transcript-place';
import { importSinkFromReplicator, mineByChatFromReplicator } from './switchover/import';
import type { ImportSink, ImportOptions } from './switchover/import';
import { firstMessageName } from './first-message';
import { realClock, type Clock } from './replicator/ctx';
import { MeshKeyStore, type SecretSealer } from './keystore';
import { RosterStore } from './roster-store';
import fs, { existsSync, renameSync } from 'fs';
import { analyseLine, replyEndStep, type ReplyState } from './store/classify';
import { ensureDir, readFileIfExists, writeFileDurable } from './fs-durable';
import { Eraser, eraseFlag } from './version-erase';
import type { MoveHostApp } from './move-bridge';
import type { ChatStore } from './store';
import { listSide } from './side-files/list';
import { freeBytesNear } from './files/fetch-place';
import { isDiskFull } from './store/storeutil';
import { noRoomWords } from '../../renderer/utils/notice-words';
import { signWith, verifySig } from './crypto/identity';
import { KIND_WHERE } from './direct/where';
import { GROUP_ROSTER, GROUP_TEST_NOTE } from './wire';
import { reportFailure } from '../report-failure';
import { dropTurns } from '../chatsearch-index/index-store';
import { MeshFilesTransport } from './files/transport';
import { setCarrierPrograms } from './files/git-run';
import { FETCH_KINDS, GROUP_FETCH } from './files/fetch-wire';
import { type FetchEvent, type FetchFacts, type FetchFailure } from './files/fetcher';
import { isNewerEntry } from './control/entries';
import { loadKept, saveKept } from './kept-file';
import type { SendHold } from '../../shared/mesh-devices-types';
import { startWatching, GROUP_WATCH } from './watch';
import type { SessionProxy } from './watch/proxy';
import { makeHostPort } from './watch/host-port';
import { SendLedger, withSendLedger } from './watch/send-ledger';
import { meshHost, meshWatcher, onHostMeta, registerChatAliases, onHostStatus, onSessionPublish, onTranscriptStart } from './watch/app-bridge';
import { SLOW_LINK_MS } from './watch/times';
import { kindOfChatId, type MeshChatKind, byKind, helpersSitAmongChats } from '../../shared/mesh-chat-kind';
import { MeshProjects } from './service-projects';
import { MeshDevices } from './service-devices';
export type { RemovalOutcome, InboxItem, DeviceNotice, MeshStatus } from './service-devices';
export { MAX_RENAME_CHARS, NoRelayConfiguredError } from './service-devices';

type MeshLog = (event: string, fields?: Record<string, string | number | boolean>) => void;
/** A chat file written this recently may belong to a program the app did not start. WHY measured on the machine's clock: it is compared with a file's own time. */
const FILE_QUIET_MS = 5 * 60_000;
export interface MeshServiceOptions {
  /** This device's home folder (boot-hook.ts passes it: the mesh code itself never asks the system for it, tests/mesh/home-guard.test.ts). Needed by "copy this chat's project" to place a copy; without it that is off. */
  homeFolder?: string;
  /** Moves a file to the system trash (boot-hook.ts passes Electron's `shell.trashItem`; the headless build has its own). Files other devices delete here go through it; without it they go to the project's holding place. */
  trashItem?: (absPath: string) => Promise<void>;
  /** The folders the older GitHub-based sync manages (boot-hook.ts passes them). A folder in it is never shared by the mesh: the two systems must not both run over one project. */
  syncSpacesRoots?: () => string[] | Promise<string[]>;
  /** Is the older sync syncing two ways right now? Absent: assumed yes (a folder with its history is never taken over). */
  oldSyncTwoWay?: () => boolean | Promise<boolean>;
  /** The project folders the older sync lists: `on` = shown as synced, `off` = the person stopped or removed them. Read after the switch to carry the same choice on here. */
  syncedProjects?: () => Promise<{ on: string[]; off: string[]; all?: string[]; unsure?: boolean; /** folders whose own record cannot be read */ damaged?: string[] }>;
  /** Test seam: timings of the folder watch that starts a round after a local save (defaults: 1 s quiet, 4 s ceiling). */
  projectWatch?: { debounceMs?: number; maxWaitMs?: number; budget?: number; pollMs?: number };
  userData: string;
  sealer: SecretSealer;
  /** test seam: a kill at a named step of deleting a version */
  eraseStep?: (name: string) => void;
  /** test seam: the app's sessions, as deleting a version sees them */
  sessions?: Pick<MoveHostApp, 'hasSession' | 'replyRunning' | 'messageWaiting' | 'endSession' | 'dropUnsent' | 'watchedWaiting' | 'takeInWaiting' | 'needsUpdate'>;
  /** How long a chat file the app has no session for must have been left alone before a deletion may remove it (tests: 0). */
  fileQuietMs?: number;
  /** Where the older sync keeps its copies of chats, and the chat search index. Absent: there are none (tests). */
  transcriptCopies?: () => Promise<string | null>;
  searchDir?: string;
  testMode: boolean;
  /** `ws://host:port` of the relay, or undefined: no relay, no network. */
  relayUrl?: string;
  deviceName: string;
  platform: string;
  log: MeshLog;
  now?: () => number;
  /** Relay timing, shrunk by the rig (design 5.2: "the rig must be able to shrink" timers). */
  relayBaseDelayMs?: number;
  /** Each rank in the member order waits this much longer before making the next shared secret itself (default 15 s). */
  genTakeoverMs?: number;
  /** How often this device repeats its roster heads so a dropped frame heals (default 30 s). */
  headsEveryMs?: number;
  /** removeDevice() waits this long for the relay before answering 'pending' (default 10 s). */
  removeWaitMs?: number;
  /** First retry delay for the relay queue (doubles up to 30 s; default 2 s). */
  relayRetryMs?: number;
  /** Start the chat replicator (and so create `<mesh>/store` and `<mesh>/replicator`). TEST MODE ONLY and OFF by default: until adapters exist nothing in a real run may create those folders (plan section 9). */
  replicator?: boolean;
  /** The chat folders to copy into the store (Claude Code's `projects` folder and YouCoded's own `sessions` folder). Used only when the replicator runs; omitted: no chat file is read. */
  chatRoots?: ChatRoot[];
  /** TEST SEAM: a ready-made connection in place of the relay client (the in-memory relay of the test world). With it no relay URL is needed. Never set by the app. */
  carrier?: Carrier;
  /** TEST SEAM: one clock for every timer of the link, the replicator, the chat feed and this service's own repeat timers (default: the real one). Also supplies `now` when none is given. */
  clock?: Clock;
  /** A device with the Mesh on that is not paired with anything works as its own set of one (design 4.3 A, step 1): keys and a one-device roster are made at start, its chats go into the store, are listed and hosted by
   *  itself, so pairing later is an ordinary join and nothing is lost or listed twice. TEST MODE with the replicator only (same fence as the store); default OFF. */
  setOfOne?: boolean;
  /** TEST SEAM: the door the app's own chat files are written through when a chat is placed for "Continue here" (a fault-injecting one for crash tests). Never set by the app. */
  chatFs?: Fs;
  /** TEST SEAM: the room free near a path. Default: the real statfs. */
  freeBytes?: (near: string) => Promise<number>;
  /** TEST SEAM: is a session of this chat open on this device? Default: the app's own answer (`meshHost().sessionIdForChat`). A transcript file is never replaced while it is. */
  chatInUse?: (chat: string) => boolean;
  /** Called after this device took a chat over and the chat's transcript is in the app's folder, ready for the app's own runtime to resume (data only: a screen or the app's session starter listens). Never given chat text. */
  onHostReady?: (c: { chat: string; file: string; lines: number; version: string; outcome: BecomeHostResult['outcome']; /** set when the transcript was put BESIDE an older file under this fresh session id: the app resumes that session, the older file is untouched */ beside?: BesideInfo }) => void;
  /** Chat feed: the slow safety scan (default 30 s) and whether folder watchers run (default yes). */
  feedScanMs?: number;
  feedWatch?: boolean;
  /** Test seam: when two files of one chat are too big to compare line by line (bytes / lines), both are kept as copies. */
  feedCompareMaxBytes?: number; feedCompareMaxLines?: number;
  /** TEST SEAM: the file system the chat store uses (a fault-injecting one for crash sweeps). Never set by the app. */
  storeFs?: import('./store/fsio').Fs;
  /** TEST SEAM: is this project folder on this device? Default: it exists as a folder. (A test world shares ONE disk between its pretend devices, so it names which devices "have" a project.) Never set by the app. */
  projectIsHere?: (folder: string) => Promise<boolean>;
  /** TEST SEAM: how long the first ask of a fetch ahead of a move waits. A test world's disk is far slower than its clock. Never set by the app. */
  sideFirstAnswerMs?: number;
  /** Put a folder on this device's project list if it is not there (nothing syncs unlisted). Returns how to take it off again when this call added it. Throws if the list cannot be written. */
  listProject?: (folder: string) => Promise<(() => void) | null>;
  /** The folders on this device's project list. */
  listedFolders?: () => string[];
  /** When the person last used a folder (ms), for the project list on their other devices. */
  folderUsedAt?: (folder: string) => number | undefined;
  /** The file and chat numbers on a folder's row, to tell the other devices. */
  folderCounts?: (folder: string) => Promise<{ files: number; more?: true; chats: number } | undefined>;
  /** The app version a watching device announces to a host (the version fallback of design 5.5). */
  appVersion?: string;
  /** Project files over the mesh (mesh/files). Passed ONLY by boot-hook.ts in test mode; it also needs `env.YOUCODED_MESH_FILES === '1'` and the replicator flag, so nothing exists otherwise. */
  files?: { env: NodeJS.ProcessEnv };
  /** Can this device start a separate program (git)? Default true. False on an iPhone: boot-hook.ts passes the host's answer. Project files and project copies are history-based (git), so with false they are
   *  not started and the reason is logged as `files-off` / `cannot-run-programs`; chats and the device list are unaffected. */
  canRunPrograms?: boolean;
  /** Tells this service when the network may have changed (the computer woke from sleep). boot-hook.ts passes the app's power monitor; returns the way to stop listening. Used only while the same-wifi path runs. */
  networkEvents?: (cb: () => void) => () => void;
  /** SUPER-HOST ROLE (design 2.5 / 5.10), default OFF. This device is one of the owner's always-on computers: it keeps EVERY chat of the set (as every device does; no device lets a chat's lines go), follows every group and serves catch-up to the others while they sleep. It is an ordinary roster device, not a fork:
   *  the flag changes only (1) start() REFUSES when the chat store is not running, so a "keeper" can never quietly hold nothing, and (2) status().keeper says so. */
  keeper?: boolean;
  /** The super-host path over the relay (keeper-path.ts): offer frames to and from a keeper over the live lane. Default OFF; a keeper always speaks it. Both ends must speak it for it to be used; otherwise the relay is used as before. */
  keeperPath?: boolean;
  /** Super-host phase 2: told whenever THIS device starts or stops holding the role (by the person's choice, or because a newer statement moved it away), so the app can keep the setting in its own small file
   *  (boot-hook.ts writes `<userData>/super-host.json` next to `mesh-switch.json`) and pass it back as `keeper` at the next start. */
  /** The typed (screenless) super-host: a taken folder name is stepped beside with a number, because nobody can be asked there. */
  copyBesideExisting?: boolean;
  /** This computer will not bring the super-host back after a restart. */
  restartRefused?: () => Promise<boolean>;
  onSuperHostChange?: (on: boolean) => void | Promise<void>;
  /** Holding automation grace times (holding-policy.ts); defaults 20 s each. The rig shrinks them. */
  holdingGraceMs?: number;
  /** Two device sets joining (join-sets.ts): what this device holds, shown on both screens ("212 chats, 4 projects"). Omitted: chats are counted from the store when it runs, projects are unknown. */
  holdings?: () => Promise<HoldingCounts>;
  /** TEST SEAM: how long a device that holds a believed (checked-statement) removal waits between asks of the relay (default 5 minutes). */
  removedRetryMs?: number;
  /** Called after every change to this device's roster has been worked through . */
  onRosterChange?: () => void;
  /** Called when the control log says a chat's host or duties may have changed (a chat moved, taken over): the app tells its open windows so a Resume list or device chip redraws. */
  onChatsChange?: () => void;
  /** Called when another member device of the set connects to or leaves the relay: the app tells its open windows so "online" and "offline" redraw. */
  onPresenceChange?: () => void;
  /** TEST SEAM: called before each durable step of a set switch; a test throws to play a kill between two steps. Never set by the app. */
  joinCrash?: (step: SwitchStep) => void;
  /** How often this device looks at who is on (ms). Default five minutes; tests shorten it. */
  presenceEveryMs?: number;
  /** How long a set of one that asked for the relay waits, with no pairing under way, before it closes the connection again (default 30 s; a rig shrinks it). */
  relayIdleMs?: number;
  /** The same-wifi direct path (mesh/direct). Passed ONLY by boot-hook.ts in test mode; the fence inside startDirect() still needs `env.YOUCODED_MESH_DIRECT === '1'`, so nothing opens a socket otherwise. */
  direct?: { env: NodeJS.ProcessEnv; /** TESTS ONLY: allow 127.x */ allowLoopback?: boolean; port?: number; discovery?: Discovery | null; bindHosts?: string[]; /** TESTS ONLY: false = never tell the others where this one listens */ tell?: boolean };
}
/** One thing that happened to the set that this device did not do itself (see MeshService.deviceNotices). `key` is what acknowledging names; `by` is the signer's device id. */
/** The control-log flag that says an open of a chat was closed by the person: `closed:<open token>`. */
/** How long this device waits for lines or an entry another device has just sent. */
const HELD_WAIT_MS = 8_000;
const NEWS_STEP_MS = 250;
/** How long a moved chat's start waits for files that did not come beforehand. The screen waits longer than this plus the fetch before it (continue-wait.ts). */
/** How long one answer waits for them before saying "not yet": inside the time the asking device listens (move-chat.ts). */
const SIDE_FILES_ANSWER_MS = 30_000;
/** A question keeps waiting for a device that sent us data this recently: nothing is heard while one big piece is on its way, and on a slow link that takes this long. */
const SENDING_MS = 30_000;
/** Keep-alives, questions and answers are small; a piece of a copy is at least 31 KiB (bulk-pace.ts). */
/** How often an arriving chat is looked at for its tab. */
const TAB_STEP_MS = 100;
const DATA_BYTES = 8 * 1024;
const carriesData = (v: unknown): boolean => (typeof v === 'string' || v instanceof Uint8Array ? v.length >= DATA_BYTES : !!v && typeof v === 'object' && Object.values(v instanceof Map ? Object.fromEntries(v) : v).some(carriesData));
const SIDE_AHEAD_LIMIT_MS = 4 * 60_000;
const SIDE_AHEAD_KEPT_MS = 2 * 60_000;
/** After a hand-over whose files were asked for beforehand: only what changed since. WHY short: the chat is here now, and a long wait could end with it moved and never started. */
const SIDE_CATCH_UP_MS = 10_000;
/** The first answer of a fetch ahead of a move: sooner, because the screen's Cancel works only once it says the chat is still arriving. */
const SIDE_FIRST_ANSWER_MS = 5_000;
// Before an existing chat's program starts: how long to wait for the relay to answer at all, and then to read what it holds.
const START_ANSWER_MS = 3_000;
const START_CATCH_UP_MS = 15_000;
const SIDE_AHEAD_TRIES = 3;
/** A press that asks again within this of its last "still arriving" is the same press (continue-wait.ts asks every 2 s). */
/** Failures that asking again can mend. The others (above all: the other device is missing a file itself) would only keep the move waiting. */
const SIDE_PASSING: ReadonlySet<string> = new Set(['offline', 'no-answer', 'cut', 'verify-failed', 'busy', 'cancelled', 'error']);
const CLOSED_PREFIX = 'closed:';
/** The running computer's verdict that a close ended the chat. */
const ENDED_PREFIX = 'ended:';
/** `closed:<open>`, or from a view `closed:<open>:<messages it had seen>:<its device>`. */
interface CloseMark { open: string; said?: number; by?: string }
function closeMark(name: string): CloseMark {
  const [open, said, by] = name.slice(CLOSED_PREFIX.length).split(':');
  return said === undefined ? { open } : { open, said: Number(said), by };
}
const UNTOUCHED_LOOK_MS = 5_000;

/** A pairing was asked for while no relay address is set (a typed error, so callers never match on its words). */
/** The failures a service that is finishing for good is expected to see (a store or link that was closed under it): not the others, which stay reported. */
export const endOfService = (cause: unknown): boolean => /\b(closed|stopped|not connected)\b/i.test(cause instanceof Error ? cause.message : String(cause ?? ''));
/** The newest `custom-title` (Claude Code's /rename) in a chat file, read from its last 256 KiB; null when there is none. Read-only, never throws (a missing or unreadable file is "none"). */
async function lastCustomTitle(file: string): Promise<string | null> {
  let h: fs.promises.FileHandle | null = null;
  try {
    h = await fs.promises.open(file, 'r'); const size = (await h.stat()).size; const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len); await h.read(buf, 0, len, size - len);
    let found: string | null = null;
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.includes('"custom-title"')) continue;
      try { const o = JSON.parse(line) as { type?: string; customTitle?: unknown }; if (o.type === 'custom-title' && typeof o.customTitle === 'string' && o.customTitle.trim()) found = o.customTitle; } catch { /* benign: a cut first line of the window or a damaged line is skipped */ }
    }
    return found;
  } catch { /* benign: the file is gone or unreadable: no custom title to report */ return null; } finally { await h?.close().catch(() => undefined); }
}

/** The answer to a copy question one device asks another. */
export type RemoteCopy = { ok: true; facts?: FetchFacts; job?: string; event?: FetchEvent & { chat: string | null } } | { ok: false; failure: FetchFailure };
/** Room left over after a chat that moves in: the store's new lines, journals, what the estimate misses. */
const ROOM_SPARE = 64 * 1024 * 1024;

export class MeshService {
  readonly dir: string;
  readonly keys: MeshKeyStore;
  readonly roster: RosterStore;
  link: Link | null = null;
  readonly clock: Clock;
  /** Watching chats across devices (mesh/watch): the host router and the watcher's proxies. Created with the replicator, same fence. */
  #watching: ReturnType<typeof startWatching> | null = null;
  #unsubPublish: (() => void) | null = null;
  #unsubTranscript: (() => void) | null = null;
  #unsubStatus: (() => void) | null = null;
  /** chat id -> the id of the claim that makes THIS device the chat's host (null: not the host). Kept from the control log so the router can ask synchronously. */
  readonly #hostEntries = new Map<string, string | null>();
  stopped = false;
  #watchOpens: WatchOpens | null = null;
  /** Set ONLY by stop() (never by a live restart, a quiesce or a set switch, which also set #stopped for a moment): this service is finished for good. */
  closedForGood = false;
  /** Chats whose summary was owed while the live parts were being restarted: written again once the restart is up. */
  #summaryOwed = new Set<string>();
  /** A set switch is committing: nothing may write the old set's secrets into the key file any more. */
  switching = false;
  /** stop() was called: nothing scheduled earlier may run any more. */
  halted = false;
  /** The replicator and its store: both are created only by `startReplicator`, only in test mode with its own flag. */
  #rep: import('./replicator').Replicator | null = null;
  #repStore: import('./store').ChatStore | null = null;
  #feed: ChatFeed | null = null;
  /** The control log (claim, summary, renamed, ...): who hosts a chat and what it is called. Created with the replicator, same fence. */
  #ctl: ControlLog | null = null;
  /** The personal records log (tags, projects): its own log beside #ctl, see control-log.ts `scope` and settings.ts. */
  #records: ControlLog | null = null;
  readonly #recordListeners = new Set<(key: string) => void>();
  readonly #logStartListeners = new Set<() => void>();
  /** The host-change actions and duties (takeover, release, delete, restore); created with the control log. */
  #hostChange: HostChange | null = null;
  /** "Continue here" data step (become-host.ts): one at a time, the last answer per chat, the chats that wait for lines to arrive, and the takeover each chat was last settled for. */
  #hostChain: Promise<unknown> = Promise.resolve();
  readonly #hostResult = new Map<string, BecomeHostResult>();
  readonly #hostWaiting = new Set<string>();
  readonly #hostSettled = new Map<string, string>();
  /** Settles when every chat's pending placement was looked at at start (the chat feed waits for it; see startReplicator). */
  #recovery: Promise<void> = Promise.resolve();
  /** Chats whose file on this device has a fresh session id (placed BESIDE an older file): chat -> file, and file -> chat. Loaded from `<mesh>/placed` before the feed starts. */
  readonly #chatFile = new ChatFiles();
  #unregAliases: (() => void) | null = null;
  /** Chats this device has just stopped hosting whose own session has not been ended yet: their placed file still stands for the chat until the hand-over has ended it. */
  /** Chats this device's log says another device runs, or that need "Continue here" first: a session of one open here takes no message, however it was started. */
  readonly #shut = new Set<string>();
  /** Chats placed here in a NEW file while a session had them open: that session writes a file nothing reads, so it asks first (and is then restarted). */
  readonly #oldSession = new Map<string, string | null>();
  private markOld(chat: string): void { const app = meshHost(); const s = app?.sessionIdForChat(chat); this.#oldSession.set(chat, (s ? app!.instanceOf?.(s) : null) ?? null); }
  /** WHY the open is compared: a program started since the mark was made runs on the placed file, so nothing is held or asked while it comes up. */
  private isOld(chat: string): boolean {
    if (!this.#oldSession.has(chat)) return false;
    const was = this.#oldSession.get(chat); const app = meshHost(); const s = app?.sessionIdForChat(chat); const now = s ? app!.instanceOf?.(s) : null;
    // (while lines still wait to be placed, a new open resumed the old file too)
    if (!was || !now || was === now || this.#hostWaiting.has(chat)) return true;
    this.#oldSession.delete(chat);
    return false;
  }
  /** Chats whose copy could not be written for lack of room here -> the bytes that were free. */
  readonly #noRoom = new Map<string, number>();
  noRoomFor(chat: string): number | undefined { return this.#noRoom.get(chat); }
  private async noteNoRoom(chat: string, cause: unknown): Promise<void> { if (isDiskFull(cause)) this.#noRoom.set(chat, (await this.freeNear(chat)) ?? NaN); }
  private freeNear(chat: string): Promise<number | null> {
    const root = this.o.chatRoots?.find((r) => r.runtime === kindOfChatId(chat))?.dir ?? this.dir;
    return (this.o.freeBytes ?? freeBytesNear)(root).then((n) => (Number.isFinite(n) ? n : null), () => null /* benign: unreadable: never a reason to refuse */);
  }
  /** The bytes free here when they are too few for a chat of this size to move in; null when there is room or it cannot be told. */
  private async tooLittleRoom(chat: string, size: MoveWish['size']): Promise<number | null> {
    if (!size) return null;
    const free = await this.freeNear(chat);
    if (free === null) return null;
    const held = (await this.#side?.mirrorBytes(chat)) ?? 0;
    return free < size.chat + Math.max(0, size.side - held) + ROOM_SPARE ? free : null;
  }
  private async weigh(chat: string): Promise<MoveWish['size'] | null> {
    try {
      const file = this.#chatFile.fileFor(chat) ?? (await findChatFile(this.o.chatFs ?? realFs, this.o.chatRoots ?? [], chat));
      if (!file) return null;
      const side = [...(await listSide({ chat, roots: this.o.chatRoots ?? [], file })).list.values()].reduce((n, f) => n + f.size, 0);
      return { chat: (await fs.promises.stat(file)).size, side: side + ((await this.#side?.mirrorBytes(chat, 'att')) ?? 0) };
    } catch { return null; /* benign: an unknown size never blocks a move */ }
  }
  readonly #pressed = new Set<string>();
  readonly #endOwed = new Set<string>();   // chats this device stopped hosting whose session it has not yet been told to end (noteHostRow)
  readonly #movedAway = new Set<string>();
  /** Does the control log say the chat runs on THIS device (or is it being handed away right now)? */
  private runsHere(chat: string): boolean { return !!this.#hostEntries.get(chat) || this.#movedAway.has(chat); }
  /** Close marks (`chat|open`) already acted on in this run. */
  readonly #marksHandled = new Set<string>();
  /** Per chat, the latest close read from the control log. */
  readonly #closeRead = new Map<string, number>();
  /** Close mark (`chat|mark`) -> the presses that existed when this computer first saw it. */
  readonly #pressesAtClose = new Map<string, string[]>();
  /** Local sessions whose chat has already been checked for a leftover watch tab (one look per session, not per event). */
  readonly #adopted = new Set<string>();
  /** The number of finished replies this device has already summarised, per chat (see `summaryIfHost`). */
  readonly #summarizedReplies = new Map<string, number>();
  /** Chats holding an entry a newer build wrote that this one must not act on (control/entries.ts isNewerEntry). Read again from the log at every start, so an update applies it by itself. */
  readonly #newer = new Set<string>();
  chatNeedsUpdate(chat: string): boolean { return this.#newer.has(chat); }
  /** The same answer read from the log itself, for the gates that may be asked before the log's first pass has run. */
  async needsUpdate(chat: string): Promise<boolean> { if (!this.#newer.has(chat)) await this.readEntries(chat); return this.#newer.has(chat); }
  /** "Run it there" (move-chat.ts): asks another device to take a chat over, and serves the same request from them. Null while watching is not running. */
  #mover: ChatMover | null = null;
  /** What this device does when a chat it ran has moved to another device (move-follow.ts). */
  #handOver: HandOver | null = null;
  /** Chats this device's own window is moving away itself right now (its window ends them, not the hand-over). */
  readonly #owedTabs = new Map<string, { windowId: number | null; sessionId: string }>();
  readonly #initiated = new Map<string, string>();   // chat -> the device this window is moving it to
  /** The provider each assistant chat runs on, kept in a file per chat so an on-demand start still works after this device restarts (chat-provider-record.ts). */
  readonly #providers: ChatProviderRecords;
  /** The model a person PICKED for a chat when this device lacked its own (Move popup's model picker): kept like the provider record (same small durable file) so a start after a restart uses it too. Cleared when the chat moves away. */
  readonly #modelChoices: ChatProviderRecords;
  /** Chats whose provider was written during this run (so the per-event hook below writes once, not on every event). */
  readonly #providerNoted = new Set<string>();
  readonly o: MeshServiceOptions;
  readonly projectOwner: MeshProjects;
  readonly deviceOwner: MeshDevices;
  constructor(opts: MeshServiceOptions) {
    // WHY one clock: a test that moves time by hand must move every timer of this service together (a day offline is one jump); with no clock given everything is as it was.
    this.clock = opts.clock ?? realClock;
    this.o = opts.clock && !opts.now ? { ...opts, now: () => (opts.clock as Clock).now() } : opts;
    const o = this.o;
    this.dir = path.join(o.userData, 'mesh');
    this.#providers = new ChatProviderRecords(path.join(this.dir, 'chat-provider'));
    this.#modelChoices = new ChatProviderRecords(path.join(this.dir, 'chat-model-choice'));
    this.keys = new MeshKeyStore(this.dir, o.sealer);
    this.roster = new RosterStore(this.dir, o.now);
    this.projectOwner = new MeshProjects(this);
    this.deviceOwner = new MeshDevices(this);
  }
  async start(): Promise<void> {
    // WHY here and undone in stop(): the git runner is shared by the whole process, so only a device that said "no programs" turns it off, and only while this service lives
    if (this.o.canRunPrograms === false) { setCarrierPrograms(false); this.#setPrograms = true; }
    // WHY before anything is created: a keeper without the chat store would pass for a keeper in the roster of an owner who trusts it to hold every chat while the laptop sleeps. Loud and named, nothing written.
    // WHY only the chat store is asked for (phase 2): the app now turns the role on from a screen, in a normal build too; testMode used to be required only because no other way to be a keeper existed
    if (this.o.keeper && !this.o.replicator) { this.o.log('keeper-refused', { reason: 'no-chat-store' }); throw new Error('keeper-needs-chat-store'); }
    await ensureDir(this.dir);
    const found = await this.deviceOwner.load();
    // WHY inside the existing fences: a set of one makes keys, a roster entry and (through activate) the chat store; none of that may exist for a user who has not switched the mesh on AND the replicator, so the
    // option is honoured only with test mode and the replicator flag, exactly like the store itself
    if (!this.inSet() && this.o.setOfOne === true && this.o.replicator) await this.createSet();
    if (this.inSet()) await this.activate();
    this.o.log('started', { inSet: this.inSet(), keystore: this.keys.kind });
    if (this.inSet() && found === 'prepared') this.deviceOwner.resumeJoin();
  }
  #setPrograms = false;
  quitting = false;
  /** The app is closing: stop() no longer sits out a project's sync round. */
  appQuitting(): void { this.quitting = true; }
  async stop(): Promise<void> {
    if (this.#setPrograms) { this.#setPrograms = false; setCarrierPrograms(true); }
    this.stopped = true; this.closedForGood = true;
    // WHY: once stopped for good, a retry that a set switch scheduled before must not run (a stopped service is a dead process: it writes nothing more)
    this.halted = true;
    await this.shutdownLive();
    this.releaseReaders();
  }
  /** Everything stop() does after setting the flag; also the first half of a set switch (restartLive). */
  async shutdownLive(): Promise<void> {
    this.deviceOwner.stopTimers();
    this.projectOwner.stopTimers();
    await this.chatsStop();
    await this.projectOwner.stop();
    await this.chatsCloseStore();
    await this.deviceOwner.stopLink();
    this.projectOwner.stopFiles();
    await this.deviceOwner.stop();
    this.projectOwner.release();
  }
  private async chatsStop(): Promise<void> {
    // the feed stops first: a copy of a chat file in flight finishes before the store closes
    this.#unregAliases?.(); this.#unregAliases = null; this.#unsubPublish?.(); this.#unsubTranscript?.(); this.#unsubStatus?.(); this.#unsubMeta?.(); this.#watching?.stop(); this.#handOver?.close(); this.#watchOpens?.close();
    await this.#feed?.stop().catch((cause) => reportFailure({ what: 'stop copying chat files when the mesh stops', cause, where: 'mesh.service' }));
    await this.#side?.stop().catch((cause) => reportFailure({ what: 'stop fetching the work beside chats when the mesh stops', cause, where: 'mesh.service' }));
  }
  private async chatsCloseStore(): Promise<void> {
    this.#rep?.stop();
    await this.#repStore?.close().catch((cause) => reportFailure({ what: 'close the chat store when the mesh stops', cause, where: 'mesh.service' }));
  }
  /** WHY: a background step that fails (a full disk during a save) is reported, never left as an unhandled rejection, which Node can treat as a crash. Nothing is lost: each such step runs again by itself. */
  bg(what: string, p: Promise<unknown>): void {
    // WHY nothing is reported once this service has stopped (live run 10: about 70 "closed" lines at every start): work that was still running when the service was stopped (the trial start of the switch-over stops its first copy within a moment) finds its store closed; that is the expected end of that work, and the next start does it again from what is saved
    void p.catch((cause) => { if (this.closedForGood && endOfService(cause)) return; reportFailure({ what, cause, where: 'mesh.service' }); });
  }
  /** The log the control and host steps get: a step that fails because this service has stopped is an expected end, not a failure line. */
  private quietWhenStopped = (e: string, f?: Record<string, string | number | boolean>): void => { if (this.closedForGood && (e === 'host-duty-failed' || e === 'control-step-failed') && endOfService(f?.reason)) return; this.o.log(e, f); };

  /**
   * A set switch finished on disk (join-sets.ts): forget every part of the old set and go live on the new one. The folders of the chat store, the replicator and the chat
   * feed are NOT touched: they hold the user's chats and are the same on both sides of the switch.
   */
  /** Set while the store is put away to be opened again; readers wait for it. */
  #restarting: Promise<void> | null = null;
  #reopened: (() => void) | null = null;
  holdReaders(): void { this.#restarting ??= new Promise<void>((done) => { this.#reopened = done; }); }
  private releaseReaders(): void { this.#reopened?.(); this.#reopened = null; this.#restarting = null; }
  restartLive(): Promise<void> {
    this.holdReaders();
    return this.restartNow().finally(() => this.releaseReaders());
  }
  private async restartNow(): Promise<void> {
    this.stopped = true;
    await this.shutdownLive();
    // WHY checked after every wait (review): a stop() that arrives while this restart is running must stay a stop; setting `#stopped = false` below would bring a stopped service back to life
    if (this.halted) return;
    this.link = null;
    this.deviceOwner.reset();
    this.chatsReset();
    this.projectOwner.reset();
    await this.deviceOwner.reload();
    if (this.halted) return;
    this.switching = false;
    this.stopped = false;
    // (a device that left a set it was removed from is in no set now: nothing to start)
    if (!this.inSet()) return;
    await this.activate();
    // a stop that came while the live parts were starting: stop them again, so nothing is left running
    if (this.halted) { this.stopped = true; await this.shutdownLive(); return; }
    this.o.log('switched-set', { setId: toHex(this.deviceOwner.k.setId as Buffer).slice(0, 8) });
  }
  private chatsReset(): void {
    this.#watching = null; this.#unsubPublish = null; this.#unsubTranscript = null; this.#unsubStatus = null; this.#unsubMeta = null; this.#rep = null; this.#repStore = null; this.#feed = null; this.#ctl = null; this.#records = null; this.#hostChange = null; this.#eraser = null; this.#feedStarted = false; this.#erasing.clear();
    this.#side = null; this.#mover?.stop(); this.#mover = null; this.#newChats?.stop(); this.#newChats = null; this.#untouchedTimer?.cancel(); this.#untouchedTimer = null; this.#untouched.clear(); this.#handOver = null; this.#watchOpens = null; this.#initiated.clear(); this.#adopted.clear(); this.#movedAway.clear(); this.#marksHandled.clear(); this.#metaRev.clear(); this.#providerNoted.clear();
    this.#hostEntries.clear(); this.#endOwed.clear(); this.#oldSession.clear(); this.#shut.clear(); this.#newer.clear();
  }
  /** What quitting looks at before it goes (quit-sync.ts). */
  quitPort(): import('./quit-sync').QuitSyncPort {
    const carrier = (): Carrier | null => this.deviceOwner.pathCarrier ?? this.deviceOwner.base;
    return { dir: this.dir, oneDevice: () => !this.inSet() || this.isSetOfOne(), poke: () => this.chatFeedPoke(), waiting: () => this.link?.unsentLines() ?? 0, connected: () => carrier()?.connected === true,
      nobodyToReach: async () => (!this.o.relayUrl || !(await this.cloudCaching())) && this.keepers().length === 0 && !carrier()?.peersOn?.().length };
  }
  /** How many durable frames the link holds in memory waiting for a connection (a set of one keeps none). */
  outboxFrames(): number { return this.link?.outboxSize() ?? 0; }
  /** Messages and holds this device sent in the relay's current window (file pieces share it). */
  sendWindow(): { messages: number; holds: number } { return this.link?.budget.used() ?? { messages: 0, holds: 0 }; }
  now(): number {
    return (this.o.now ?? Date.now)();
  }

  // ---------------------------------------------------------------- going live
  async activate(): Promise<void> {
    if (this.link || this.stopped) return;
    const setId = this.deviceOwner.k.setId as Buffer;
    const link = await this.deviceOwner.start(setId);
    if (!link) return;
    this.link = link;
    await this.link.start(this.o.testMode ? [GROUP_ROSTER, GROUP_TEST_NOTE] : [GROUP_ROSTER]);
    if (this.o.replicator) await this.chatsStart(setId, this.link);
    this.deviceOwner.run();
  }
  /** Open the chat store and start the replicator. Loaded lazily so a process without the flag never even imports them. */
  private async chatsStart(setId: Buffer, link: Link): Promise<void> {
    const [{ ChatStore }, { Replicator }] = await Promise.all([import('./store'), import('./replicator')]);
    // WHY `now`: the store's "last line arrived" stamp follows the service's clock (one clock; tests move it by hand).
    const store = await ChatStore.open(path.join(this.dir, 'store'), { now: () => this.clock.now(), onLineTime: () => this.o.onChatsChange?.(), ...(this.o.storeFs ? { fs: this.o.storeFs } : {}) });
    this.#repStore = store;
    const id = this.id;
    this.#rep = await Replicator.create({
      store, link, dir: path.join(this.dir, 'replicator'), setId,
      // WHY (joining two sets): a chat version's id is derived from the set id it was first copied under, so this set must also accept ids derived from every set it has absorbed
      legacySetIds: () => legacySetIds(this.roster.entries, this.roster.verified as import('./crypto/roster').RosterVerifier | null),
      // WHY a removed writer's key still checks (knownSignKeyFor): these signatures are on LINES already written, and a device paired later must be able to read
      // what was done on a device removed since. Who may SEND anything is checked where frames arrive (onFrame: current members only).
      crypto: { self: id.deviceId, sign: (m) => signWith(id, m), knows: (d) => this.roster.knownSignKeyFor(d) !== undefined, verify: (d, m, sig) => { const k = this.roster.knownSignKeyFor(d); return !!k && verifySig(k, m, sig); }, verifyFormer: (d, m, sig) => { const k = this.roster.knownSignKeyFor(d); return !!k && verifySig(k, m, sig); } },
      devices: () => this.roster.activeDevices().map((d) => d.deviceId).filter((d) => !d.equals(id.deviceId)), 
      discoveryMs: this.o.headsEveryMs,
      recencyOf: (chat) => this.#ctl?.lastLineAt(chat) ?? 0,
      clock: this.clock,
      // the writer's own chat file is the last source for lines that its copy lost and no other device holds
      sourceRefill: (wire, from, to) => (this.#feed ? this.#feed.resupply(wire, from, to) : Promise.resolve(null)),
    });
    await this.#rep.start();
    // The control log rides the same link. WHY started before the feed: the feed's first ingest writes a claim into it.
    const ctl = new ControlLog({
      store, identity: id,
      // WHY the key of ANY introduced device, removed ones too: an entry a removed device wrote inside its cut-off still counts (decide rule 2), so it must not be refused on arrival.
      signKeyFor: (d) => this.roster.knownSignKeyFor(d), link, setId, now: this.o.now, log: this.quietWhenStopped,
      scope: { name: '', owns: (k) => !isRecordKey(k) },
      onChange: (chat) => { this.bg('apply a control change (host, duties; the next change applies it again)', this.onControlChanged(chat)); this.tellRecordListeners(chat); },
    });
    // WHY the chat log's scope name is empty: an empty name adds nothing to its group name (controlGroup), so it keeps the name it always had. A device that has not got this build keeps talking to it exactly as before.
    const records = new ControlLog({
      store, identity: id, signKeyFor: (d) => this.roster.knownSignKeyFor(d), link, setId, now: this.o.now, log: this.quietWhenStopped,
      scope: { name: 'records', owns: isRecordKey },
      onChange: (key) => { if (key === SET_PREFS_KEY) { this.bg('apply the cloud caching switch (it is tried again within half a minute)', this.deviceOwner.applyCloudCaching()); this.o.onPresenceChange?.(); /* the super-host's status lives here too: the screens read again */ } this.tellRecordListeners(key); },
    });
    this.#records = records;
    this.#hostChange = new HostChange({ ctl, roster: this.roster, rep: this.#rep, store, self: id.deviceId, log: this.quietWhenStopped, openHere: (c) => this.openHere(c) });
    this.#ctl = ctl;
    await ctl.start();
    await records.start();
    // WHY before anything else reads them: a close saved before this start was made before every press of this run, so it is about none of them
    for (const c of await ctl.chats()) for (const [n, on] of Object.entries((await this.#hostChange.decision(c)).control.flags)) if (on && n.startsWith(CLOSED_PREFIX)) this.#pressesAtClose.set(`${c}|${n}`, []);
    // WHY the journals are read, and every chat's pending placement recovered, BEFORE the chat feed first looks at any file: a placement that a kill left half done (a version made, the file not yet bound or placed) must be
    // bound to the right file first, or the feed would read the older file as this chat's file and start new generations (a second version after a crash). The feed starts only when this is done.
    if (this.o.chatRoots && this.o.chatRoots.length > 0) {
      await this.#chatFile.load(this.o.chatFs ?? realFs, path.join(this.dir, 'placed'),
        (chat, file, at) => { this.#aliasOf.set(`claude-code:${path.basename(file, '.jsonl')}`, chat); this.#aliasFile.set(path.basename(file, '.jsonl'), file); this.#placedAt.set(path.basename(file, '.jsonl'), at); },
        (chat, file) => { const other = `claude-code:${path.basename(file, '.jsonl')}`; if (other !== chat) this.#foldedStrays.add(other); });   // (a record for the chat's own file is not a second chat)
      this.#unregAliases?.(); this.#unregAliases = registerChatAliases({
        // WHY only while the control log says the chat runs HERE (review): a placed-beside file of a chat that now runs on another device must not pass for that chat on this one, or its rows, pins and renames would be
        // sent to the watchers of the real chat as a second, different transcript. The newest placement wins when two chats ever name one file (a Map keeps one file per chat; ties are broken by chat id, so the answer never depends on order).
        chatOfConversation: (id) => { const hits: string[] = []; for (const [chat, file] of this.#chatFile) if (this.runsHere(chat) && path.basename(file, '.jsonl') === id && chat !== `claude-code:${id}`) hits.push(chat); return hits.sort()[0] ?? null; },
        conversationOf: (chat) => this.runsHere(chat) ? this.#chatFile.resumeId(chat) : null,
      });
    }
    for (const c of this.#summaryOwed) { this.#summaryOwed.delete(c); this.bg('write the chat summary that was owed during a restart (written again after the next reply)', this.summaryIfHost(c)); }
    this.startSideNow(link);
    this.#recovery = Promise.all((await ctl.chats()).map((c) => this.onControlChanged(c).catch((cause) => reportFailure({ what: 'apply a control change (host, duties; the next change applies it again)', cause, where: 'mesh.service' })))).then(() => undefined);
    await this.deviceOwner.loadSettings();
    this.startWatchingNow(link);
    // WHY here too: a device that has just joined holds no names, and with the relay already connected nothing else asks until the next round
    this.announceControl(true);
    this.projectOwner.start(link);
    // WHY only after project files are started: a listener shares the Pages and Personal folders, and that gives up until the next app start when project files are not running yet (first pairing, on a busy computer).
    for (const l of this.#logStartListeners) { try { l(); } catch (cause) { reportFailure({ what: 'bring tags, projects, notes and Pages to the new device set (tried at the next start)', cause, where: 'mesh.records' }); } }
    // The chat files flow into the store only after the replicator is running (a version is announced through it).
    if (this.o.chatRoots && this.o.chatRoots.length > 0) {
      // WHY the feed keeps the set id its versions were first derived from (join-sets.ts feedBase): after a join the set id changes, and a derived id that changed with it would give every chat a second version
      const feedBase = (await readFeedBase(this.dir)) ?? setId;
      await writeFeedBase(this.dir, feedBase);
      const eraser = this.makeEraser(store); await eraser.load(); this.#eraser = eraser;
      const feed = new ChatFeed({ ignore: (f) => eraser.ignores(f), placedCopyOf: (c) => this.#aliasOf.get(c) ?? null, dir: path.join(this.dir, 'feed'), roots: this.o.chatRoots, setId: feedBase, self: id.deviceId, rep: this.#rep, store, clock: this.clock, log: this.o.log, scanMs: this.o.feedScanMs, watch: this.o.feedWatch, compareMaxBytes: this.o.feedCompareMaxBytes, compareMaxLines: this.o.feedCompareMaxLines, onChatIngested: (c) => this.recordChatAndTell(c), onAppended: async (chat) => {
          // WHY a chat this device does NOT host speaks for its late lines (one writer per chat): its file may still grow after the move (a stray write, a slow exit); the duty pass keeps a real late message as a labelled side version. (A device that learned of the move from the log has no memory of handing the chat away, so the host entries decide.)
          // WHY the baseline is taken before the host check (2026-12-17): the first look at a chat can come before this device knows it runs it; a /rename written after that first look must still count as new.
          await this.customTitleBaseline(chat);
          if (!this.#hostEntries.get(chat)) { await this.#hostChange?.duties(chat); return; }
          await this.customTitleIfHost(chat).catch((cause) => reportFailure({ what: 'send a /rename to the other devices (it stays on this one)', cause, where: 'mesh.service' }));
          await this.summaryIfHost(chat);
        }, binding: { chatOf: (f) => this.#chatFile.chatOf(f), fileFor: (c) => this.#chatFile.fileFor(c) }, hostedVersion: (chat) => this.hostedChild(chat) });
      this.#feed = feed; this.#feedAt = this.now();
      // WHY not awaited: the first look at a big history must not hold up going online; the feed reports its own failures and the next scan retries.
      this.bg('start copying chat files into the mesh store (the next scan tries again)', this.#recovery.then(() => feed.start()).then(() => { this.#feedStarted = true; for (const c of this.#erasing) this.eraseSoon(c); }));
      // a "Continue in a new chat" that a kill interrupted is finished now (its journal says where it stopped)
    }
  }

  // ---------------------------------------------------------------- watching a chat that runs on another device (design 5.5)
  /** A chat's control entries changed (or the roster did): note who hosts it, then do what this device owes for it (releases, relations, a rule-9 claim). */
  private async readEntries(chat: string): Promise<void> {
    let newer = false;
    // WHY removed devices are left out: nothing they wrote may keep a chat marked for good
    const gone = (this.roster.verified as import('./crypto/roster').RosterVerifier | null)?.removed;
    for (const e of (await this.#ctl?.entries(chat)) ?? []) {
      newer ||= isNewerEntry(e.entry) && !gone?.has(toHex(e.entry.device));
      const b = e.body; if (b?.kind === 'summary' && b.projectId && b.projectDir) this.projectOwner.projectRefs.add(b.projectDir, b.projectId, b.projectRel ?? '');
    }
    if (newer) this.#newer.add(chat); else this.#newer.delete(chat);
  }
  /** Name the project of every chat whose folder is in one here and that no summary names yet: a project shared after the chat, and chats recorded before chats named one. Its host's copy of the chat speaks for it. */
  private async nameChatProjects(): Promise<void> {
    const ctl = this.#ctl; const hc = this.#hostChange; if (!ctl || !hc) return;
    const self = toHex(this.id.deviceId);
    for (const row of await this.chats()) {
      if (row.deleted || !row.project || row.hostDevice !== self) continue;
      const named = await this.projectOwner.projectOfDir(row.project);
      if (!named.projectDir || this.projectOwner.projectRefs.has(named.projectDir, named.projectId!, named.projectRel!)) continue;
      const last = (await hc.decision(row.chatId)).control.summary; if (!last) continue;   // its first summary names it
      await ctl.summary(row.chatId, { title: last.title, ...named, projectName: last.projectName, lastLineAt: last.lastLineAt, lines: last.lines, replyEndLines: last.replyEndLines, model: last.model });
      this.projectOwner.projectRefs.add(named.projectDir, named.projectId!, named.projectRel!);
    }
  }
  #naming: Promise<void> = Promise.resolve();
  nameChatProjectsSoon(): void {
    const run = this.#naming.then(() => this.nameChatProjects());
    this.#naming = run.catch(() => undefined); // benign: reported by bg below
    this.bg('tell the other devices which project each chat is in (tried again when a project next starts)', run);
  }
  async onControlChanged(chat: string): Promise<void> {
    const hc = this.#hostChange; if (!hc || this.stopped) return;
    await this.readEntries(chat);   // before the windows are told: their rows ask whether the project is here
    this.o.onChatsChange?.();
    const dec = await hc.decision(chat);
    this.#side?.changed(chat);
    this.bg('keep a waiting message with its chat (tried again at the next change)', carryWaiting(this, { chat, flags: async () => (await hc.decision(chat)).control.flags, hostHere: dec.versions[dec.main]?.host === toHex(this.id.deviceId), self: toHex(this.id.deviceId), app: this.o.sessions ?? moveHost(), ids: () => this.localIdsOf(chat), setFlag: (name, on) => this.flagChat(chat, name, on), copyOf: async (file) => { const c = await this.attachmentCopy(file, { chats: [chat] }); return c?.use ? c.copy ?? null : null; } }));
    if (Object.keys(dec.control.flags).some((n) => n.startsWith('erase:'))) { this.#erasing.add(chat); this.eraseSoon(chat); }
    const mv = dec.versions[dec.main];
    // WHY a removed device stops here: it is in no Mesh any more, so nothing a paired device wrote may gate, end or place anything of its own.
    if (this.removedHere()) return;
    // WHY nothing below for such a chat: this build cannot tell what the newer entry decided, so acting could give the chat two writers. Other chats go on.
    if (this.#newer.has(chat)) {
      this.#shut.add(chat);
      await this.endMarked(chat);
      return;
    }
    // WHY only a person's move or "Continue here" ENDS a session that is open: a claim is the app's own note (two devices that imported the same old chat each wrote one).
    const moved = dec.takeover !== 'none';
    if (moved && mv?.hostEntry) await this.noteCarriedMode(chat, mv.hostEntry);
    this.noteHostRow(chat, mv && typeof mv.host === 'string' && mv.host !== 'pending' ? mv.host : null, mv?.hostEntry ?? null, moved);
    if (moved) await this.gate(chat);   // at once: nothing below may run before a moved chat is shut
    await hc.duties(chat);
    if (!moved) await this.gate(chat);
    await this.placeIfHost(chat);
    // The person closed this chat on some device: a signed `closed:<open>` flag from a paired device (nothing else can write one) names WHICH OPEN of the chat was closed. WHY the open is named: a device ends only the open
    // that was closed, so a chat started again since (a resume, a move, "Continue here"), or a close that arrives late, can never end a newer session. It is checked on every change and on start, so a device that was off
    // applies it when it is back, with the same rule. A mark that matches nothing running does nothing.
    // THE CLOSE IS DECIDED BY ONE COMPUTER, the one that runs the chat: it alone counts the messages typed into it. Its verdict is a second flag, `ended:<open>`, and only that calls off a move elsewhere.
    const runsIt = mv.host === toHex(this.id.deviceId);
    const flagged = (prefix: string): string[] => Object.entries(dec.control.flags).filter(([n, on]) => on && n.startsWith(prefix)).map(([n]) => n);
    // WHY once per mark (live review: every control change logged and acted again); `runsIt` is part of the key, so a mark seen before this computer became the one that runs the chat is judged once it is
    const fresh = (n: string): boolean => { const key = `${chat}|${n}|${runsIt}`; const is = !this.#marksHandled.has(key); this.#marksHandled.add(key); return is; };
    // WHY noted at the FIRST sight of a close: a verdict may come much later (the running computer was off), and must not reach a press a person has made since
    for (const n of flagged(CLOSED_PREFIX)) if (!this.#pressesAtClose.has(`${chat}|${n}`)) this.#pressesAtClose.set(`${chat}|${n}`, this.presses.existing(chat));
    const aboutThen = (open: string): string[] => flagged(CLOSED_PREFIX).filter((n) => closeMark(n).open === open).flatMap((n) => this.#pressesAtClose.get(`${chat}|${n}`) ?? []);
    for (const n of flagged(ENDED_PREFIX).filter(fresh)) this.closedByPerson(chat, false, aboutThen(n.slice(ENDED_PREFIX.length)));
    const marks = flagged(CLOSED_PREFIX).filter(fresh);
    const closedAt = await this.closesRead(chat, flagged(CLOSED_PREFIX), dec.control.flagsAt);
    // WHY looked at on every change, not once per mark: the word can be read before this computer has an open for the chat
    const outlived = runsIt && closedAt.length ? await meshHost()?.outlived?.(chat, closedAt) : undefined;
    const heir = outlived && fresh(`outlived:${outlived}`) ? outlived : undefined;
    if (marks.length === 0 && !heir) return;
    this.o.log('close-mark-seen', { chat: chat.slice(-8), opens: marks.length });
    const opens: string[] = [];
    for (const n of marks) { const m = closeMark(n); if (await this.usedSince(chat, m)) this.o.log('close-mark-void', { chat: chat.slice(-8), open: m.open.slice(0, 8) }); else opens.push(m.open); }
    // WHY the open running here ends too: the close was pressed on an earlier copy of the chat, after the person last asked for it to run
    if (heir) opens.push(heir);
    if (opens.length === 0) return;
    // (ends only what runs on THIS computer: a session of that open, and its Welcome back offer)
    await meshHost()?.closeChat?.(chat, opens);
    if (!runsIt) return;
    this.closedByPerson(chat, false, opens.flatMap(aboutThen));
    for (const open of opens) if (dec.control.flags[`${ENDED_PREFIX}${open}`] !== true) this.bg('tell the other devices a closed chat was ended (told again at the next start)', this.flagChat(chat, `${ENDED_PREFIX}${open}`, true));
    // (the views are told; one that slept through this asks on waking and is told then)
    const latest = await meshHost()?.latestOpen?.(chat);
    if (meshHost()?.sessionIdForChat(chat) == null && latest && opens.includes(latest)) this.#watching?.router.sayClosed((v) => this.chatOfVersion(v) === chat);
  }
  /** When each close that still counts was made, noting the latest one read. */
  private async closesRead(chat: string, marks: readonly string[], flagsAt: Record<string, number>): Promise<number[]> {
    // WHY a close's time is its log entry's: written after anything it had seen is later than it, whatever the clocks say; a clock counts only between two computers that had not heard each other
    const closedAt: number[] = [];
    for (const n of marks) if (!await this.usedSince(chat, closeMark(n))) closedAt.push(flagsAt[n] ?? 0);
    for (const at of closedAt) { this.#closeRead.set(chat, Math.max(at, this.#closeRead.get(chat) ?? 0)); meshHost()?.seenClose?.(chat, at); }
    return closedAt;
  }
  /** May a session of this chat that is open here still take messages? A chat has ONE device: once the copies are compared, every other one asks first.
   *  WHY unchanged while they are compared: that is no verdict yet, so the chat keeps working where it is open. A reply being written is never cut by this. */
  private async gate(chat: string): Promise<void> {
    const hc = this.#hostChange; if (!hc || this.stopped || this.removedHere()) return;
    if (this.#newer.has(chat)) { this.#shut.add(chat); return; }
    const dec = await hc.decision(chat); const mv = dec.versions[dec.main];
    if (!mv || mv.pending) return;
    const elsewhere = typeof mv.host === 'string' && mv.host !== toHex(this.id.deviceId);
    const moved = dec.takeover !== 'none';
    if (!moved && elsewhere && this.holdsChatFile(chat) && await hc.comparing(chat)) return;
    if (elsewhere || (moved && needsContinue(mv))) this.#shut.add(chat); else this.#shut.delete(chat);
  }
  /** The person CLOSED this chat here (the chat's own close button, or the tab of a chat another device runs): `open` is the open they closed. Every device then ends that open. A deliberate close only; quitting, sleeping, a crash or a move never call this. */
  async userClosedChat(chat: string, open: string, /** closed from a view: how far it had seen (mesh/watch/proxy.ts `said`) */ said?: number): Promise<void> {
    const i = chat.indexOf(':'); chat = this.chatKeyFor(chat.slice(0, i) as MeshChatKind, chat.slice(i + 1));
    // (from a view the running computer is the judge: it may have been used since what the view saw)
    if (said === undefined) this.#closedHere.add(`${chat}|${open}`);
    this.closedByPerson(chat, true);
    // (said before the write too: a mark that is never written must show whether it was tried)
    this.o.log('close-mark-writing', { chat: chat.slice(-8), open: open.slice(0, 8) });
    await this.flagChat(chat, said === undefined ? `${CLOSED_PREFIX}${open}` : `${CLOSED_PREFIX}${open}:${said}:${toHex(this.id.deviceId).slice(0, 16)}`, true);
    this.o.log('close-mark-written', { chat: chat.slice(-8), open: open.slice(0, 8) });
  }
  readonly presses = new Presses();
  /** A close is a Cancel as well, at every point of a move: every press for the chat that exists now is dead. A press made afterwards is untouched. */
  private closedByPerson(chat: string, here: boolean, only?: readonly string[]): void {
    this.presses.closed(chat, here, only);
    this.#sideAhead.get(chat)?.stop.abort(); this.#sideAhead.delete(chat);
  }
  readonly #summarizedOpen = new Set<string>();
  /** The summary's `replyEndLines` for the copy `ver` (store/file-messages.ts finishedThroughOf). */
  private async finishedThrough(chat: string, ver: string, lines: number): Promise<number> {
    const local = await this.rep.localId(Buffer.from(ver, 'hex'));
    return finishedThroughOf(this.#repStore as import('./store').ChatStore, local, lines, kindOfChatId(chat));
  }
  /** The host says where its chat stands (design 5.4 "Summary"): once per FINISHED reply, only the host, only when the count of finished replies went up since its last summary. Called after lines were saved. */
  private async summaryIfHost(chat: string): Promise<void> {
    const hc = this.#hostChange; const ctl = this.#ctl; const rep = this.#rep; const store = this.#repStore;
    if (!hc || !ctl || !rep || !store || !this.#hostEntries.get(chat) || this.#newer.has(chat)) return;
    // WHY remembered (review S1): during a live restart the summary of a finished reply was skipped and nothing else would write it until the next reply; the restart writes it again once it is up
    if (this.stopped) { this.#summaryOwed.add(chat); return; }
    const ver = this.#feed?.versionOf(chat); if (!ver) return;
    const sum = await store.summary(await rep.localId(Buffer.from(ver, 'hex')));
    // WHY a summary that ended mid-reply is looked at again on any new line: a reply that finishes without the turn-time line does not raise the count until the next message, and the summary said "mid-reply" until then
    const closing = this.#summarizedOpen.has(chat) && (await this.finishedThrough(chat, ver, sum.lines)) === sum.lines;
    if (sum.replyEnds === 0 && !closing) return;
    // WHY this device's own count and not the latest summary's: the latest one may be the PREVIOUS host's (it counted that host's unfinished reply, which a takeover dropped); "once per finished reply" is about replies this host finished.
    // After a restart the count is unknown, so the first reply after it writes one summary (a repeat of the same facts, harmless).
    if (sum.replyEnds <= (this.#summarizedReplies.get(chat) ?? 0) && !closing) return;
    const dec = await hc.decision(chat); const last = dec.control.summary;
    this.#summarizedReplies.set(chat, sum.replyEnds);
    // WHY the first-message name as the last resort (review): a chat with no generated title shows its first message on the device that holds the file (session-browser), but "Untitled" everywhere else, because only the first summary carried that name and a chat whose first line was not there yet published none.
    // The name is read once per chat (from the file the feed follows, the same reader the local list uses) and kept; a chat that still has none is looked at again at the next finished reply only. A real title replaces it through the first two terms. The name is chat text: never logged.
    // WHY the app's own generated title first (2026-12-17): it is the name this device's list shows; see titleGenerated
    const title = this.#generatedTitles.get(chat) ?? sum.title ?? last?.title ?? await this.fallbackTitleOf(chat, sum.lines);
    const done = await this.finishedThrough(chat, ver, sum.lines);
    if (done < sum.lines) this.#summarizedOpen.add(chat); else this.#summarizedOpen.delete(chat);
    await ctl.summary(chat, { title, ...(await this.projectOwner.projectOfDir(sum.cwd)), projectName: sum.cwd, lastLineAt: sum.lastAppendMs ?? this.now(), lines: sum.lines, replyEndLines: done, model: sum.model });
  }
  /** The first-message name of a chat, as this device's own list shows it, remembered per chat once found. Null when the file has no usable first message yet. */
  private async fallbackTitleOf(chat: string, lines: number): Promise<string | null> {
    const known = this.#fallbackTitles.get(chat); if (known) return known;
    // WHY looked at again only after 64 more lines (review G2): a chat that stays unnamed (every prompt starts with `<`, or a first line over 256 KiB) would otherwise read and parse its head at every finished reply
    const missed = this.#fallbackMissedAt.get(chat); if (missed !== undefined && lines - missed < 64) return null;
    const file = this.#feed?.pathOf(chat); if (!file) return null;
    let title: string | null = null;
    try { title = await firstMessageName(kindOfChatId(chat), file); } catch (cause) { reportFailure({ what: 'read a chat title for the mesh (the chat is listed untitled)', cause, where: 'mesh.service' }); }
    if (title) this.#fallbackTitles.set(chat, title); else this.#fallbackMissedAt.set(chat, lines);
    return title;
  }
  readonly #fallbackTitles = new Map<string, string>();
  readonly #fallbackMissedAt = new Map<string, number>();
  /** Is a session of this chat open on this device? FAILS CLOSED: when the app has not told the mesh how to ask (no app bridge bound), the answer is "yes, in use", so a transcript file is never replaced on a guess. */
  private chatInUse(chat: string): boolean {
    if (this.o.chatInUse) return this.o.chatInUse(chat);
    const app = meshHost();
    return app === null ? true : app.sessionIdForChat(chat) != null;
  }
  /** Open and running here, as far as the app can say (unlike chatInUse, "cannot tell" is no). */
  private openHere(chat: string): boolean { return this.o.chatInUse ? this.o.chatInUse(chat) : meshHost()?.sessionIdForChat(chat) != null; }
  /** "Continue here" was pressed and the chat waits because a session has its older file open: place it beside that file. */
  async placeForPress(chat: string): Promise<void> {
    this.#pressed.add(chat);
    try { await this.placeIfHost(chat); } finally { this.#pressed.delete(chat); }
  }
  /** What the last "Continue here" data step answered for a chat (named outcome and, when waiting, why), or null when none ran. */
  hostStatus(chat: string): BecomeHostResult | null { return this.#hostResult.get(chat) ?? null; }
  /** The takeover child this device writes for a chat, if it took the chat over (the chat feed writes the file's lines into it). */
  private async hostedChild(chat: string): Promise<Buffer | null> {
    const rep = this.#rep; if (!rep) return null;
    const me = this.id.deviceId; const kids: Buffer[] = [];
    for (const w of rep.versions()) { const d = rep.describe(w); if (d && d.chatId === chat && d.parent && d.writer.equals(me)) kids.push(w); }
    if (kids.length <= 1) return kids[0] ?? null;
    // several takeovers by this device: the one the winning host entry names
    const dec = await this.#hostChange?.decision(chat); const he = dec?.versions[dec.main]?.hostEntry;
    return kids.find((w) => rep.describe(w)?.token === `${toHex(me)}:${he}`) ?? kids[0];
  }
  /** If this device is the host of the chat through a takeover, make sure the app has the chat's transcript and the feed writes into this device's version of it. Safe to repeat. */
  private placeIfHost(chat: string): Promise<void> {
    const run = async (): Promise<void> => {
      const hc = this.#hostChange; const ctl = this.#ctl; const rep = this.#rep; const store = this.#repStore;
      if (!hc || !ctl || !rep || !store || this.stopped || !this.o.chatRoots || this.o.chatRoots.length === 0) return;
      const key = this.#hostEntries.get(chat) ?? null;
      if (!key) { this.#hostWaiting.delete(chat); return; }
      if (this.#hostSettled.get(chat) === key) return;
      let r: BecomeHostResult;
      try { r = await becomeHost({ localFolder: (c) => this.localProjectFolder(c), replyRunning: (c) => moveHost()?.replyRunning(c) ?? false, fs: this.o.chatFs ?? realFs, self: this.id.deviceId, hostChange: hc, ctl, rep, store, roots: this.o.chatRoots, aliasDir: path.join(this.dir, 'placed'), now: () => this.now(), onBound: (j) => { this.#aliasOf.set(`claude-code:${path.basename(j.dest, '.jsonl')}`, j.chat); this.#aliasFile.set(path.basename(j.dest, '.jsonl'), j.dest); this.#placedAt.set(path.basename(j.dest, '.jsonl'), this.now()); this.#chatFile.follow(j.chat, j.dest); }, inUse: (c) => this.chatInUse(c), pressed: this.#pressed.has(chat), working: (c) => this.#chatFile.fileFor(c) }, chat); }
      catch (cause) { await this.noteNoRoom(chat, cause); this.#hostWaiting.add(chat); this.#hostResult.set(chat, { outcome: 'waiting', why: `placing the chat failed (${cause instanceof Error ? cause.message.slice(0, 80) : 'error'})` }); reportFailure({ what: 'put a chat taken over here where the app can resume it (tried again shortly)', cause, where: 'mesh.service' }); return; }
      this.#hostResult.set(chat, r);
      this.#noRoom.delete(chat);
      // (a session left open on a file the chat has moved past takes nothing until the chat is placed for it)
      if (r.outcome === 'waiting') { this.#hostWaiting.add(chat); if (this.openHere(chat)) this.markOld(chat); this.o.log('host-place-waiting', {}); return; }
      this.#hostWaiting.delete(chat); this.#hostSettled.set(chat, key);
      if (r.outcome === 'nothing-said') { this.#oldSession.delete(chat); await this.#feed?.rebind(chat); this.o.onChatsChange?.(); return; }
      if (r.outcome === 'placed' && (r.beside || r.staleSession) && this.openHere(chat)) this.markOld(chat);
      if ((r.outcome === 'placed' || r.outcome === 'already-placed') && r.beside) {
        await this.#chatFile.record(this.o.chatFs ?? realFs, path.join(this.dir, 'placed'), chat, r.file, this.now());
      }
      // WHY (run 12): a transcript placed over the chat's own file (or an own file kept as it is) makes THAT file the one the app resumes; an older binding (to a placed-beside or adopted file of an earlier stay) would make the feed
      // follow the wrong file and write its stale lines into the new version.
      // EXCEPT a file adopted under THIS takeover (found by the random-moves simulator): it is the session's own newer file, and every app restart runs this again. Going back dropped each turn since the move at the next move.
      if ((r.outcome === 'placed' || r.outcome === 'kept-own-file' || r.outcome === 'already-placed') && !('beside' in r && r.beside) && this.#chatFile.has(chat) && this.#chatFile.fileFor(chat) !== r.file && this.#chatFile.underOf(chat) !== key) await this.bindChatFile(chat, r.file);
      if (r.outcome === 'placed') {
        // the feed now writes this device's lines of the chat into the child version (and ingests the placed file, which the child already holds)
        await this.#feed?.rebind(chat);
        const v0 = this.#feed?.versionOf(chat); if (v0) this.#summarizedReplies.set(chat, (await store.summary(await rep.localId(Buffer.from(v0, 'hex')))).replyEnds);   // (the replies the chat already had when it was placed are not this host's to announce)
        this.o.onHostReady?.({ chat, file: r.file, lines: r.lines, version: r.version, outcome: r.outcome, ...(r.beside ? { beside: r.beside } : {}) });
      } else if (r.outcome === 'already-placed') { if (r.beside) await this.#feed?.rebind(chat); this.o.onHostReady?.({ chat, file: r.file, lines: 0, version: r.version ?? '', outcome: r.outcome, ...(r.beside ? { beside: r.beside } : {}) }); }
      // WHY told again once the file is there (live run 12): the first tell (start of onControlChanged) comes BEFORE placing, so a Resume row that said "not synced yet" would stay so until some other change; the windows ask again now
      // WHY the record listeners are told too: the chat's entries arrived before its file existed, and its pin, complete, tags and note are written into records only for a file that is here
      if (r.outcome === 'placed' || r.outcome === 'already-placed') { this.tellRecordListeners(chat); this.o.onChatsChange?.(); }
    };
    const p = this.#hostChain.then(run, run);
    this.#hostChain = p.catch(() => undefined); /* benign: p itself is returned to the caller; this copy only keeps one failure from blocking the next */
    return p;
  }
  async mustContinue(chat: string): Promise<boolean> {
    if (!this.#hostChange || this.removedHere()) return false;
    const d = await this.hostChange.decision(chat);
    return !!needsContinue(d.versions[d.main]);
  }
  /** THE start gate's question (mesh move rebuild, step 2): the device this chat is on when that is not this one; null = a start here is fine (also: Mesh off, unknown chat, nobody's). */
  async runsElsewhere(chat: string): Promise<string | null> {
    if (!this.#hostChange || this.removedHere()) return null;
    const d = await this.hostChange.decision(chat); const h = d.versions[d.main]?.host;
    return typeof h === 'string' && h !== 'pending' && h !== toHex(this.id.deviceId) ? h : null;
  }
  /** A session came up by a window's or a phone's start. Moved while it was starting: ended like any other. Otherwise it is remembered, so that a device named LATER (the chat was nobody's) still ends it. */
  async sessionAppeared(chat: string): Promise<void> {
    // a start that was under way when the chat got marked
    if (this.#newer.has(chat)) { await this.endMarked(chat); return; }
    // WHY not Claude Code: its restart is seen when the new file it writes is adopted; a built-in chat writes on in its own record, so a session that starts now has read it
    if (byKind(kindOfChatId(chat), { 'claude-code': false, native: true, antigravity: true })) this.#oldSession.delete(chat);
    const to = await this.runsElsewhere(chat); if (to) { await this.#handOver?.learned(chat, to); return; }
    this.#endOwed.add(chat);
    // WHY not left to the first thing the session says: until then a view from when the chat ran elsewhere still names that device
    const here = meshHost()?.sessionIdForChat(chat); if (here) await this.adoptWatches(chat, here); }
  /** The screen is told first, so it keeps the tab. WHY ended: its program (a reply, or background work) must not go on writing to a chat another device may run. Waiting messages are kept first. */
  private async endMarked(chat: string): Promise<void> {
    const app = this.o.sessions ?? moveHost();
    app?.needsUpdate?.(chat);
    if (app?.hasSession(chat)) { await app.endSession(chat); this.sessionClosed(chat); }
  }
  /** A tab of `chat` came up by another route: a pending open of it stops, and the ended tab it left gives way (open-watch.ts). */
  shownHere(chat: string, sessionId: string): void { this.#watchOpens?.shownHere(chat, sessionId); }
  /** The person closed a tab (open-watch.ts). */
  tabClosed(sessionId: string): void { this.#watchOpens?.tabClosed(sessionId); }
  private noteHostRow(chat: string, host: string | null, hostEntry: string | null, moved: boolean): void {
    const mine = host === toHex(this.id.deviceId) ? hostEntry : null;
    const before = this.#hostEntries.get(chat) ?? null;
    this.#hostEntries.set(chat, mine);
    // this device stopped being the chat's host: the devices watching it are told ("not hosted") and drop it
    // WHY forgotten when the chat leaves (review): a native chat keeps its session id across moves, so the NEXT time it comes back the one-tab check must run again
    if (mine) this.#movedAway.delete(chat); else if (before) this.#movedAway.add(chat);
    if (before && !mine) for (const k of [...this.#adopted]) if (k.endsWith(`|${chat}`)) this.#adopted.delete(k);
    if (before && !mine) { const v = this.#feed?.versionOf(chat); if (v) { this.#watching?.router.chatMoved(v); this.#metaRev.delete(v); /* WHY: the counter only means something while this device runs the chat; a moved chat's would stay for ever */ } }
    // WHY remembered until ANOTHER device is named (found by the random moves test): while two takeovers are being settled the log can name no host for a moment. Ending the session only on a direct
    // "me" to "someone else" step left this device running a chat that had moved away (a "Continue here" made while offline, after the chat had moved elsewhere).
    if (mine) this.#endOwed.delete(chat); else if (before) this.#endOwed.add(chat);
    if (moved && !mine && host && this.#endOwed.delete(chat)) this.bg('end the session of a chat that moved to another device', this.#handOver?.learned(chat, host) ?? Promise.resolve());
  }
  /** Make THIS device the chat's host ("Continue here" when the host is offline, the chip when it is on). Returns the takeover entry's id; throws by name: no-such-chat, checking, already-host, and (design 2.7) chat-body-on-no-device-that-is-on. A device never hosts a chat it cannot read (host-change.ts refuses until the lines are here). */
  async takeOver(chat: string, o?: { reason?: 'chip' | 'host-offline' | 'host-removed' | 'no-connection'; knowing?: boolean; /** the person's press behind it (presses.ts) */ press?: string }): Promise<string> {
    // WHY counted: the quiet update must never restart in the middle of a takeover (super-host-update.ts asks moveInProgress())
    this.#takeOvers++;
    try { await this.#endStaleSession(chat); return await this.#takeOverInner(chat, o); } finally { this.#takeOvers--; }
  }
  #takeOvers = 0;
  /** WHY before anything is taken: an old session here that would not end must be gone first; if it still will not, NOTHING is taken (it used to answer "still arriving" having already taken the chat). */
  async #endStaleSession(chat: string): Promise<void> { if (this.#handOver?.stuck(chat)) await moveHost()!.endSession(chat); }
  /** Is a chat being moved, taken over or started here right now? The quiet update waits for this to be false. */
  moveInProgress(): boolean { return this.#takeOvers > 0 || this.#starting.size > 0 || this.#initiated.size > 0; }
  async #takeOverInner(chat: string, o?: { reason?: 'chip' | 'host-offline' | 'host-removed' | 'no-connection'; knowing?: boolean; press?: string }): Promise<string> {
    this.preferChat(chat);
    // WHY here, the one door every takeover passes (the strip, the Resume popup, the chip menu, "Continue without project files", a move asked for by another device): a device with no working Claude sign-in took the chat over and left it stalled at Claude's theme chooser. Refused before anything is written, so the chat stays where it was.
    const row = (await this.chats(chat)).find((r) => r.chatId === chat);
    const signIn = row ? await moveHost()?.signInRefusal?.(row.runtime) : null;
    if (signIn) throw new Error(`${signIn}: this device cannot run this chat`);
    // the last moment a Cancel counts: once the entry is written the chat is this device's (a chat that already is goes on to say so)
    const self = toHex(this.id.deviceId);
    if (this.presses.refusal(o?.press)) { const d = await this.hostChange.decision(chat); if (d.versions[d.main]?.host !== self) throw new Error('press-dead: cancelled or closed before the chat was taken'); }
    const entry = await this.hostChange.takeOver(chat, o);
    const taken = this.presses.get(o?.press); if (taken) taken.to = self;
    this.#carry.set(chat, null);
    this.o.log('takeover-written', { chat: chat.slice(chat.indexOf(':') + 1, chat.indexOf(':') + 9) });   // (INFO, ids cut short, no chat words)
    // WHY here and not only from the control-change callback: "Continue here" is done when the chat is resumable, so the caller gets the answer after the file is placed (a kill before it is finished again at the next start)
    await this.onControlChanged(chat);
    return entry;
  }
  /** Chats taken in since the last time one started here -> the mode a hand-over brought (null: none). Memory only: if the app restarts first, the chat simply starts the way this device starts any chat. */
  readonly #carry = new Map<string, string | null>();
  readonly #carried = new Set<string>();
  /** A chat handed to this device brings its mode once, however it was learned of. */
  private async noteCarriedMode(chat: string, entry: string): Promise<void> {
    if (this.#carried.has(entry)) return;
    const body = (await this.#ctl?.entries(chat))?.find((x) => x.idHex === entry)?.body;
    this.#carried.add(entry);
    if (body?.kind === 'takeover' && body.reason === 'hand-over' && body.to && toHex(Buffer.from(body.to, 'hex')) === toHex(this.id.deviceId)) this.#carry.set(chat, body.mode ?? null);
  }
  /**
   * The permission mode the chat had when it came here, ONCE (the first start after it arrives consumes it, so a later restart never re-applies an old, looser mode over the person's own change since). The app caps it
   * (mesh/carried-mode.ts chooseStartMode) before using it. Null: nothing came with the chat, or nothing was recorded.
   */
  // WHY `peek` (2026-12-21): the Resume screen shows what the next start will do, so it looks without using the value up.
  async carriedModeFor(chat: string, peek = false): Promise<import('./carried-mode').Carried | null> {
    if (!this.#carry.has(chat)) return null;
    const mode = this.#carry.get(chat) ?? null; if (!peek) this.#carry.delete(chat);
    return pickCarried(await this.settingsOf(chat), mode);
  }
  private startWatchingNow(link: Link): void {
    const rep = this.#rep;
    if (!rep) return;
    const clock = this.clock;
    // the watching code wants an interval too; the service's clock has only a timeout, so one is made of repeated timeouts (and works on a virtual clock)
    const wclock = {
      now: () => clock.now(),
      setTimeout: (fn: () => void, ms: number) => clock.setTimeout(fn, ms),
      setInterval: (fn: () => void, ms: number) => { let live = true; let t: { cancel(): void }; const arm = (): void => { t = clock.setTimeout(() => { if (!live) return; fn(); arm(); }, ms); }; arm(); return { cancel: () => { live = false; t.cancel(); } }; },
    };
    const chatOf = (v: string): string | null => rep.describe(Buffer.from(v, 'hex'))?.chatId ?? null;
    const base = makeHostPort({
      app: () => meshHost(),
      chatOfVersion: chatOf,
      hostEntryOfChat: (c) => this.#hostEntries.get(c) ?? null,
      // Destin, watching deck W-13: full parity. A watcher follows a /clear to the chat's new conversation by its version id.
      versionOfChat: (c) => this.#feed?.versionOf(c) ?? null,
      log: (m) => this.o.log('watch-host', { note: m.slice(0, 120) }),   // (follow-after-clear notes and the serving-watch line)
    });
    // WHY the port is wrapped (Destin, move follow-ups): a chat that is this device's by the control log but has no live session here (it was just moved here, or its session ended) must START when another of the person's
    // devices opens it or types into it, instead of refusing what they type. The start is the app's own resume in the background (move-follow.ts ensureRunning); one at a time per chat. watch/** is untouched.
    // WHY `hosted` says nothing when the app has bound no way to start sessions (headless, tests): with nothing to start WITH, a chat with no live session must be answered "not hosted" exactly as before on-demand start existed.
    // (and in front of that: a message a watching device sends again is taken once, however often the chat or the app restarted)
    const port = withSendLedger(withOnDemandStart(base, { chatOf, hosted: (c) => (moveHost() ? this.#hostEntries.get(c) ?? null : null), ensure: (c, by) => this.startForView(c, by), failed: (c) => this.#startFailed.has(c),
      startedAt: (c) => { const app = meshHost(); const id = kindOfChatId(c) === 'claude-code' ? app?.sessionIdForChat(c) : null; return id ? app!.startedAt?.(id) ?? null : null; } }), chatOf, new SendLedger(path.join(this.dir, 'watch-sends.json')));
    port.didNotStart = (v: string) => { const c = chatOf(v); return c ? this.#startFailed.get(c)?.detail : undefined; };
    const names = (): Map<string, string> => new Map(this.roster.activeDevices().map((d) => [toHex(d.deviceId), d.name]));
    this.#watching = startWatching({
      link, port, appVersion: this.o.appVersion ?? 'dev', clock: wclock, log: this.o.log,
      isMember: (hex) => this.roster.signKeyFor(Buffer.from(hex, 'hex')) !== undefined,
      nameOf: (hex) => names().get(hex) ?? hex.slice(0, 8),
      // WHY asked from here: the watching side calls this only while it waits for that computer (no first picture, or late heartbeats)
      client: { reachable: (hex) => { this.deviceOwner.askAgainWhileWaiting(); return this.isOn(hex); } },
    });
    this.startMoverNow(link);
    // events of the chats this device runs reach the devices watching them
    this.#unsubTranscript?.(); this.#unsubTranscript = onTranscriptStart((t) => { this.bg('follow the file a resumed session writes into (the next start does too)', this.adoptSessionFile(t.startedOn ?? '', t.file)); });
    this.#unsubPublish = onSessionPublish((sessionId, seq, push) => {
      if (seq === null) return;
      const chat = meshHost()?.chatIdForSession(sessionId); if (!chat) return;
      // WHY (live bug: the chat showed twice after it came back here): a session of this chat now runs HERE, so a watch tab this device still has of it (from when the chat ran elsewhere) is closed, once per session
      if (!this.#adopted.has(`${sessionId}|${chat}`)) { this.#adopted.add(`${sessionId}|${chat}`); this.bg('close the watch tab of a chat that now runs here', this.adoptWatches(chat, sessionId)); }
      this.noteProvider(chat);
      for (const v of this.watchVersionsOf(chat)) this.#watching?.router.publish(v, seq, push);
    });
    // Destin, watching deck W-13: full parity. The numbers the status bar draws for a chat (context %, branch, session stats) and this device's plan windows, forwarded for chats someone is watching.
    this.#unsubStatus = onHostStatus((data) => {
      const router = this.#watching?.router; const host = meshHost(); if (!router || !host) return;
      const ids = new Set([...Object.keys(data.contextMap ?? {}), ...Object.keys(data.gitBranchMap ?? {}), ...Object.keys(data.sessionStatsMap ?? {}), ...Object.keys(data.permissionModeMap ?? {})]);
      for (const id of ids) {
        const chat = host.chatIdForSession(id);
        for (const v of chat ? this.watchVersionsOf(chat) : []) router.pushStatus(v, { metaRev: this.#metaRev.get(v) ?? 0, contextPercent: data.contextMap?.[id] ?? null, gitBranch: data.gitBranchMap?.[id] ?? null, sessionStats: data.sessionStatsMap?.[id] ?? null, ...(data.permissionModeMap?.[id] ? { permissionMode: data.permissionModeMap[id] } : {}), usage: data.usage ?? null, chatgptUsage: data.chatgptUsage ?? null });
      }
    });
    // WHY (Mesh live check): pin, complete and tags changed on this device must reach a device watching the chat. The change is a counter inside the status push (the watcher reads the values again when it moves).
    this.#unsubMeta = onHostMeta((conversationId) => {
      const router = this.#watching?.router; if (!router) return;
      const chat = `claude-code:${conversationId}`;
      for (const v of this.watchVersionsOf(chat)) {
        if (router.watchersOf(v).length === 0) continue;
        const rev = (this.#metaRev.get(v) ?? 0) + 1; this.#metaRev.set(v, rev);
        router.pushStatus(v, { ...(router.lastStatus(v) ?? {}), metaRev: rev });
      }
    });
  }
  /**
   * WHY (live bug, "Continue here" left the other device's tab frozen): a watcher asks for the chat under the version IT knew. After a takeover the host writes the chat into a NEW child version,
   * so the feed's current version is not the one the watcher joined, and live events published under the feed's version reached nobody (the snapshot was served, the stream never came).
   * Events now go to every version of this chat that has a watcher, plus the feed's current one.
   */
  private watchVersionsOf(chat: string): string[] {
    const out = new Set<string>(); const cur = this.#feed?.versionOf(chat); if (cur) out.add(cur);
    for (const v of this.#watching?.router.watchedVersions() ?? []) if (this.chatOfVersion(v) === chat) out.add(v);
    return [...out];
  }
  /** Counts how often a watched chat's pin / complete / tags / note changed on this device. It rides the status push; a watcher that sees it change reads the values again. */
  readonly #metaRev = new Map<string, number>();
  #unsubMeta: (() => void) | null = null;
  /** "Run it there" (watching deck 2, T-4/T-5): the target side runs THIS device's own take-over; the asker side is `moveChatTo`. */
  private startMoverNow(link: Link): void {
    link.follow(GROUP_MOVE);
    this.startNewChats(link);
    const selfHex = toHex(this.id.deviceId);
    this.#mover = new ChatMover({ presses: this.presses,
      // WHY `now` is the service's clock, like the timers
      self: selfHex, link, needsUpdate: (chat) => this.#newer.has(chat), isMember: (h) => this.isMember(h), setTimeout: (fn, ms) => this.clock.setTimeout(fn, ms), now: () => this.now(), log: this.o.log,
      nameOf: (h) => this.deviceOwner.deviceName(h),
      sending: (h) => this.deviceOwner.heardFrom(h, SENDING_MS),
      port: this.movePort(selfHex),
    });
    // WHY one open per chat, kept apart from the hand-over: it may wait minutes for a device that cannot be reached (open-watch.ts)
    this.#watchOpens = new WatchOpens({
      open: async (chat, windowId, endedSessionId, wanted) => activeMeshUi()?.openChat(chat, windowId ?? undefined, endedSessionId, wanted, true),
      swap: (windowId, ended, sessionId) => meshWatcher()?.endedInto?.(windowId, ended, sessionId),
      runsHere: (chat) => moveHost()?.hasSession(chat) ?? false, finished: () => this.closedForGood,
      paired: async (chat) => stillPaired(await this.chats(chat), chat, (h) => this.isMember(h)),
      after: (ms, fn) => this.clock.setTimeout(fn, ms), log: (e, f) => this.o.log(e, f ?? {}),
    });
    // WHY a note on disk and a start-up pass: a kill between learning of the move and ending the session must still end it (move-follow.ts)
    this.#handOver = new HandOver({
      dir: path.join(this.dir, 'handover'), app: () => moveHost(),
      hold: (chat, to) => { this.#ending.set(chat, this.deviceOwner.deviceName(to) ?? 'another device'); this.noteLeft(chat, to); }, release: (chat) => { this.#ending.delete(chat); },
      initiated: (chat, to) => this.#initiated.get(chat) === to, setTimeout: (fn, ms) => this.clock.setTimeout(fn, ms),
      hostIsHere: async (chat) => { const d = await this.hostChange.decision(chat); return d.versions[d.main]?.host === toHex(this.id.deviceId); },
      // WHY the record goes when the chat moves away: it describes a chat THIS device runs; a leftover would hand a stale provider to a later move back
      // WHY: without it a delete pressed within FILE_QUIET_MS of the hand-over left the words on disk, taking the app's own last writes for an outside program's
      ended: (chat) => this.sessionClosed(chat),
      moved: async (chat) => { meshHost()?.forgetOpen?.(chat); this.#movedAway.delete(chat); this.#providerNoted.delete(chat); await this.#providers.clear(chat); await this.#modelChoices.clear(chat); }, log: (e, f) => this.o.log(e, f ?? {}),
      // the window that showed the chat now watches it on its new device: the same open-to-watch path the menu uses
      // WHY one loop per chat (review F5): a second ask for the same chat while the first still retries joins it instead of starting a parallel loop
      openWatch: (chat, windowId, endedSessionId) => this.#watchOpens!.open(chat, windowId, endedSessionId), openPending: (chat) => this.#watchOpens?.pending(chat) ?? false,
    });
    this.bg('finish the sessions of chats that moved to another device (a kill left a note)', this.#handOver.resume());
  }
  /** Starting a new chat on another device (new-chat.ts). */
  #newChats: NewChats | null = null;
  get newChats(): NewChats | null { return this.#newChats; }
  private startNewChats(link: Link): void {
    link.follow(GROUP_NEW_CHAT);
    this.#newChats?.stop();
    const file = path.join(this.dir, 'new-chats.json');
    this.#newChats = new NewChats({
      self: toHex(this.id.deviceId), link, isMember: (h) => this.isMember(h), setTimeout: (fn, ms) => this.clock.setTimeout(fn, ms), now: () => this.now(), log: this.o.log, sending: (h) => this.deviceOwner.heardFrom(h, SENDING_MS),
      store: {
        load: async () => { const got = await loadKept(file, (v) => (Array.isArray(v) ? v as NewChatRecord[] : undefined)); return got && got !== 'damaged' ? got.value : []; },
        save: (records) => saveKept(file, records),
      },
      port: {
        offer: async () => (this.removedHere() ? null : (await moveHost()?.newChatOffer?.()) ?? null),
        start: async (wish) => { const app = moveHost(); return app && this.#feed && !this.removedHere() ? startNewHere(app, wish) : { ok: false, reason: 'not-available' }; },
        claim: (chat) => this.claimNewChat(chat),
        abandon: async (chat) => {
          const app = moveHost();
          // (asked twice: the second ask forces a program that would not end)
          try { await app?.endSession(chat); } catch { await app?.endSession(chat); }
          this.#untouched.add(chat); this.watchUntouched(); // (a claim that got half way must not leave a row for it)
        },
      },
    });
    this.bg('look after chats started here that have no message yet', this.#newChats.startedChats().then((chats) => { for (const c of chats) this.#untouched.add(c); this.watchUntouched(); }));
  }
  /** Chats started here for another device with nothing typed yet. One that ends like that is marked, so no device lists it (there is nothing to open). */
  readonly #untouched = new Set<string>();
  #untouchedTimer: { cancel(): void } | null = null;
  private watchUntouched(): void {
    if (this.#untouchedTimer || this.#untouched.size === 0 || this.stopped) return;
    this.#untouchedTimer = this.clock.setTimeout(() => {
      void this.lookAtUntouched().catch(() => this.o.log('untouched-look-failed')).finally(() => { this.#untouchedTimer = null; this.watchUntouched(); });
    }, UNTOUCHED_LOOK_MS);
  }
  private async lookAtUntouched(): Promise<void> {
    const ctl = this.#ctl; const app = meshHost(); if (!ctl || !app) return;
    for (const chat of [...this.#untouched]) {
      if (this.hasChatFile(chat)) { this.#untouched.delete(chat); continue; }
      if (app.sessionIdForChat(chat) || this.#ending.has(chat)) continue;
      // moved to another device: that one looks after it now
      const d = await this.hostChange.decision(chat); const host = d.versions[d.main]?.host;
      if (typeof host === 'string' && host !== toHex(this.id.deviceId)) { this.#untouched.delete(chat); continue; }
      try { await ctl.flag(chat, NEVER_USED_FLAG, true); await this.onControlChanged(chat); this.#untouched.delete(chat); }
      catch { this.o.log('untouched-mark-failed'); /* benign: tried again at the next look; the others are still looked at */ }
    }
  }
  /** A new chat is on its way to a tab in this window: keep trying until it is there (open-watch.ts). */
  openLater(chat: string, windowId: number | null): void { this.bg('show a chat started on another device', this.#watchOpens?.open(chat, windowId) ?? Promise.resolve()); }
  /** A chat just started here has no file and so no claim yet: name its version and say it runs here, so the device that asked can watch it at once. */
  private async claimNewChat(chat: string): Promise<string | null> {
    const feed = this.#feed; const ctl = this.#ctl; const hc = this.#hostChange; if (!feed || !ctl || !hc) return null;
    const version = await feed.adopt(chat, kindOfChatId(chat));
    const host = (await hc.decision(chat)).control.host;
    if (host === null) await ctl.claim(chat, { head: { segment: 0, lines: 0, hash: initAdapterState(defaultChainSeeds({ chatId: chat, version: Buffer.alloc(0), segment: 0 })).chain }, ranHere: true });
    else if (host !== toHex(this.id.deviceId)) return null;
    await this.onControlChanged(chat);
    if (!this.#hostEntries.get(chat)) return null;
    this.#untouched.add(chat); this.watchUntouched();
    return version;
  }
  /** True for a chat that has a claim and not one line anywhere (started from another device, never typed in). */
  async nothingSaid(chat: string): Promise<boolean> {
    await this.chatFeedPoke();
    return (await this.chats(chat)).find((r) => r.chatId === chat)?.empty === true;
  }
  /** Chats whose session here is being ended because they run elsewhere now -> the name to say. */
  readonly #ending = new Map<string, string>();
  /** What the mover asks of this device, as the one giving a chat away or the one receiving it. */
  private movePort(selfHex: string): MoveTargetPort {
    const hostNow = async (chat: string): Promise<string | null> => { const d = await this.hostChange.decision(chat); const h = d.versions[d.main]?.host; return typeof h === 'string' ? h : null; };
    const chosen = async (chat: string, wish: MoveWish): Promise<void> => {
      // WHY written BEFORE the start: the start reads them, and so does any later on-demand start on this device (an assistant chat is never started on another provider)
      if (wish.model) await this.#modelChoices.set(chat, wish.model);
      // (never over the provider of a model that was picked for this chat here)
      if (wish.prov && (wish.model || !(await this.#modelChoices.get(chat)))) { await this.#providers.set(chat, wish.prov); this.#providerNoted.add(chat); }
    };
    const start = async (chat: string, from: string, wish: MoveWish): Promise<PortAnswer> => {
      await chosen(chat, wish);
      let thrown: string | undefined;
      const go = (): Promise<boolean> => this.startChatHere(chat, wish.talk ? { talkOnly: true, filesOn: this.deviceOwner.deviceName(from) } : undefined).catch((e: unknown) => { thrown = e instanceof Error ? e.message : String(e); return false; });
      // WHY one second try and no more: what may pass by itself does; `ensureRunning` runs one start per chat at a time
      const ok = await go() || await go();
      if (ok) { this.clearStartFailed(chat); return { ok: true }; }
      const full = this.#noRoom.get(chat);
      if (full !== undefined) {
        // (kept here as "this device"; the answer goes to another computer, so it names this one)
        await this.noteStartFailed(chat, noRoomWords(full), from);
        return { ok: false, reason: 'cannot-start', detail: noRoomWords(full, this.deviceOwner.deviceName(toHex(this.id.deviceId)) ?? this.o.deviceName) };
      }
      const detail = this.#noStart.get(chat) ?? moveHost()?.startFailure?.(chat) ?? thrown ?? 'No session appeared on this device in time.';
      await this.noteStartFailed(chat, detail, from);
      return { ok: false, reason: 'cannot-start', detail };
    };
    const refusalOf = (e: unknown): MoveRefusal => { const m = e instanceof Error ? e.message : ''; return m.startsWith('no-such-chat') ? 'chat-not-found' : m.startsWith('checking') ? 'chat-checking' : m.startsWith('chat-body-on-no-device-that-is-on') ? 'chat-unreachable' : m.startsWith('chat-too-big') ? 'chat-too-big' : m.startsWith('claude-missing') ? 'claude-missing' : m.startsWith('signed-out') ? 'signed-out' : m.startsWith('agy-') ? m.slice(0, m.indexOf(':')) as MoveRefusal : 'error'; };
    /** The chat has moved here by now, so a close that arrives while it starts ends what was started. */
    const startUnlessClosed = async (chat: string, from: string, wish: MoveWish): Promise<PortAnswer> => {
      // (the start is the one this press asked for: a close pressed after it ends it, even one that was on its way while the program came up)
      if (wish.act) meshHost()?.takingOver?.(chat, wish.act);
      const run = start(chat, from, wish).then(async (r) => {
        if (!r.ok) meshHost()?.takingOver?.(chat, null);
        if (this.presses.get(wish.press)?.closed && moveHost()?.hasSession(chat)) await moveHost()!.endSession(chat);
        return r;
      });
      // WHY answered at the tab and not at the program's first report (DECISIONS round 15, "a moved chat opens right away"): the chat is here and shows that it is starting; a failure is told from the chat's own state
      let done: PortAnswer | undefined;
      const ran = run.then((r) => (done = r));
      while (!done && !moveHost()?.hasSession(chat)) await Promise.race([ran, new Promise<void>((next) => { this.clock.setTimeout(next, TAB_STEP_MS); })]);
      if (done) return done;
      this.bg('start a chat that arrived', ran);
      return { ok: true };
    };
    const port: MoveTargetPort = {
      hostNow,
      runsHere: (chat) => moveHost()?.hasSession(chat) ?? false,
      fresh: async (chat) => {
        // (a built-in chat's file has a first line from the start, so it is never "nothing said"; the other two can be started new under the same id)
        if (chat.startsWith('native:') || !(await this.nothingSaid(chat))) return null;
        let facts = (await moveHost()?.freshFacts?.(chat)) ?? this.#fresh.get(chat) ?? null;
        // WHY: nothing is written yet, so this is the only word on the folder, and No folder travels as "none", never as this device's path
        if (facts?.cwd && this.projectOwner.isNoFolder(facts.cwd)) facts = { ...facts, cwd: null };
        if (facts) this.#fresh.set(chat, facts);
        return facts;
      },
      startUnderWay: (chat) => this.#starting.has(chat),
      replyRunning: (chat) => moveHost()?.replyRunning(chat) ?? false,
      replyWhy: (chat) => moveHost()?.replyWhy?.(chat) ?? '',
      messageWaiting: (chat) => moveHost()?.messageWaiting(chat) ?? false,
      providerOf: (chat) => moveHost()?.providerOf(chat) ?? null,
      savedProvider: (chat) => this.#providers.get(chat),
      modeOf: (chat) => moveHost()?.modeOf?.(chat) ?? null,
      // WHY the feed is poked first (in finalTranscriptOf): whatever the program wrote to the chat's file must be in the store before the last line is named
      finalOf: (chat) => this.handOverCopy(chat),
      sizeOf: (chat) => this.weigh(chat),
      endSession: async (chat) => { const r = (await moveHost()?.endSession(chat)) ?? { windowId: null }; if (r.sessionId !== undefined) this.sessionClosed(chat); return r; },
      handOver: async (chat, to, fin, mode) => {
        const entry = await this.hostChange.handOver(chat, to, fin, mode);
        if (!entry) return null;
        this.o.log('hand-over-written', { chat: chat.slice(chat.indexOf(':') + 1, chat.indexOf(':') + 9), lines: fin.lines });   // (ids cut short, counts only, no chat words)
        await this.onControlChanged(chat);
        return entry;
      },
      reopen: async (chat) => { await this.startChatHere(chat); },
      gone: (chat, to, windowId, sessionId, askedHere) => {
        this.noteLeft(chat, to);
        this.bg('forget what belonged to a chat that moved away', Promise.all([this.#providers.clear(chat), this.#modelChoices.clear(chat)]).then(() => { this.#providerNoted.delete(chat); }));
        if (sessionId === undefined) return;
        // WHY later for a move asked here: asked now, the other device would be told to start the chat before it answered whether it can
        if (askedHere) this.#owedTabs.set(chat, { windowId, sessionId });
        else this.bg('show a moved chat where it runs now', this.#watchOpens!.open(chat, windowId, sessionId));
      },
      offer: async (chat) => {
        const copy = this.#copyAnswers.get(chat);
        if (copy !== undefined) { this.#copyAnswers.delete(chat); return copy; }
        const row = (await this.chats(chat)).find((r) => r.chatId === chat);
        // assistant chats only: a Claude Code chat's models are the same names on every device
        if (!row || !byKind(row.runtime, { 'claude-code': false, native: true, antigravity: false })) return undefined;
        const offer = await moveHost()?.offer?.();
        if (!offer?.catalog.length) return undefined;
        return JSON.stringify(offer);
      },
      ready: async (chat, fin, wish) => {
        if (wish.fresh) this.#fresh.set(chat, wish.fresh);   // before the row is read: it is what gives an empty chat its folder and model here
        const row = (await this.chats(chat)).find((r) => r.chatId === chat);
        if (!row || row.deleted) return 'chat-not-found';
        if (wish.copy) { this.#copyAnswers.set(chat, await this.projectOwner.copyStep(chat, wish.copy)); return 'project-missing'; }
        // WHY here, before the hand-over: an old copy of this chat that will not end would fail the start AFTER the chat had moved, so the person was told "Something went wrong" about a move that happened
        try { await this.#endStaleSession(chat); } catch { return 'error'; /* benign: nothing is taken, and the move says so */ }
        const here = !row.project || await (this.o.projectIsHere ?? ((x: string) => this.projectIsHereFor(x)))(row.project);
        const run = { ...(await this.#wished(chat, row, wish)), cwd: await this.localProjectFolder(row.project), runtime: row.runtime, chat };
        // WHY once per press: a move asks before it copies, before the old program quits and after; only the last lines can have changed since
        const press = wish.press ? this.presses.of(chat, wish.press) : undefined;
        const question = JSON.stringify([run.model, run.provider, run.cwd, run.runtime, wish.talk, here]);
        if (press?.can !== question) {
          // WHY a missing project folder refuses by name: the chat would be run by a device that cannot work where it was working
          if (!here) {
            // (the model is asked about FIRST, so nothing is copied for a chat that then cannot start)
            const also = await moveHost()?.canStart({ ...run, talkOnly: true });
            if (wish.talk) { const why = moveHost() ? also : 'cannot-start' as const; if (why) return why; }
            else return also === 'model-missing' ? also : 'project-missing';
          } else {
            // WHY the app is asked BEFORE anything is written (Destin: "if the target cannot start it ... the move is refused before commit"): sign-in and model are only known to the app
            const refusal = await moveHost()?.canStart(run);
            if (refusal) return refusal;
          }
          if (press) press.can = question;
        }
        if (!fin) return null;
        const free = await this.tooLittleRoom(chat, wish.size);
        if (free !== null) { this.#copyAnswers.set(chat, String(free)); return 'no-room'; }
        // (a copy left open here is closed when the chat arrives; a reply it is still writing is waited for)
        if (moveHost()?.hasSession(chat) && moveHost()!.replyRunning(chat)) { this.o.log('move-reply-running', { chat: chat.slice(-8), why: moveHost()!.replyWhy?.(chat) ?? '' }); return 'reply-running'; }
        for (const until = this.now() + HELD_WAIT_MS; !(await this.hostChange.holds(chat, fin));) {
          if (this.now() >= until) return 'chat-arriving';
          await new Promise<void>((done) => { this.clock.setTimeout(done, NEWS_STEP_MS); });
        }
        if (wish.press) this.presses.of(chat, wish.press).ready = true;
        return null;
      },
      // WHY apart from `ready`: the owner holds the chat while `ready` is asked, and a fetch can take minutes
      prepare: async (chat, wish) => {
        if (wish.fresh) this.#fresh.set(chat, wish.fresh);
        const why = await port.ready(chat, null, wish);
        if (why) return why;
        const done = await this.sideFilesAhead(chat, wish.press);
        return this.presses.refusal(wish.press) ?? (done ? null : 'chat-arriving');
      },
      cancelPrepare: (chat, press) => {
        const a = this.#sideAhead.get(chat);
        if (a && a.wanted.has(press) && [...a.wanted].every((p) => this.presses.refusal(p))) { a.stop.abort(); this.#sideAhead.delete(chat); }
      },
      yours: async (chat, entry, from, wish) => {
        // WHY timed step by step: how long an arrival takes, and where, can only be read on two real computers
        let at = this.now(); const took: Record<string, number> = {};
        const step = (name: string): void => { took[name] = this.now() - at; at = this.now(); };
        if (wish.fresh) this.#fresh.set(chat, wish.fresh);
        await this.#side?.owe(chat, from);
        for (const until = this.now() + HELD_WAIT_MS; !(await this.hostChange.decision(chat)).isReady(entry);) {
          if (this.now() >= until) return { ok: false, reason: 'chat-checking' };
          await new Promise<void>((done) => { this.clock.setTimeout(done, NEWS_STEP_MS); });
        }
        // WHY waited out: 'pending' is copies still being compared (this device writes some of those comparisons itself), not "someone else's"
        await this.onControlChanged(chat);
        for (const until = this.now() + HELD_WAIT_MS; (await hostNow(chat)) === 'pending' && this.now() < until;) await new Promise<void>((done) => { this.clock.setTimeout(done, NEWS_STEP_MS); });
        const holder = await hostNow(chat);
        if (holder !== selfHex) return { ok: false, reason: holder === 'pending' ? 'chat-checking' : 'stale' };
        step('newsMs');
        this.#takeOvers++;
        let closed: { windowId: number | null; sessionId?: string } | undefined;
        try {
          await this.#endStaleSession(chat);
          // WHY closed first: a session open here from before writes a file the chat has moved past; it must be gone before this device's program starts
          if (wish.start && moveHost()?.hasSession(chat)) closed = await moveHost()!.endSession(chat);
          await this.onControlChanged(chat);
          // a move is a person's press: a copy left open here must not keep the chat waiting for it to close
          if (this.hostStatus(chat)?.outcome === 'waiting') await this.placeForPress(chat);
          step('readyMs');
          const inPlace = await this.sideFilesBeforeStart(chat, SIDE_FILES_ANSWER_MS, { entry, from });
          step('sideFilesMs');
          // WHY the "can you run it" yes is counted from now: the asker asks again, and that start is still the one it expects
          if (!inPlace && wish.start) return { ok: false, reason: 'chat-checking' };
          // WHY only for a press this device said yes to and that still lives: a hand-over nobody is waiting on must not start a program (the chat starts when opened). Said `ok`: it HAS moved, and a close after that only ends it
          const press = this.presses.get(wish.press);
          if (!wish.start || !press?.ready || press.closed) return { ok: true };
          // (a later press on a third device may have taken it on while its files were looked at)
          if ((await hostNow(chat)) !== selfHex) return { ok: false, reason: 'stale' };
          const r = await startUnlessClosed(chat, from, wish);
          step('startMs');
          return r;
        } finally {
          this.#takeOvers--; this.o.log('move-arrive-steps', { chat: chat.slice(-8), ...took });
          // WHY: taken onward before this device's program was up, the tab just closed has no one else to replace it (giving found nothing running)
          const at = closed?.sessionId === undefined ? selfHex : await hostNow(chat);
          if (at !== selfHex && at !== null && at !== 'pending' && !moveHost()?.hasSession(chat)) this.bg('show a chat taken onward', this.#watchOpens?.open(chat, closed!.windowId, closed!.sessionId) ?? Promise.resolve());
        }
      },
      take: async (chat, wish) => {
        if (wish.fresh) this.#fresh.set(chat, wish.fresh);
        const ran = (await this.chats(chat)).find((r) => r.chatId === chat)?.hostDevice;
        if (ran) await this.#side?.owe(chat, ran);
        try { await this.takeOver(chat, { reason: 'chip', knowing: true, ...(wish.press ? { press: wish.press } : {}) }); } catch (e) {
          const off = this.presses.refusal(wish.press); if (off) return { ok: false, reason: off };
          if (!(e instanceof Error && e.message.startsWith('already-host'))) return { ok: false, reason: refusalOf(e) };
        }
        if (this.hostStatus(chat)?.outcome === 'waiting') await this.placeForPress(chat);
        // (a press that follows a hand-over whose files are still coming: the screen shows "still arriving" and asks again)
        if (wish.start && !(await this.sideFilesBeforeStart(chat, HELD_WAIT_MS))) return { ok: false, reason: 'chat-arriving' };
        if (!wish.start) return { ok: true };
        const off = this.presses.closedOff(wish.press);
        return off ? { ok: false, reason: off } : startUnlessClosed(chat, selfHex, wish);
      },
    };
    return port;
  }
  /** WHY not before the program is up: one that exits at once leaves no tab of its own, and the watch tab is where the failure is shown. */
  private async adoptWatches(chat: string, sessionId: string): Promise<void> {
    const settling = moveHost()?.settling?.(sessionId);
    if (settling && (await settling) === false) { this.#adopted.delete(`${sessionId}|${chat}`); return; }
    meshWatcher()?.closeWatchesOf?.(chat, sessionId); this.shownHere(chat, sessionId);
  }
  /** Chats this device was to start and could not, until a start works. WHY memory only: after a restart the chat simply starts when opened. */
  readonly #startFailed = new Map<string, { detail: string; signedOut: boolean; missing?: MissingToStart; from: string | null }>();
  async noteStartFailed(chat: string, detail: string, from: string | null): Promise<void> {
    const why = await moveHost()?.signInRefusal?.(kindOfChatId(chat));
    const missing = why === 'claude-missing' || why === 'agy-missing' || why === 'agy-signed-out' ? why : undefined;
    this.#startFailed.set(chat, { detail, signedOut: why === 'signed-out', ...(missing ? { missing } : {}), from: from === toHex(this.id.deviceId) ? null : from ?? this.#startFailed.get(chat)?.from ?? null });
    this.o.onChatsChange?.();
    for (const v of this.watchVersionsOf(chat)) this.#watching?.router.notStarted(v);
  }
  clearStartFailed(chat: string): void { if (this.#startFailed.delete(chat)) this.o.onChatsChange?.(); }
  async startFailedOf(chat: string): Promise<{ version: string; detail: string; signedOut: boolean; missing?: MissingToStart; from: string | null } | null> {
    if (moveHost()?.hasSession(chat)) { this.#startFailed.delete(chat); return null; }
    const f = this.#startFailed.get(chat);
    return f ? { ...f, version: (await this.hostChange.decision(chat)).main ?? '' } : null;
  }
  /** Fetches of the files beside a chat that a start is waiting for, by chat; `entry` is the hand-over that began it, `until` when the start stops waiting. */
  readonly #sideComing = new Map<string, { entry: string; done: boolean; until: number; gone: Promise<void> }>();
  /** Fetches made before a hand-over, by chat. `ok`: everything came. */
  readonly #sideAhead = new Map<string, { /** the press it was last asked for */ press: string | undefined; /** every press that asked: a Cancel stops it only when none is left */ wanted: Set<string | undefined>; since: number; started: number; tries: number; doneAt?: number; ok: boolean; passing: boolean; gone: Promise<void>; stop: AbortController }>();
  private async waited(gone: Promise<void>, ms: number): Promise<void> {
    let t: { cancel(): void } | undefined;
    await Promise.race([gone, new Promise<void>((done) => { t = this.clock.setTimeout(done, ms); })]);
    t?.cancel();
  }
  /** The files beside a chat, helpers' work first, taken from the device that still runs it. False: still coming, ask again. True: hand over (`ok` says whether they came; what did not is owed). */
  private async sideFilesAhead(chat: string, press?: string): Promise<boolean> {
    let ahead = this.#sideAhead.get(chat);
    const wanted = ahead?.wanted ?? new Set<string | undefined>();
    wanted.add(press);
    // WHY a later press does not join a fetch that has been out a while: a request the other device never answered (it restarted with it in hand) is only given up on after many seconds, and a new one is answered at once.
    // Two presses at the same moment share one: a restart would leave the first "still arriving".
    if (ahead && ahead.doneAt === undefined && ahead.press !== press && this.now() - ahead.started > (this.o.sideFirstAnswerMs ?? SIDE_FIRST_ANSWER_MS)) { ahead.stop.abort(); ahead = undefined; }
    if (ahead) ahead.press = press;
    if (ahead?.doneAt !== undefined && this.now() - ahead.doneAt > SIDE_AHEAD_KEPT_MS) ahead = undefined;
    // (a fetch that failed is made again a few times: one dropped connection must not send the chat over without its files)
    const again = !!ahead && ahead.doneAt !== undefined && ahead.passing && ahead.tries < SIDE_AHEAD_TRIES && this.now() - ahead.since < SIDE_AHEAD_LIMIT_MS;
    const first = !ahead;
    if (!ahead || again) {
      const from = (await this.chats(chat)).find((r) => r.chatId === chat)?.hostDevice;
      if (!from || from === toHex(this.id.deviceId) || !this.#side) return true;
      const next = { press, wanted, since: ahead?.since ?? this.now(), started: this.now(), tries: (ahead?.tries ?? 0) + 1, doneAt: undefined as number | undefined, ok: false, passing: false, gone: Promise.resolve(), stop: new AbortController() };
      next.gone = this.#side.prefetchSideFiles(chat, from, next.stop.signal)
        .then((r) => { next.ok = r.ok; next.passing = !r.ok && SIDE_PASSING.has(r.reason); }, () => undefined /* benign: said by the fetch itself */).finally(() => { next.doneAt = this.now(); });
      this.#sideAhead.set(chat, ahead = next);
    }
    // WHY a limit under the screen's own: after it the move goes ahead, and the start waits for what is left
    if (ahead.doneAt === undefined && this.now() - ahead.since < SIDE_AHEAD_LIMIT_MS) {
      await this.waited(ahead.gone, first ? this.o.sideFirstAnswerMs ?? SIDE_FIRST_ANSWER_MS : SIDE_FILES_ANSWER_MS);
      if (ahead.doneAt === undefined) return false;
    }
    // WHY no test of the link here: the hand-over itself needs the device that runs the chat, so over a silent link it stays there
    return ahead.doneAt === undefined || !ahead.passing || ahead.tries >= SIDE_AHEAD_TRIES || this.now() - ahead.since >= SIDE_AHEAD_LIMIT_MS;
  }
  /** Helpers' work and attachments, fetched before the program starts. False: still coming, so the start waits. After the limit it goes on; the fetch does too. */
  private async sideFilesBeforeStart(chat: string, waitMs: number, began?: { entry: string; from: string }): Promise<boolean> {
    let coming = this.#sideComing.get(chat);
    // WHY one fetch for every press of one hand-over: asking again must not start it over, nor wait a second limit
    if (began && coming?.entry !== began.entry) {
      const ahead = this.#sideAhead.get(chat); this.#sideAhead.delete(chat);
      // WHY always short: the chat is here now and takes no message until it starts, and what has not come is owed and added under it
      const waitedOut = !!ahead && ahead.doneAt === undefined;
      // WHY stopped: it only fills our own copy and holds the turn; the fetch below is written down as owed and puts files in place, keeping what has arrived
      if (waitedOut) ahead.stop.abort();
      const next = { entry: began.entry, done: false, until: this.now() + SIDE_CATCH_UP_MS, gone: Promise.resolve() };
      next.gone = this.fetchSideFiles(chat, began.from)
        .then((r) => {
          if (r.ok) return;
          this.o.log('move-side-files-missing', { reason: r.reason, files: r.missing.files });
          // attached files are asked for again at once: they are looked up, never put into a running program's folders
          void this.fetchAttached(chat);
        })
        .catch((e) => { this.o.log('move-side-files-failed', { reason: e instanceof Error ? e.message.slice(0, 40) : 'error' }); /* benign: the chat runs without them */ })
        .finally(() => { next.done = true; });
      this.#sideComing.set(chat, coming = next);
    }
    if (!coming || coming.done || this.now() >= coming.until) return true;
    await this.waited(coming.gone, Math.min(waitMs, coming.until - this.now()));
    return coming.done || this.now() >= coming.until;
  }
  /** The window starts this chat itself: has its wait for the files ended? */
  filesInPlace(chat: string): Promise<boolean> { return this.sideFilesBeforeStart(chat, SIDE_FILES_ANSWER_MS); }
  /** Chats this device was ASKED to start without their project ("Talk here; files stay there"), with the name of the device the files are on (null: not known). Only for the length of one start. */
  readonly #talkAsked = new Map<string, string | null>();
  readonly #forceRestricted = new Set<string>();
  /**
   * Everything that could refuse a talk-only start, asked BEFORE the chat is taken over (model here, signed in, scratch folder creatable): null = this device can start it; else the app's own named reason.
   * WHY before: after the takeover the chat is this device's; a refusal then would leave it running nowhere.
   */
  async talkOnlyPreflight(chat: string, pick?: { model: string; provider: string | null }): Promise<'chat-not-found' | StartRefusal | null> {
    const row = (await this.chats(chat)).find((r) => r.chatId === chat);
    if (!row || row.deleted) return 'chat-not-found';
    const app = moveHost(); if (!app) return 'cannot-start';
    return (await app.canStart({ chat, cwd: await this.localProjectFolder(row.project), runtime: row.runtime, ...(pick ?? await this.#chatModel(chat, row)), talkOnly: true })) ?? null;
  }
  /** Does the control log say the chat's running version is talk-only right now? Read fresh. Throws when the log cannot be read. */
  /**
   * WHY ONE decision for every start that does not come through the Mesh's own start (round 4: the window's "Continue here" and the Resume list start the chat themselves and carried no note): from the control log,
   * a chat that is talk-only gets the talk-only start while its project is missing here, and the "files are back" note ONCE (then `talk-only off`, written by `after`) when the project is here. Null: nothing special.
   */
  async windowStartPlan(chat: string, projectHere: boolean): Promise<{ talkOnly: true; note: string } | { talkOnly: false; note: string; after: () => Promise<void> } | { refuse: true } | null> {
    const row = (await this.chats(chat)).find((r) => r.chatId === chat);
    if (!row) return null;   // a chat the Mesh does not know: an ordinary start, nothing changes
    if (!row.logicalVersions?.some((v) => v.main && v.talkOnly)) return projectHere ? null : { refuse: true };   // WHY: never the home folder with every tool (reviewer round 5); the screens offer "Continue on this device"
    return projectHere ? { talkOnly: false, note: FILES_BACK_NOTE, after: () => this.writeTalkOnly(chat, false) } : { talkOnly: true, note: talkOnlyNote(null) };
  }
  private async talkOnlyOn(chat: string): Promise<boolean> { const d = await this.hostChange.decision(chat); return d.versions[d.main]?.talkOnly === true; }
  /** Write `talk-only on/off` for the chat's running version (named by its stableId, design 5.4 rule 13). */
  private async writeTalkOnly(chat: string, on: boolean): Promise<void> {
    const ctl = this.#ctl; if (!ctl) throw new Error('the control log is not running');
    const d = await this.hostChange.decision(chat);
    await ctl.talkOnly(chat, on, d.versions[d.main]?.stableId ?? null);
  }
  /**
   * Start the chat as a session here, in the background, when this device is its host and none runs. Used after a move and when another device first opens a chat that has no live session here.
   * `talkOnly: true` = the person chose "Talk here; files stay there": the chat may start although its project is not on this device (scratch folder, no tools, a note to the assistant, `talk-only on` in the control log).
   * WHY without that flag a missing project is a refusal and not a start: the old behaviour (home folder, or a fresh empty chat under the same id) was a silent wrong answer.
   * `filesOn` is the name of the device that has the files (for the assistant's note only).
   */
  /**
   * The model and provider this chat runs on, for starting it here: what was picked for it on this device, else what its own record says, else what is remembered about it.
   * `version`: read that copy's record (another version of the chat).
   */
  async #chatModel(chat: string, row: Awaited<ReturnType<MeshService['chats']>>[number], version?: string): Promise<{ model: string | null; provider: string | null; unsure?: true }> {
    const picked = version ? null : await this.#modelChoices.get(chat);
    const saved = await this.#providers.get(chat);
    if (!picked && byKind(row.runtime, { 'claude-code': false, native: true, antigravity: false })) {
      const v = version ? row.versions.find((x) => x.version === version)
        : row.versions.find((x) => x.writer === row.hostDevice) ?? [...row.versions].sort((a, b) => b.lines - a.lines)[0];
      // benign when the lines are not here yet: what is remembered below answers
      const lines = v ? await this.chatLines(v.version, 0, v.lines).catch(() => [] as Buffer[]) : [];
      const rec = recordedPick(lines);
      // (what is remembered came from the device that ran it, while it ran, so it may stand in for a provider the record does not name)
      if (rec) return rec.provider || saved ? { model: rec.model, provider: rec.provider ?? saved } : { model: rec.model, provider: null, unsure: true };
    }
    return { model: picked ?? row.model, provider: saved };
  }

  /** The model a move would start the chat on here: what the request picked, else what was picked for it on this device, else the chat's own (with the giving device's provider). */
  async #wished(chat: string, row: Awaited<ReturnType<MeshService['chats']>>[number], wish: MoveWish): Promise<{ model: string | null; provider: string | null }> {
    if (wish.model) return { model: wish.model, provider: wish.prov };
    const own = await this.#chatModel(chat, row);
    return (await this.#modelChoices.get(chat)) ? own : { model: row.model ?? own.model, provider: wish.prov ?? own.provider };
  }

  /** The model picked for this chat on this device, if any. */
  async pickedModel(chat: string): Promise<string | null> { return (await this.#modelChoices.get(chat)) ?? null; }

  /** Can this device run an assistant chat on its own model (or on `pick`)? `unknown`: not an assistant chat, or its model is not known here yet. */
  async bindingHere(chat: string, pick?: { providerId: string; modelId: string }, version?: string): Promise<{ state: 'ok'; binding: { providerId: string; modelId: string } } | { state: 'missing' | 'unknown' }> {
    const row = (await this.chats(chat)).find((r) => r.chatId === chat);
    const app = moveHost();
    if (!row || !byKind(row.runtime, { 'claude-code': false, native: true, antigravity: false }) || !app?.nativeBinding) return { state: 'unknown' };
    const want = pick ? { model: pick.modelId, provider: pick.providerId } : await this.#chatModel(chat, row, version);
    if (!want.model || !want.provider) return { state: 'unsure' in want ? 'missing' : 'unknown' };
    const binding = await app.nativeBinding(want.model, want.provider);
    return binding ? { state: 'ok', binding } : { state: 'missing' };
  }

  /** A Claude Code chat whose model Claude Code here would not take: the person is asked for one before anything moves. */
  async claudeModelMissing(chat: string): Promise<boolean> {
    const row = (await this.chats(chat)).find((r) => r.chatId === chat); const app = moveHost();
    if (!row || row.runtime !== 'claude-code' || !app?.claudeModelHere) return false;
    const { model } = await this.#chatModel(chat, row);
    return !!model && !(await app.claudeModelHere(model, await this.localProjectFolder(row.project)));
  }

  /** The person picked a model for this chat here (this device lacks the chat's own): every later start on this device uses it. */
  async chooseModel(chat: string, pick: { providerId?: string; modelId: string }): Promise<void> {
    await this.#modelChoices.set(chat, pick.modelId);
    if (pick.providerId) { await this.#providers.set(chat, pick.providerId); this.#providerNoted.add(chat); }
  }

  /**
   * Did a person close this open? True from the moment they press here, and from the control log on disk (so it holds right after a restart, before the marks are read again).
   * With meshHost().latestOpen this is all there is to know about a chat: see session-opens.ts.
   */
  async isOpenClosed(chat: string, open: string | null | undefined): Promise<boolean> {
    if (!open) return false;
    if (this.#closedHere.has(`${chat}|${open}`)) return true;
    for (const [name, on] of Object.entries((await this.#hostChange?.decision(chat))?.control.flags ?? {})) {
      if (on && name.startsWith(CLOSED_PREFIX) && closeMark(name).open === open && !(await this.usedSince(chat, closeMark(name)))) return true;
    }
    return false;
  }
  /** Was this close made without knowing of a message somebody else has since sent here? Then it ends nothing: a chat in use never disappears by itself. */
  private async usedSince(chat: string, m: CloseMark): Promise<boolean> { return m.said !== undefined && !!(await meshHost()?.usedSince?.(chat, m.open, m.said, m.by ?? '')); }
  readonly #closedHere = new Set<string>();
  /**
   * A watching device opened or used the chat. THE ONE RULE: a program is started only by something the person did (they opened it from a list, `open`; they sent it something, `message`), never by a view looking,
   * waking or reconnecting. A view of an open that was closed is told so. A message restarts a program that died by itself as the SAME open, unless that open was closed.
   */
  private async startForView(chat: string, by: Asker): Promise<StartAnswer> {
    const app = meshHost();
    // (running, or a start somebody else asked for is under way: joined, and nothing is decided here)
    if (app?.sessionIdForChat(chat) != null || this.#starting.has(chat)) return (await this.startChatHere(chat)) ? 'run' : 'down';
    if (by.old) return 'too-old';
    if (by.act === 'open') return (await this.startChatHere(chat)) ? 'run' : 'down';
    if (await this.isOpenClosed(chat, await app?.latestOpen?.(chat))) return 'closed';
    if (by.act === 'look') return 'down';
    app?.restarting?.(chat, true);
    try { return (await this.startChatHere(chat)) ? 'run' : 'down'; } finally { app?.restarting?.(chat, false); }
  }
  startChatHere(chat: string, o?: { talkOnly?: boolean; filesOn?: string | null; restricted?: boolean }): Promise<boolean> {
    // WHY one start per chat at a time, and options never mixed (R5 review): the asked/restricted marks below belong to ONE start. A second call with the SAME options simply shares the running start's answer; one with DIFFERENT options
    // waits for it and then makes its own start (which finds the chat already running if the first one worked, and answers true then).
    // WHY: a chat being given away must not get a program again (a watcher's open would start one)
    const to = this.#mover?.sendHeld(chat) ?? null;
    this.#noStart.delete(chat);
    if (to !== null) { this.#noStart.set(chat, `This chat is being moved to ${to}.`); this.o.log('start-refused', { chat: chat.slice(-8), why: 'being moved' }); return Promise.resolve(false); }
    const key = `${o?.talkOnly ? 1 : 0}${o?.restricted ? 1 : 0}`;
    const flying = this.#starting.get(chat);
    if (flying && flying.key === key) return flying.run;
    const go = (): Promise<boolean> => {
      if (o?.talkOnly) this.#talkAsked.set(chat, o.filesOn ?? null);
      // WHY (R5): restricted = start WITHOUT the project even though it is here (a declined folder question puts the chat back as it was). Memory only, for this one start: a later open, or a restart, decides from the project folder and the log again
      if (o?.restricted) this.#forceRestricted.add(chat);
      // WHY looked at after the start: a restart takes up an open that may have been closed while there was no session to end
      const run: Promise<boolean> = this.startChatHereChecked(chat).then(async (ok) => {
        const app = meshHost(); const up = ok ? app?.sessionIdForChat(chat) : null; const open = up ? app?.instanceOf?.(up) : null;
        if (!open || !(await this.isOpenClosed(chat, open))) return ok;
        this.o.log('close-ended-a-start', { chat: chat.slice(-8), open: open.slice(0, 8) });
        await app!.closeChat?.(chat, [open]);
        return false;
      }).finally(() => { if (this.#starting.get(chat)?.run === run) this.#starting.delete(chat); this.#talkAsked.delete(chat); this.#forceRestricted.delete(chat); });
      this.#starting.set(chat, { key, run });
      return run;
    };
    return flying ? flying.run.then(go, go) : go();
  }
  readonly #starting = new Map<string, { key: string; run: Promise<boolean> }>();
  /** Why the last start here never reached the program, or gave up on it. */
  readonly #noStart = new Map<string, string>();
  private startChatHereChecked(chat: string): Promise<boolean> {
    return this.startChatHereUnchecked(chat).catch((e) => {
      // WHY loud and not a guess: an unreadable provider record means this device cannot know which provider the chat ran on; the chat stays where it is and the log says why
      if (e instanceof ChatProviderRecordDamaged) { this.o.log('chat-provider-record-damaged', {}); this.#noStart.set(chat, 'The record of which provider this chat uses on this device is damaged.'); return false; }
      throw e;
    });
  }
  /** A chat that starts on this device records its provider (once per run), so an on-demand start after a restart finds it even if the chat never moved. Assistant chats only: other kinds have no provider. */
  private noteProvider(chat: string): void {
    // (an assistant chat alone: Claude Code has one provider, and Antigravity starts with none)
    if (!byKind(kindOfChatId(chat), { 'claude-code': false, native: true, antigravity: false }) || this.#providerNoted.has(chat)) return;
    const prov = moveHost()?.providerOf(chat); if (!prov) return;
    this.#providerNoted.add(chat);
    this.bg('record the provider an assistant chat runs on', this.#providers.set(chat, prov).catch((e) => { this.#providerNoted.delete(chat); throw e; }));
  }
  /** The copy of the chat this device writes (its takeover child, else its own), or, when it wrote none, the longest it holds. */
  private async ownCopy(chat: string): Promise<{ local: Buffer; lines: number } | null> {
    const rep = this.#rep; const store = this.#repStore; if (!rep || !store) return null;
    const child = await this.hostedChild(chat); let best: { local: Buffer; lines: number; mine: boolean } | null = null;
    for (const w of child ? [child] : rep.versions()) {
      const d = rep.describe(w); if (!d || d.chatId !== chat || rep.erased(w) !== null) continue;
      let local: Buffer; try { local = await rep.localId(w); } catch { continue; /* benign: not set up here yet: it holds nothing to read */ }
      const lines = (await store.head(local)).lines; const mine = d.writer.equals(this.id.deviceId);
      if (lines && (!best || (mine && !best.mine) || (mine === best.mine && lines > best.lines))) best = { local, lines, mine };
    }
    return best;
  }
  /** WHY: the runtime's own clean-up deletes old chat files (Claude Code's `cleanupPeriodDays`); the store still holds every line. Before the app is asked to resume a chat that runs here, its
   *  file is written back where it was, and the work beside it is copied back from the Mesh's own copy (side-files/sync.ts `placeHere`). */
  /** One restore of a chat at a time (a resume and a move can ask together; both write the same staged file). */
  readonly #restoring = new Map<string, Promise<void>>();
  private restoreSweptFiles(chat: string, stop: () => boolean = () => false): Promise<void> {
    this.#side?.starting(chat);
    const run = (this.#restoring.get(chat) ?? Promise.resolve()).then(() => this.restoreNow(chat, stop));
    this.#restoring.set(chat, run.catch(() => undefined /* benign: the caller gets the failure; this copy only keeps it from blocking the next */));
    return run;
  }
  private async restoreNow(chat: string, stop: () => boolean): Promise<void> {
    const rep = this.#rep; const store = this.#repStore; const roots = this.o.chatRoots; const parts = splitChatId(chat);
    if (!rep || !store || !roots?.length || !parts || moveHost()?.hasSession(chat)) return;
    const dec = await this.hostChange.decision(chat); const mv = dec.versions[dec.main];
    if (!mv || mv.deleted || mv.host !== toHex(this.id.deviceId)) return;
    const fs = this.o.chatFs ?? realFs;
    const known = this.#chatFile.fileFor(chat) ?? this.#feed?.pathOf(chat) ?? null;
    if (!(known && (await fs.exists(known))) && !(await findChatFile(fs, roots, chat))) {
      const own = await this.ownCopy(chat); const root = roots.find((r) => r.runtime === parts.runtime);
      const folder = own ? await this.#folderHere(parts.runtime, (await store.summary(own.local)).cwd) : null;
      const dest = known ?? (root && folder ? path.join(root.dir, folder, `${parts.id}.jsonl`) : null);
      if (!own || !dest) return;
      const { local, lines: total } = own;
      // WHY written beside and swapped in here, in one tick: a file that appeared meanwhile (the program started, or another copy arrived) is never written over
      const staged = path.join(path.dirname(dest), `.${path.basename(dest)}.yc-restore`);
      await placeTranscript(fs, staged, async (write) => {
        for (let from = 0; from < total; from += 2000) {
          const got = await (store as import('./store').ChatStore).read(local, 0, from, Math.min(total, from + 2000));
          if (got === 'evicted') throw new Error('the chat lines are not on this device (evicted)');
          await write(Buffer.concat(got));
        }
      });
      if (stop() || moveHost()?.hasSession(chat) || existsSync(dest)) { await fs.unlink(staged); return; }
      renameSync(staged, dest);
      this.o.log('swept-chat-restored', {});
      await this.#feed?.rebind(chat);
    }
    await this.#side?.placeHere(chat, stop);
  }
  /** A message with attached files went into a chat of this device: keep copies for the other devices. */
  /** The copy held here of a file attached under `recorded`, when the path itself should not be opened: nothing is there, or (for a message's own chip, `at`) it has changed since. */
  async attachmentCopy(recorded: string, o: { at?: number; chats?: string[]; lookAtPath?: boolean } = {}): Promise<{ copy?: string; use?: boolean; arriving?: boolean } | null> {
    const { at } = o;
    // the wait is cut short of a phone's time limit for one answer; the screen asks again
    const copy = await this.#side?.attachment(recorded, { at, chats: o.chats, waitMs: 10_000 }); if (!copy) return null;
    if (copy === 'arriving') return { arriving: true };
    if (o.lookAtPath === false) return { copy, use: true };
    const there = await fs.promises.stat(recorded).then(() => true, () => false /* benign: not here: that is the point */);
    return { copy, use: !there || (at !== undefined && !(await holdsSame(recorded, copy))) };
  }
  attachmentDir(chat: string): string | null { return this.#side?.attachmentDir(chat) ?? null; }
  fetchAttached(chat: string): Promise<void> { return this.#side?.fetchAttached(chat) ?? Promise.resolve(); }
  attachedElsewhere(chat: string): Promise<Array<{ name: string; file: string }>> { return this.#side?.attachedElsewhere(chat) ?? Promise.resolve([]); }
  keepAttachments(chat: string, paths: string[]): Promise<void> { return this.#side?.attach(chat, paths) ?? Promise.resolve(); }
  /** For the app's own resume (every door), before the program starts: give a chat that runs here its own file and the files beside it back. Local disk only, never longer than `limitMs`, never throws. */
  async restoreBeforeStart(chat: string, limitMs = 2_000): Promise<void> {
    if (limitMs <= 0) return; // WHY a zero timer fires a moment late, and a quick write would slip in ahead of it
    const limit = AbortSignal.timeout(limitMs);
    const late = new Promise<void>((done) => limit.addEventListener('abort', () => done(), { once: true }));
    // WHY the limit is also asked before every write: past it the program is starting, and nothing may be written under it
    await Promise.race([this.restoreSweptFiles(chat, () => limit.aborted).catch((cause) => reportFailure({ what: 'put a chat’s files back before resuming it (the resume goes on without)', cause, where: 'mesh.service' })), late]);
  }
  private startChatHereUnchecked(chat: string): Promise<boolean> {
    return this.restoreSweptFiles(chat).catch((cause) => reportFailure({ what: 'put back a chat file the clean-up deleted, before resuming it', cause, where: 'mesh.service' })).then(() => this.ensureSessionHere(chat));
  }
  /** WHY: a computer just started still believes what it knew when it stopped, and a program started on that belief can be the chat's second.
   *  Waits only for news the relay already holds about who runs chats; a set of one, an unknown chat and a computer with no relay never wait. */
  async catchUpBeforeStart(chat: string): Promise<void> {
    if (!this.inSet() || this.isSetOfOne() || this.removedHere() || !this.link || !this.#ctl) return;
    if (!(await this.chats(chat)).some((r) => r.chatId === chat)) return;
    const r = await this.link.catchUp([GROUP_ROSTER, this.#ctl.group], START_ANSWER_MS, START_CATCH_UP_MS);
    if (r === 'capped' || r === 'no-answer') this.o.log('start-catch-up-gave-up', { chat: chat.slice(-8), why: r });
  }
  private ensureSessionHere(chat: string): Promise<boolean> {
    return ensureRunning({
      app: () => moveHost(),
      why: (c, reason) => { this.#noStart.set(c, reason); this.o.log('start-refused', { chat: c.slice(-8), why: reason.slice(0, 160) }); },
      factsOf: async (c) => {
        await this.catchUpBeforeStart(c);
        const row = (await this.chats(c)).find((r) => r.chatId === c); if (!row) return null;
        const fresh = row.empty ? this.#fresh.get(c) : undefined;
        return { cwd: await this.localProjectFolder(row.project), runtime: row.runtime, ...(await this.#chatModel(c, row)), ...(fresh ? { fresh } : {}) };
      },
      stillMine: async (c) => { if (this.removedHere()) return true; try { if (await this.needsUpdate(c)) return false; const d = await this.hostChange.decision(c); return d.versions[d.main]?.host === toHex(this.id.deviceId); } catch { return false; /* benign: an unreadable log is "not known to be mine": no session is started or kept on a guess */ } },
      // WHY (talk-only engine) the project folder decides how the chat starts, here and nowhere else:
      //  - project here, log says talk-only: the chat is back where its files are: tell the assistant, then `talk-only off`;
      //  - project missing and asked (or the log already says talk-only, e.g. after a restart): talk-only, note naming the device;
      //  - project missing and nobody asked: refuse.
      talk: async (c, f) => {
        const here = this.#forceRestricted.has(c) ? false : f.cwd ? await (this.o.projectIsHere ?? ((x: string) => this.projectIsHereFor(x)))(f.cwd) : false;
        let on = false;
        try { on = await this.talkOnlyOn(c); } catch { return { refuse: true }; /* benign: an unreadable log is "not known": no start on a guess */ }
        if (here || (!f.cwd && this.#fresh.has(c))) return on ? { talkOnly: false, note: FILES_BACK_NOTE, after: () => this.writeTalkOnly(c, false) } : { talkOnly: false };
        const asked = this.#talkAsked.has(c);
        if (!asked && !on) return { refuse: true };
        return { talkOnly: true, note: talkOnlyNote(this.#talkAsked.get(c) ?? null), ...(on ? {} : { after: () => this.writeTalkOnly(c, true) }) };
      },
      // WHY the followed file first (found by the random-moves simulator): it is where the last session wrote. Then the fresh id a transcript was placed under BESIDE an older file (become-host.ts `beside`), then the chat's own.
      // The other two are what the chat was FIRST resumed from here: starting on one of those forgot every turn since.
      log: (e, f) => this.o.log(e, f ?? {}),
      afterStart: (c) => { if (this.#fresh.has(c)) { this.#untouched.add(c); this.watchUntouched(); } const s = meshHost()?.sessionIdForChat(c) ?? undefined; meshWatcher()?.closeWatchesOf?.(c, s); if (s) this.shownHere(c, s); },   // WHY: the chat now runs here; a watch tab of it from when it ran elsewhere would show it twice
      sessionIdOf: (c) => { const st = this.hostStatus(c); return this.placedSessionOf(c) ?? (st && 'beside' in st && st.beside ? st.beside.sessionId : c.slice(c.indexOf(':') + 1)); },
    }, chat);
  }
  /**
   * The copy a hand-over names: what the feed writes into, after it caught up with the chat's file, UNLESS the copy the chat's host entry names holds all of that and more.
   * WHY: after a restart the feed can be on a shorter file than the chat's own newest (nothing is open to say which), and handing that over would drop every turn after it.
   */
  private async handOverCopy(chat: string): Promise<{ v: string; lines: number; hash: string } | null> {
    // WHY not the followed file while the session here is an old one, or the handed-over lines are still waiting to be placed (which survives a restart, unlike that note):
    // its lines are a side copy, and handing them over put them in the main chat's place, over newer messages
    await this.placeIfHost(chat);
    const fed = this.isOld(chat) || this.#hostWaiting.has(chat) ? null : await this.finalTranscriptOf(chat);
    const rep = this.#rep; const store = this.#repStore; if (!rep || !store) return fed;
    const d = await this.hostChange.decision(chat); const entry = d.versions[d.main]?.hostEntry;
    const named = entry ? await this.hostChange.named(chat, entry) : undefined;
    if (!named || (fed && (fed.v === named.id || named.lines <= fed.lines))) return fed;
    if (fed) {
      const local = await rep.localId(Buffer.from(fed.v, 'hex'));
      if (!(await containedIn(store as import('./store').ChatStore, chat, { ...named, id: fed.v, local, lines: fed.lines, hash: fed.hash }, named))) return fed;
    }
    return { v: named.id, lines: named.lines, hash: (await store.head(named.local)).hash };
  }
  /** This device's final transcript of a chat it runs: the version the chat feed writes into, its lines and the chain value at that count. Null when this device holds none. */
  async finalTranscriptOf(chat: string): Promise<{ v: string; lines: number; hash: string } | null> {
    // WHY: a program can say which new file it writes just as a move reads; read before it is followed, the last lines are in no copy handed over
    await this.#following;
    await this.chatFeedPoke();
    const look = async (): Promise<{ v: string; lines: number; hash: string; behind: boolean } | null> => {
      const v = this.#feed?.versionOf(chat); const rep = this.#rep; const store = this.#repStore;
      if (!v || !rep || !store) return null;
      let local: Buffer; try { local = await rep.localId(Buffer.from(v, 'hex')); } catch { return null; /* benign: no copy set up here: nothing to name */ }
      const h = await store.head(local);
      // WHY (run 13, run 14): when the chat's own file holds more MESSAGES than this copy (a trailing bookkeeping line alone is not a reason to refuse), the copy is not the chat's newest and must not be named
      const file = this.#feed?.pathOf(chat);
      // the file counts a message the person typed while Claude was working; the store's own count does not, so count them in the stored copy too before judging (only when the file looks ahead)
      let behind = false;
      if (file && h.lines > 0) { const inFile = await messageLinesOf(file); behind = inFile > h.conversationLines && inFile > h.conversationLines + (await queuedPromptsInStore(store as import('./store').ChatStore, local, h.lines)); }
      return { v, lines: h.lines, hash: h.hash, behind };
    };
    let r = await look();
    // WHY catching up here instead of only refusing (review): "still checking" is cleared by the store catching up; when the feed was wedged, a note failed to save or the chat was pointed at the wrong file, nothing ever did, and the chat could never move.
    // First the ordinary catch-up (look at the file again from the feed's progress note); if the copy is STILL short, start a fresh copy from the file's line zero (the file holds MORE messages, so nothing is lost; older copies stay).
    if (r?.behind) { this.o.log('move-catch-up', { step: 'rebind' }); await this.#feed?.rebind(chat); r = await look(); }
    if (r?.behind) { this.o.log('move-catch-up', { step: 'restart' }); if (await this.#feed?.restartFromFile(chat)) r = await look(); }
    if (r?.behind) throw new Error('behind');   // still short after both: refused as "still checking", nothing moved
    return r && r.lines > 0 ? { v: r.v, lines: r.lines, hash: r.hash } : null;
  }
  /** May a session of `chat` open here take a message? null = yes. Every send path asks, and answers loudly with the text kept. */
  sendHeld(chat: string): SendHold | null {
    if (this.removedHere()) return null;
    if (this.#newer.has(chat)) return { why: 'update' };
    const to = this.#mover?.sendHeld(chat) ?? this.#ending.get(chat) ?? null;
    if (to !== null) return to ? { why: 'moving', to } : { why: 'closed' };
    if (!this.#shut.has(chat) && !(this.isOld(chat) && this.chatInUse(chat))) return null;
    // WHY: right after a move "Continue this chat here?" would offer to undo what the person just did, so for a while the move's own answer stands. Never for an old program still running here (#oldSession): its waiting messages must stay held.
    const left = this.#oldSession.has(chat) ? undefined : this.#left.get(chat);
    return left && this.now() - left.at < SLOW_LINK_MS ? { why: 'moving', to: left.to } : { why: 'closed' };
  }
  /** Chats this device saw move away: where to, and when. */
  readonly #left = new Map<string, { to: string; at: number }>();
  private noteLeft(chat: string, to: string): void { this.#left.set(chat, { to: this.deviceOwner.deviceName(to) ?? 'another device', at: this.now() }); }
  /** Move `chat` to `deviceHex` (or, with `check`, only ask whether it could). This device may be the one running it, the one it is going to, or neither. */
  async moveChatTo(deviceHex: string, chat: string, check = false, model?: string, o: { talk?: boolean; start?: boolean; provider?: string; /** the screen's id of the person's press: its tries share it */ press?: string; act?: number } = {}): Promise<MoveOutcome> {
    if (!this.#mover) return { ok: false, reason: 'error' };
    if (this.#newer.has(chat)) return { ok: false, reason: 'update-needed' };
    // WHY taken as this device's first: a chat opened here and never typed in is nowhere in the store yet, so there would be nothing to move
    if (moveHost()?.hasSession(chat) && !this.#hostEntries.get(chat) && !this.hasChatFile(chat)) await this.claimNewChat(chat);
    // WHY `initiated`: this device's own window ends its copy and opens the other device's itself (MoveChat.tsx); nothing must do it a second time.
    if (!check) this.#initiated.set(chat, deviceHex);
    // WHY the mark lasts only as long as the move: the old session ends before the move answers, so one ended later belongs to a later move, whose tab the window does not follow
    try {
      // WHY one short try for a check: the popup waits on it, and "no answer" there only means the popup says nothing about the other device; the real move asks three times
      let press: string | undefined;
      if (!check) {
        press = o.press ?? randomBytes(12).toString('hex');
        const p = this.presses.of(chat, press, true); p.to = deviceHex;
        // (above any close already read here, so a computer whose clock is ahead cannot end what is pressed after its close arrived)
        p.at ??= Math.max(this.now(), (this.#closeRead.get(chat) ?? 0) + 1);
        o = { ...o, act: p.at };
        // WHY not for a chat already handed over: it has moved, and a Cancel that came late does not stop it starting
        if (!(this.presses.refusal(press) && await this.handedOver(chat, press))) {
          const dead = this.presses.refusal(press); if (dead) return { ok: false, reason: dead };
          // WHY before the move: the move holds the chat, and a fetch can take minutes. A Cancel or a close ends the wait at once
          const ended = new Promise<null>((done) => { p.ended.signal.addEventListener('abort', () => done(null), { once: true }); });
          const coming = await Promise.race([this.#mover.prepare(deviceHex, chat, { ...o, ...(model ? { model } : {}), press }), ended]);
          const off = this.presses.refusal(press) ?? coming; if (off) return { ok: false, reason: off };
        }
      }
      const r = await this.#mover.move(deviceHex, chat, check, { ...o, ...(check ? { tries: 1, waitMs: 4000 } : {}), ...(model ? { model } : {}), ...(press ? { press } : {}) });
      if (!check) this.o.log('move-result', { ok: r.ok, ...(r.ok ? {} : { reason: r.reason }) }); return r;
    } finally { if (!check) { this.#initiated.delete(chat); this.#showOwed(chat); } }
  }
  /** The person pressed Cancel. A move not yet handed over does not happen; a later press is never touched. */
  cancelMove(chat: string, id?: string): void {
    if (!id) return;
    this.presses.cancel(chat, id);
    const to = this.presses.get(id)?.to;
    if (to && this.#mover) this.bg('tell the other devices a move was cancelled', this.#mover.cancel(to, chat, id));
  }
  /** Has this press's hand-over been written (as far as this device has heard)? Then there is nothing left to cancel. */
  async handedOver(chat: string, id: string): Promise<boolean> {
    const to = this.presses.get(id)?.to;
    return !!to && !!this.#mover && await this.#mover.hostIs(chat, to);
  }
  /** WHY here and not only in the window that asked: it gives up after a few seconds (the other device dropped, or could not start the chat), and its old tab must still become the chat where it runs once that is possible. */
  #showOwed(chat: string): void {
    const owed = this.#owedTabs.get(chat);
    this.#owedTabs.delete(chat);
    if (owed && this.#watchOpens) this.bg('show a moved chat where it runs now', this.#watchOpens.open(chat, owed.windowId, owed.sessionId));
  }
  /** Did the person once choose "continue without" for this chat? The control log carries it to every device, so no later move asks again. */
  async projectAnswered(chat: string): Promise<boolean> {
    try { const d = await this.hostChange.decision(chat); return d.versions[d.main]?.talkAnswered === true; } catch { return false; /* benign: not knowing only means the question is asked */ }
  }
  /** Remember that choice where the chat starts with its folder after all (a `talk-only` start writes its own entry). */
  async noteProjectAnswered(chat: string): Promise<void> {
    if (await this.projectAnswered(chat)) return;
    await this.writeTalkOnly(chat, false).catch((cause) => reportFailure({ what: 'remember that a chat was continued without its project (it is asked again)', cause, where: 'mesh.service' }));
  }
  /** This device's answers to another device's copy questions, waiting to ride out with the move answer. */
  #copyAnswers = new Map<string, string>();
  /** Ask `deviceHex` about, or start, a copy of this chat's project onto IT. */
  async fetchOn(deviceHex: string, chat: string, step: CopyStep): Promise<RemoteCopy> {
    const r = await this.#mover?.askCopy(deviceHex, chat, step);
    if (r && !r.ok && r.detail) { try { return JSON.parse(r.detail) as RemoteCopy; } catch { /* benign: an older app's words, not an answer */ } }
    return { ok: false, failure: { reason: r && !r.ok && r.reason === 'offline' ? 'holder-offline' : 'error' } };
  }
  /** Watch a chat that runs on another device: the proxy fills itself from the host and then streams. Stops at this proxy (no screen yet). Throws when watching is not running. */
  /** `byPerson` false: the app looks again by itself (a re-point, the open after a move), which never starts a closed chat. */
  watchChat(hostDeviceHex: string, version: string, byPerson = true): SessionProxy {
    if (!this.#watching) throw new Error('watching is not running (needs the replicator and a set)');
    // opening a chat that runs elsewhere is when an old chat's (or, on a phone, any chat's) files are fetched
    const chat = this.chatOfVersion(version); if (chat && this.#side) this.bg('fetch the work beside an opened chat (tried again when its device is on)', this.#side.opened(chat));
    return this.#watching.client.watch(hostDeviceHex, version, byPerson);
  }
  /** Which chat a stored version (hex) belongs to, or null when this device knows no such version. Needed by "Continue here": the window names the VERSION it is watching, the takeover names the CHAT. */
  /** The session id of this device's own file for a chat taken over onto it under a fresh name (see ChatFeedOptions.binding), or null when the chat's file has the chat's own id. WHY: the Resume list must show one row per chat (mergeMeshRows). */
  /** Does this device have a transcript file for the chat that the chat feed follows (or a placed one)? Memory only: no folder is read. */
  // WHY "has one" until the feed's first full look is done (review): before it, "no file seen" only means "not looked yet", and the Resume list would show a chat that has a file as an unopenable "not synced yet" row
  hasChatFile(chat: string): boolean {
    if (this.#chatFile.has(chat)) return true;
    // WHY no feed means "unknown: show the row" (review S5): with nothing following the folders the list cannot tell, and hiding the safety-net row for ever is the worse mistake. A first look that never finishes counts as done after 30 s.
    if (!this.#feed) return false;
    if (!this.#feed.settled() && this.now() - this.#feedAt < 30_000) return true;
    return this.#feed.hasFile(chat);
  }
  #feedAt = 0;
  /** hasChatFile without its "not looked yet, so assume yes": only true once a file has really been seen. WHY: the records bridge creates a chat's record on this answer. */
  holdsChatFile(chat: string): boolean { return this.#chatFile.has(chat) || !!this.#feed?.hasFile(chat); }
  /** The app resumed `chat` here and Claude Code wrote the session into a NEW file (it copies the resumed file under a fresh session id and writes every later turn there; run 12). That file IS the chat's
   *  file from now on: the feed follows it into this device's version of the chat, so the chat's newest copy (what the next move names, what watchers show) is the one that holds the new turns.
   *  WHY: without this the new file was read as a chat of its own, the chat's version stayed at the placed lines, and the next move resumed from those (every turn since was lost). Only while the chat runs here.
   *  `startedOn` is the file the session was started on: it names which chat this is (the chat's bound file, else the file the feed follows for it). */
  #refusedAdopt = new Set<string>();
  adoptSessionFile(startedOn: string, file: string): Promise<void> {
    const done = this.#adopt(startedOn, file);
    this.#following = Promise.allSettled([this.#following, done]);
    return done;
  }
  /** Reports of a new file still being followed. */
  #following: Promise<unknown> = Promise.resolve();
  async #adopt(startedOn: string, file: string): Promise<void> {
    if (!startedOn || startedOn === file) return;
    // WHY the hook's report is checked, never trusted: the new file must sit in the SAME project folder as the file the session was started on, under one of this device's Claude chat folders (a forged or stray path binds nothing) ...
    const root = (this.o.chatRoots ?? []).find((r) => r.runtime === 'claude-code' && path.resolve(file).startsWith(path.resolve(r.dir) + path.sep));
    if (!root || path.dirname(path.resolve(file)) !== path.dirname(path.resolve(startedOn)) || !file.endsWith('.jsonl')) return;
    // WHY exact matches only: the chat whose bound file, followed file, or own id-named file IS the started-on file (no prefix-stripped ids, so two kinds of chat can never collide)
    const hits = new Set<string>();
    for (const [c, f] of this.#chatFile) if (f === startedOn) hits.add(c);
    // WHY the binding answers alone when there is one (found by the random-moves simulator): after a restart an earlier session file can have been claimed as a hidden chat of its own (#foldedStrays). Counting it made two
    // owners, the new file was followed by neither, and everything typed from then on was on no screen.
    if (hits.size === 0) {
      for (const c of this.#hostEntries.keys()) if (this.#feed?.pathOf(c) === startedOn && !this.#foldedStrays.has(c)) hits.add(c);
      for (const c of this.#hostEntries.keys()) if (c === `claude-code:${path.basename(startedOn, '.jsonl')}` && !this.#foldedStrays.has(c)) hits.add(c);
    }
    if (hits.size !== 1) return;
    const chat = [...hits][0];
    this.#oldSession.delete(chat);   // a restarted session: it writes a file that is followed
    if (!this.runsHere(chat) || this.#chatFile.fileFor(chat) === file) return;
    // WHY noted first: the check below reads both files whole, and the person can type meanwhile. Killed there, the next start would resume the old file and the message would be on no screen.
    const fs = this.o.chatFs ?? realFs; const dir = path.join(this.dir, 'placed');
    await this.#chatFile.intend(fs, dir, { chat, from: startedOn, file, at: this.now(), under: this.#hostEntries.get(chat) ?? undefined });
    // ... and must really descend from it: a resume copies the started-on file whole, so its bytes are the start of the new file. Another conversation (an in-session /resume, a second chat of the project) fails this and stays its own chat.
    // WHY the refusal is named once per file (review): it used to return silently, so a chat left unbound could not be told apart from one that was never asked about
    if (await descendsFrom(startedOn, file)) await this.bindChatFile(chat, file);
    else if (!this.#refusedAdopt.has(file)) { this.#refusedAdopt.add(file); this.o.log('adopt-refused', { reason: 'not-a-resume-of-the-start-file' }); }
    await this.#chatFile.settled(fs, dir, file);
  }
  /** Make `file` the file the feed follows for `chat` and remember it across a restart, then point the feed at it. */
  // WHY one at a time: two re-points of the feed at once (a placement and the session start that follows it) forgot and re-found the chat's file over each other and left the chat with no followed file.
  #bindChain: Promise<unknown> = Promise.resolve();
  /** Chat ids that are only a followed fork of another chat's file (see adoptSessionFile): kept in the store, left out of the chat list. */
  readonly #foldedStrays = new Set<string>();
  /** leftover-file chat id -> the chat it was placed for (this device's placement journals); the feed stamps those copies (chat-fold.ts) */
  readonly #aliasOf = new Map<string, string>();
  readonly #leftoverCache = new Map<string, { size: number; mtimeMs: number; v: { found: Array<{ uuid: string; n: number; ts: number }>; end: number } }>();
  readonly #placedAt = new Map<string, number>();   // a placed file's session id -> when it was placed (a later placement is when it stopped being the chat's file)
  readonly #aliasFile = new Map<string, string>();   // a placed file's session id -> its path (so a leftover can be read)
  private bindChatFile(chat: string, file: string): Promise<void> {
    const p = this.#bindChain.then(() => this.bindChatFileNow(chat, file), () => this.bindChatFileNow(chat, file));
    this.#bindChain = p.catch(() => undefined /* benign: p itself is returned to the caller; this copy only keeps one failure from blocking the next */);
    return p;
  }
  private async bindChatFileNow(chat: string, file: string): Promise<void> {
    // WHY the record is saved and then everything changes with no wait between: a look at the new file in between would find the chat still followed at its old file and read the new one as a second copy of it
    await this.#chatFile.record(this.o.chatFs ?? realFs, path.join(this.dir, 'placed'), chat, file, this.now(), this.#hostEntries.get(chat) ?? undefined);
    this.#aliasOf.set(`claude-code:${path.basename(file, '.jsonl')}`, chat); this.#aliasFile.set(path.basename(file, '.jsonl'), file); this.#placedAt.set(path.basename(file, '.jsonl'), this.now());
    this.#foldedStrays.add(`claude-code:${path.basename(file, '.jsonl')}`);   // (its copy of the same file, if the feed made one before the report, is hidden from the chat list; nothing is deleted)
    await this.#feed?.rebind(chat);
  }
  /**
   * The Mesh's id for the chat a conversation id belongs to on THIS device (2026-12-19, review): a chat placed beside an older file runs under a FRESH id (become-host.ts newId), which is not the chat's own id; the placed file's alias
   * names the chat. An id with no alias is the chat's own.
   */
  chatKeyFor(kind: MeshChatKind, conversationId: string): string { const k = `${kind}:${conversationId}`; return this.#aliasOf.get(k) ?? k; }
  /** Every conversation id `chat` has had on this device. */
  localIdsOf(chat: string): string[] { const own = chat.slice(chat.indexOf(':') + 1); return [own, ...[...this.#aliasOf].filter(([, c]) => c === chat).map(([alias]) => alias.slice(alias.indexOf(':') + 1)).filter((id) => id !== own)]; }
  /** The ids of the older files this device placed for `chat` (the journals), not counting the one it is bound to now. */
  leftoverSessionsOf(chat: string): string[] { const now = this.placedSessionOf(chat); const out: string[] = []; for (const [alias, c] of this.#aliasOf) { const id = alias.slice(alias.indexOf(':') + 1); if (c === chat && id !== now) out.push(id); } return out; }
  /**
   * The older placed files of `chat` that the Resume list may HIDE: only those that hold nothing the chat's own file does not. WHY (review): hiding by id alone made a file vanish after the person resumed it and wrote new messages in
   * it; those messages would be unreachable. A file with a message line (by its uuid) that the chat's file lacks is shown as a row of its own. A file that cannot be read counts as plain leftover (hidden, as before).
   */
  async hideableLeftoversOf(chat: string): Promise<string[]> {
    const ids = this.leftoverSessionsOf(chat); const now = this.#chatFile.fileFor(chat) ?? undefined;
    if (ids.length === 0 || !now) return ids;
    const chatUuids = new Set((await this.#messageLinesOfFile(now)).found.map((x) => x.uuid)); const out: string[] = [];
    // WHEN each placed file of the chat stopped being the chat's file: the time of the NEXT placement (the newest one is the bound file)
    const placedAt = [...ids, ...(this.placedSessionOf(chat) ? [this.placedSessionOf(chat)!] : [])].map((id) => this.#placedAt.get(id)).filter((t): t is number => t !== undefined);
    for (const id of ids) {
      const f = this.#aliasFile.get(id); if (!f) { out.push(id); continue; }
      const mine = await this.#messageLinesOfFile(f);
      const own = this.#placedAt.get(id); const supersededAt = own === undefined ? Infinity : Math.min(Infinity, ...placedAt.filter((t) => t > own));
      // WHY only the FINISHED part, plus anything written after the file stopped being the chat's (review round 2): the cut-off tail that existed when the chat moved on (a stopped prompt, its partial reply, the interrupt line)
      // is the turn a move drops on purpose, and is kept in the store; showing that file as a second chat would be a duplicate row. But a prompt the person types into the resumed old file later, even one that never finishes, is
      // theirs and keeps its row.
      let extra = false;
      for (const m of mine.found) if (!chatUuids.has(m.uuid) && (m.n <= mine.end || m.ts > supersededAt)) { extra = true; break; }
      if (!extra) out.push(id);
    }
    return out;
  }
  /** The message lines of one transcript file (uuid, position, time) and where its last finished reply ends. WHY cached by size and modified time (review round 2): the Resume list asks on every refresh, for every chat, and a file that did not change is not read again. */
  async #messageLinesOfFile(f: string): Promise<{ found: Array<{ uuid: string; n: number; ts: number }>; end: number }> {
    let st: fs.Stats; try { st = await fs.promises.stat(f); } catch { return { found: [], end: -1 }; /* benign: an unreadable file is judged by the caller as a plain leftover */ }
    const hit = this.#leftoverCache.get(f); if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.v;
    const found: Array<{ uuid: string; n: number; ts: number }> = []; let end = -1; let rs: ReplyState | null = null; let n = 0;
    try {
      for (const l of (await fs.promises.readFile(f, 'utf8')).split('\n')) {
        if (!l) continue; const at = n++;
        const info = analyseLine('claude-code', Buffer.from(l)); const step = replyEndStep('claude-code', rs, info, at); rs = step.rs; for (const c of step.confirmed) end = Math.max(end, c);
        // WHY a finished but unconfirmed last reply counts too (run 19c): a file made by a move ends right at its reply; a turn only that file holds must keep its Resume row
        if (info.endLooking) end = Math.max(end, at);
        if (!l.includes('"uuid"') || !/"type":"(user|assistant)"/.test(l)) continue;
        try { const j = JSON.parse(l) as { uuid?: string; timestamp?: string | number }; if (j.uuid) found.push({ uuid: j.uuid, n: at, ts: j.timestamp === undefined ? 0 : typeof j.timestamp === 'number' ? j.timestamp : Date.parse(j.timestamp) || 0 }); } catch { /* benign: a half-written last line holds no message yet */ }
      }
    } catch { /* benign: an unreadable file is judged by the caller */ }
    const v = { found, end }; this.#leftoverCache.set(f, { size: st.size, mtimeMs: st.mtimeMs, v }); return v;
  }
  placedSessionOf(chat: string): string | null { return this.#chatFile.resumeId(chat); }
  chatOfVersion(versionHex: string): string | null { return this.#rep?.describe(Buffer.from(versionHex, 'hex'))?.chatId ?? null; }
  /** Tell the other devices what this one holds of the control log (live, best effort; repeated on the heads timer). */
  announceControl(ask = false): void { if (this.#ctl) this.bg('tell the other devices which chats have control entries (repeated on the timer)', this.#ctl.announce(undefined, ask));
    if (this.#records) this.bg('tell the other devices which tag and project records are held (repeated on the timer)', this.#records.announce(undefined, ask)); }
  /** First time this device writes a chat into the store: say "I host it" and give it a title. Skipped when this device's claim already exists (a restart). No chat text is logged. */
  /** WHY told: a chat's file appearing here is when its pin, complete, tags and note can be written into its record, though nothing about it changed in the log. */
  private async recordChatAndTell(c: { chatId: string; path: string; head: { lines: number; hash: string } }): Promise<void> { await this.recordChat(c); this.tellRecordListeners(c.chatId); }
  private async recordChat(c: { chatId: string; path: string; head: { lines: number; hash: string } }): Promise<void> {
    const ctl = this.#ctl; const store = this.#repStore;
    if (!ctl || !store) return;
    const dec = await this.#hostChange!.decision(c.chatId);
    // only the host writes a chat's summary, and only a chat with no host at all gets a first claim (a chat another device took over is not ours to claim again)
    const host = dec.control.host;
    // another device is the host: say so with this device's own claim when its copy is the same chat (identical or a prefix); a longer or different copy is left as it is
    if (host !== null && host !== toHex(this.id.deviceId)) { await this.#hostChange!.claimOwnCopy(c.chatId); await this.gate(c.chatId); return; }
    // WHY written again when it has no name: a chat nobody types in again would stay "Untitled" on the other devices
    const unnamed = !!dec.control.summary && !dec.control.summary.title && !dec.control.title;
    if (host === toHex(this.id.deviceId) && dec.control.summary && !unnamed) return;
    if (host === null) await ctl.claim(c.chatId, { head: { segment: 0, lines: c.head.lines, hash: c.head.hash }, ranHere: this.openHere(c.chatId), ...(await this.#hostChange!.combineHead(c.chatId).then((x) => (x ? { combine: x } : {}))) });
    let title: string | null = null;
    try { title = await firstMessageName(kindOfChatId(c.chatId), c.path); } catch (cause) { reportFailure({ what: 'read a chat title for the mesh (the chat is listed untitled)', cause, where: 'mesh.service' }); }
    if (title) this.#fallbackTitles.set(c.chatId, title);
    if (unnamed && !title) return;
    const ver = this.#feed?.versionOf(c.chatId);
    if (!ver) return;
    const local = await this.rep.localId(Buffer.from(ver, 'hex'));
    const sum = await store.summary(local);
    this.#summarizedReplies.set(c.chatId, sum.replyEnds);
    await ctl.summary(c.chatId, { title: sum.title ?? title, ...(await this.projectOwner.projectOfDir(sum.cwd)), projectName: sum.cwd, lastLineAt: sum.lastAppendMs ?? this.now(), lines: sum.lines, replyEndLines: await this.finishedThrough(c.chatId, ver, sum.lines), model: sum.model });
  }
  /** What this computer stores now for chats that only "Keep specialists’ work from old chats" keeps. Reads many files: never wait for it on a screen. */
  async oldChatsBytes(): Promise<number> {
    return oldChatsBytes(path.join(this.dir, 'side'), (await this.chats()).map((r) => ({ chat: r.chatId, lastMs: r.lastMessageMs ?? null })), this.clock.now());
  }
  /** "Keep specialists’ work from old chats" (this computer only; DECISIONS round 2 Q-11): the saved choice, else on for the super-host and off elsewhere. */
  async keepsOldChatsInFull(): Promise<boolean> {
    const raw = await readFileIfExists(path.join(this.dir, 'keep-old-chats.json'));
    if (raw) {
      try { const v = (JSON.parse(raw.toString('utf8')) as { on?: unknown }).on; if (typeof v === 'boolean') return v; } catch (cause) { reportFailure({ what: 'read the "Keep specialists’ work from old chats" switch (the usual choice is used)', cause, where: 'mesh.service' }); }
    }
    return this.holdsRole();
  }
  async setKeepOldChats(on: boolean): Promise<void> {
    await writeFileDurable(path.join(this.dir, 'keep-old-chats.json'), Buffer.from(JSON.stringify({ on })));
    this.#side?.keepOldChanged(on);
  }

  // ---------------------------------------------------------------- host changes (design 5.4, 2.1, 2.6, 2.7): engine actions, no screen yet
  get hostChange(): HostChange { if (!this.#hostChange) throw new Error('the control log is not running'); return this.#hostChange; }
  /** Delete one version of a chat everywhere. The version is ALWAYS named by its stableId (chats()[i].logicalVersions[].stableId), the one being looked at. */
  deleteChat(chat: string, stableId: string): Promise<string> { return this.hostChange.deleteChat(chat, stableId); }
  /** Bring a deleted version back. */
  restoreChat(chat: string, stableId: string): Promise<string[]> { return this.hostChange.restoreChat(chat, stableId); }
  /** The real pieces the one-time switch-over (switchover/) works with: the import's way into the store (the same derived version ids as the chat feed, so a feed started later finds one version),
   *  the Mesh's own list of this device's chats, and `onChatImported`, which says "I hold this chat" with a claim carrying its combine head (the same call the chat feed
   *  makes). Needs the replicator and a set. Nothing here runs by itself. */
  switchoverPieces(): { sink: ImportSink; mineByChat: ReturnType<typeof mineByChatFromReplicator>; onChatImported: (c: { chatId: string; path: string; head: { lines: number; hash: string } }) => Promise<void>; settleClaims: () => Promise<void>; feedView: NonNullable<ImportOptions['feedView']> } {
    const rep = this.rep; const store = this.#repStore as import('./store').ChatStore; const setId = this.deviceOwner.k.setId as Buffer;
    return {
      sink: importSinkFromReplicator({ rep, store, setId, self: this.id.deviceId }),
      mineByChat: mineByChatFromReplicator({ rep, store, self: this.id.deviceId }),
      feedView: { chatOf: (f) => this.#chatFile.chatOf(f), fileFor: (c) => this.#chatFile.fileFor(c) },
      onChatImported: (c) => this.recordChat(c),
      // a chat another device already claimed is claimed here only once that device's copy has reached this one (claimOwnCopy waits for it): run the duties for every chat held
      settleClaims: async () => { for (const r of await this.chats()) await this.hostChange.duties(r.chatId); },
    };
  }
  /** Rename a chat everywhere (a `renamed` control entry). The settings/chat screens call this later. */
  /** Destin, watching deck W-13: full parity. Set or clear one named flag (`complete`, `priority`, `tag:<id>`) on a chat everywhere (a `flag` control entry). Each flag is its own name, so two devices setting DIFFERENT flags both keep theirs. */
  async flagChat(chatId: string, name: string, on: boolean, at?: number): Promise<void> { if (!this.#ctl) throw new Error('the control log is not running'); await this.#ctl.flag(chatId, name, on, at); }
  /** The signed time of the entry behind each flag (see ChatControl.flagsAt). */
  flagTimesOf(chat: string): Promise<Record<string, number>> { return this.steady(async () => (this.#ctl ? { ...(await this.#ctl.row(chat)).flagsAt } : {})); }
  /**
   * Chat settings (the note) and personal records (tags, projects) as the Mesh holds them. `set*` writes an entry ONLY when the value differs from what the log already says, so applying what arrived, importing twice, or saving the same value
   * again writes nothing (no echo between devices, no growth from a repeat). `at` is when the value was really set (see ControlLog.setting).
   */
  settingsOf(key: string): Promise<Record<string, SettingValue>> { return this.steady(async () => { const log = isRecordKey(key) ? this.#records : this.#ctl; return log ? { ...(await log.row(key)).settings } : {}; }); }
  /** The signed time of the entry behind each folded setting (see ChatControl.settingsAt). */
  settingTimesOf(key: string): Promise<Record<string, number>> { return this.steady(async () => { const log = isRecordKey(key) ? this.#records : this.#ctl; return log ? { ...(await log.row(key)).settingsAt } : {}; }); }
  /** The flags (complete, priority, `tag:<id>`) the log holds for one chat. Read only; a flag nobody ever set is absent. */
  flagsOf(chat: string): Promise<Record<string, boolean>> { return this.steady(async () => (this.#ctl ? { ...(await this.#ctl.row(chat)).flags } : {})); }
  async setSetting(key: string, field: string, value: SettingValue, at?: number, keepAt = false): Promise<boolean> {
    const log = isRecordKey(key) ? this.#records : this.#ctl;
    if (!log) throw new Error('the control log is not running');
    if (!fieldFits(field, key)) throw new Error('that setting does not belong to this record');
    const cur = (await log.row(key)).settings[field];
    // WHY the value is compared the way it would be stored (2026-12-19): a device holding text the Mesh would clean (a Windows line break, say) must find the Mesh already says it, or every start would add another entry
    if (cur === value || (typeof value === 'string' && cur === cleanedSetting(field, value))) return false;
    // WHY: a chat whose recorded mode cannot be read starts asking for everything; writing that down would erase the newer choice. Any other mode is one the person picked.
    if (field === 'permissionMode' && cur === UNREADABLE && (value === askEverything('claude') || value === askEverything('native'))) return false;
    // WHY a sticky field is never written back to false: once a stop, a removal or a delete is in the log it stays (settings.ts), and a write of false would only add an entry that loses
    if (SETTING_FIELDS[field].merge === 'sticky' && cur === true) return false;
    if (SETTING_FIELDS[field].merge === 'union') {
      const have = new Set(tokensOf(cur)); const add = tokensOf(value).filter((t) => !have.has(t));
      if (add.length === 0) return false;
      value = add.join(' ');
    }
    await log.setting(key, field, value, at, keepAt);
    return true;
  }
  /** Every personal record key that has entries, with its folded settings. */
  async recordSettings(): Promise<Array<{ key: string; settings: Record<string, SettingValue> }>> { return this.#records ? (await this.#records.rows()).map((r) => ({ key: r.chat, settings: { ...r.settings } })) : []; }
  /** Every chat that has a note, a chat setting or a flag, for applying them to this device's own records. */
  chatSettings(): Promise<Array<{ key: string; settings: Record<string, SettingValue> }>> { return this.steady(async () => (this.#ctl ? (await this.#ctl.rows()).filter((r) => Object.keys(r.settings).length > 0 || Object.keys(r.flags).length > 0).map((r) => ({ key: r.chat, settings: { ...r.settings } })) : [])); }
  /** Be told when a record or chat setting may have changed (an entry made here or arrived). Returns the way to stop. */
  private tellRecordListeners(key: string): void {
    for (const l of this.#recordListeners) { try { l(key); } catch (cause) { reportFailure({ what: 'apply a tag, project or note change from another device (it applies at the next change)', cause, where: 'mesh.records' }); } }
  }
  /** Told each time the logs start anew: the first device set, or a move into another device's set at pairing. A new set's logs begin without what this device held. */
  onLogStart(cb: () => void): () => void { this.#logStartListeners.add(cb); return () => { this.#logStartListeners.delete(cb); }; }
  onRecordChange(cb: (key: string) => void): () => void { this.#recordListeners.add(cb); return () => { this.#recordListeners.delete(cb); }; }
  /** "Resume conversation" on another version of a chat: it becomes a chat of its own on this device (version-resume.ts), and leaves the original's list. */
  async resumeVersion(chat: string, version: string, pick?: { providerId?: string; modelId: string }): Promise<{ ok: true; chat: string; cwd: string; runtime: MeshChatKind; model: string | null } | { ok: false; why: 'chat-not-found' | 'project-missing' | 'not-here' }> {
    const row = (await this.chats(chat)).find((r) => r.chatId === chat);
    const v = row?.versions.find((x) => x.version === version);
    const root = this.o.chatRoots?.find((r) => r.runtime === row?.runtime);
    if (!row || row.deleted || !v || version === row.mainVersion || !root) return { ok: false, why: 'chat-not-found' };
    // never a half-arrived copy as if it were the whole
    if (v.lines === 0 || (v.behindBy > 0 && (v.state === 'pulling' || v.state === 'refilling'))) return { ok: false, why: 'not-here' };
    const cwd = (row.project ? await this.localProjectFolder(row.project) : null) ?? null;
    const folder = cwd ? defaultProjectFolder(row.runtime, cwd) : null;
    if (!cwd || !folder || !(await (this.o.projectIsHere ?? ((x: string) => this.projectIsHereFor(x)))(row.project!))) return { ok: false, why: 'project-missing' };
    // a press on a version already dealt with (a card a moment behind) must find the chat that press made: it was named from the line dealt with before it
    const listed = await stillListed(row.flags, row.runtime, v, (from, to) => this.chatLines(version, from, to));
    const newId = derivedId(version, String(doneLines(row.flags, version).at(listed ? -1 : -2) ?? 0));
    const newChat = `${row.runtime}:${newId}`;
    // a chat nobody named goes by what the list shows for it
    const name = row.title ?? (await this.fallbackTitleOf(chat, v.lines)) ?? 'Untitled';
    const title = versionName(name, (await this.chats()).filter((c) => c.chatId !== newChat && !c.deleted).map((c) => c.title));
    await writeResumedChat({
      runtime: row.runtime, oldChat: chat, oldIds: this.localIdsOf(chat), oldFile: this.#chatFile.fileFor(chat) ?? (await findChatFile(this.o.chatFs ?? realFs, this.o.chatRoots!, chat)),
      newId, title, lines: await this.chatLines(version, 0, v.lines), root, folder, cwd: { from: row.project, to: cwd }, sideDir: path.join(this.dir, 'side'),
    });
    await this.chatFeedPoke();
    // the resumed chat keeps the original's settings, tags, model and provider
    for (const [field, value] of Object.entries(await this.settingsOf(chat))) await this.setSetting(newChat, field, value);
    for (const [name, on] of Object.entries(row.flags)) if (on && (name === 'priority' || name === 'complete' || name.startsWith('tag:'))) await this.flagChat(newChat, name, true);
    const model = pick?.modelId ?? (await this.#modelChoices.get(chat)) ?? row.model; const provider = pick?.providerId ?? await this.#providers.get(chat);
    if (model) await this.#modelChoices.set(newChat, model);
    if (provider) await this.#providers.set(newChat, provider);
    if (pick?.providerId) this.#providerNoted.add(newChat);
    await this.renameChat(newChat, title);
    await this.flagChat(chat, doneFlag(version, v.lines), true);
    return { ok: true, chat: newChat, cwd, runtime: row.runtime, model };
  }
  /** "Delete this version": marked for every device, then removed here (version-erase.ts). Never the chat's own copy. */
  async deleteVersion(chat: string, version: string): Promise<{ ok: true } | { ok: false; why: 'chat-not-found' }> {
    const row = (await this.chats(chat)).find((r) => r.chatId === chat);
    const v = row?.versions.find((x) => x.version === version);
    if (!row || !v || !row.mainVersion || version === row.mainVersion) return { ok: false, why: 'chat-not-found' };
    // as long as any device says it is: what the card showed is the whole version, not only what has arrived here
    const lines = this.rep.peerView(Buffer.from(version, 'hex')).reduce((m, p) => Math.max(m, p.lines), v.lines);
    await this.flagChat(chat, eraseFlag(version, lines), true);
    this.#erasing.add(chat);
    await this.#eraser?.run(chat);
    this.o.onChatsChange?.();
    return { ok: true };
  }
  #eraser: Eraser | null = null;
  readonly #erasing = new Set<string>();
  private makeEraser(store: ChatStore): Eraser {
    const roots = this.o.chatRoots ?? [];
    const own = async (chat: string): Promise<string[]> => {
      const p = splitChatId(chat); if (!p) return [];
      const ids = new Set([p.id, ...this.localIdsOf(chat)]); const out = new Set<string>();
      const root = roots.find((r) => r.runtime === p.runtime);
      for (const dir of root ? await fs.promises.readdir(root.dir).catch(() => [] as string[] /* benign: no chats yet */) : []) for (const id of ids) {
        const f = path.join(root!.dir, dir, `${id}.jsonl`);
        if (await fs.promises.stat(f).then((st) => st.isFile(), () => false /* benign: not in this folder */)) out.add(f);
      }
      const bound = this.#chatFile.fileFor(chat); if (bound && await fs.promises.stat(bound).then(() => true, () => false /* benign: gone */)) out.add(bound);
      return [...out];
    };
    return new Eraser({
      dir: path.join(this.dir, 'erased'), seal: this.o.sealer, store, rep: this.#rep!, sideDir: path.join(this.dir, 'side'), log: this.o.log,
      flags: async (chat) => Object.fromEntries(Object.entries((await this.hostChange.decision(chat)).control.flags).map(([k, v]) => [k, !!v])),
      setFlag: (chat, name, on) => this.flagChat(chat, name, on),
      main: async (chat) => {
        const row = (await this.chats(chat)).find((r) => r.chatId === chat); const dec = await this.hostChange.decision(chat);
        const mv = dec.versions[dec.main];
        const here = (v: ChatRow['versions'][number]): boolean => v.state !== 'not-copied-yet' && v.behindBy === 0;
        const main = row?.versions.find((x) => x.version === row.mainVersion);
        return {
          settled: !!row && row.state !== 'checking' && !mv?.pending,
          version: main && here(main) ? main.version : null,
          complete: !!row && row.versions.every(here),
          names: (v) => {
            const desc = this.#rep?.describe(Buffer.from(v, 'hex')); if (!desc) return false;
            // only the copy the takeover itself made: "anything its device wrote" would include a version being deleted
            return !!mv?.hostEntry && !!desc.token?.endsWith(`:${mv.hostEntry}`);
          },
        };
      },
      chatFiles: own,
      backupFiles: async (chat) => {
        const p = splitChatId(chat); const base = await this.o.transcriptCopies?.(); const lane = p ? byKind(p.runtime, { 'claude-code': 'claude', native: 'native', antigravity: null }) : null;
        if (!p) return [];
        const ids = [p.id, ...this.localIdsOf(chat)]; const out: string[] = [];
        const list = (dir: string): Promise<string[]> => fs.promises.readdir(dir).catch(() => [] as string[] /* benign: no copies */);
        // older files set aside when a chat moved here (become-host.ts)
        for (const f of await list(path.join(this.dir, 'replaced'))) if (ids.some((id) => f.startsWith(`${id}.`))) out.push(path.join(this.dir, 'replaced', f));
        if (!base || !lane) return out;
        const root = path.join(base, lane, 'transcripts');
        for (const key of await list(root)) for (const f of await list(path.join(root, key))) if (ids.some((id) => f === `${id}.jsonl` || f.startsWith(`${id}.jsonl.diverged-`))) out.push(path.join(root, key, f));
        return out;
      },
      forgetSearch: async (chat, texts, reread) => {
        const p = splitChatId(chat);
        return !p || !this.o.searchDir || dropTurns(this.o.searchDir, new Set([p.id, ...this.localIdsOf(chat)]), texts, reread);
      },
      sideFiles: async (chat, file) => new Map([...(await listSide({ chat, roots, file })).list].map(([k, f]) => [k, f.file])),
      helperFiles: async (chat, ids) => {
        const out = new Map<string, string>(); const p = splitChatId(chat); const root = p && helpersSitAmongChats(p.runtime) ? roots.find((r) => r.runtime === p.runtime) : undefined;
        if (!root) return out;
        const list = (dir: string): Promise<string[]> => fs.promises.readdir(dir).catch(() => [] as string[] /* benign: not a folder */);
        for (const slug of await list(root.dir)) for (const sub of ['', 'specialist-reports']) for (const f of await list(path.join(root.dir, slug, sub))) {
          if (ids.has(f.split('.')[0])) out.set(`${sub ? 'report' : 'helper'}/${f}`, path.join(root.dir, slug, sub, f));
        }
        return out;
      },
      forgetSide: async (chat, keys) => { if (!this.#side) return false; await this.#side.forget(chat, keys); return true; },
      session: async (chat) => {
        const app = this.o.sessions ?? moveHost(); if (!app?.hasSession(chat)) return null;
        const dec = await this.hostChange.decision(chat); const host = dec.versions[dec.main]?.host; const self = toHex(this.id.deviceId);
        const elsewhere = typeof host === 'string' && host !== 'pending' && host !== self;
        return {
          losing: elsewhere || this.isOld(chat), file: this.#chatFile.fileFor(chat), working: app.replyRunning(chat) || app.messageWaiting(chat),
          // the same end and watch tab as a chat that moved away (move-follow.ts)
          end: async () => {
            const ended = await app.endSession(chat); this.#oldSession.delete(chat);
            if (elsewhere && ended.sessionId !== undefined) await this.#watchOpens?.open(chat, ended.windowId, ended.sessionId);
          },
        };
      },
      quietMs: this.o.fileQuietMs ?? FILE_QUIET_MS,
      catchUp: async () => { await this.#feed?.poke(); },
      refollow: (chat) => this.#feed?.refollow(chat), step: this.o.eraseStep,
    });
  }
  /** The app itself ended a session of this chat (version-erase.ts `sessionClosed`). */
  sessionClosed(chat: string): void { this.#eraser?.sessionClosed(chat); if (this.#erasing.has(chat)) this.eraseSoon(chat); }
  /** Apply a chat's deletions, once the feed has started (a file must be read before anything is judged unwanted). */
  eraseSoon(chat: string): void {
    if (!this.#eraser || (this.o.chatRoots?.length && !this.#feedStarted)) return;
    this.bg('delete another version of a chat (tried again shortly)', this.#eraser.run(chat));
  }
  #feedStarted = false;
  async renameChat(chatId: string, title: string, at?: number): Promise<void> { if (!this.#ctl) throw new Error('the control log is not running'); await this.#ctl.rename(chatId, title, at); }
  /** The one name the chat has on every device, or null when it has none. */
  async nameOfChat(chatId: string): Promise<{ title: string; renamed: boolean; at: number } | null> {
    const row = this.#ctl ? await this.#ctl.row(chatId) : null;
    return row?.title ? { title: row.title, renamed: row.titleSource === 'renamed', at: row.titleAt } : null;
  }
  /** WHY (2026-12-17, names that did not sync): does the control log hold anything for this chat? A rename or flag of a chat nobody here knows must not invent log entries for it, so callers that only have an id ask first. */
  knowsChat(chatId: string): Promise<boolean> { return this.steady(async () => !!this.#ctl && (await this.#ctl.row(chatId)).entryCount > 0); }
  /**
   * WHY (2026-12-17): the app's own automatic title (it names a chat after a few messages) only ever reached this device's list; other devices showed the first message. It goes out as the chat's SUMMARY title,
   * the lowest-ranking name: a person's rename (a `renamed` entry) always beats it, and a newer generated title replaces an older one. Only the device the chat runs on writes it (one writer per chat).
   * Without a summary yet it is kept and goes out with the first one (summaryIfHost).
   */
  async titleGenerated(chatId: string, title: string): Promise<void> {
    const ctl = this.#ctl; const hc = this.#hostChange;
    if (!ctl || !hc || !this.#hostEntries.get(chatId) || this.#newer.has(chatId) || !title.trim()) return;
    this.#generatedTitles.set(chatId, title);
    const control = (await hc.decision(chatId)).control;
    if (control.titleSource === 'renamed' || control.title === title) return;       // a person's rename stays; nothing to say twice
    const last = control.summary; if (!last) return;                                 // no summary yet: the first one carries it
    await ctl.summary(chatId, { title, projectId: last.projectId, ...(last.projectDir ? { projectDir: last.projectDir, projectRel: last.projectRel } : {}), projectName: last.projectName, lastLineAt: last.lastLineAt, lines: last.lines, replyEndLines: last.replyEndLines, model: last.model });
  }
  readonly #generatedTitles = new Map<string, string>();
  /**
   * WHY (2026-12-17): Claude Code's /rename writes a `custom-title` line in the chat file. That is a PERSON's rename, but the mesh only read it as a summary title, which loses to any earlier rename made in the app (so the
   * /rename vanished), and it went out only after the next finished reply. Now a NEW custom title in the file is written at once as a rename: it sees every earlier entry, so it beats them all. The title already in the file when
   * this device first looks is the baseline and is not re-sent (an old /rename must never beat a newer rename made since).
   */
  private async customTitleBaseline(chat: string): Promise<void> {
    if (this.#customSeen.has(chat)) return;
    const file = this.#feed?.pathOf(chat); if (!file) return;
    this.#customSeen.set(chat, await lastCustomTitle(file));
  }
  private async customTitleIfHost(chat: string): Promise<void> {
    const ctl = this.#ctl; const file = this.#feed?.pathOf(chat);
    if (!ctl || !file || !this.#hostEntries.get(chat)) return;
    const custom = await lastCustomTitle(file);
    if (!this.#customSeen.has(chat)) { this.#customSeen.set(chat, custom); return; }
    if (custom === null || custom === this.#customSeen.get(chat)) return;
    this.#customSeen.set(chat, custom);
    if ((await this.#hostChange?.decision(chat))?.control.title === custom) return;
    await ctl.rename(chat, custom);
  }
  readonly #customSeen = new Map<string, string | null>();

  // ---------------------------------------------------------------- the read path (no screen yet): what a chat list and a chat view will consume
  /** Chat-list rows (design 6.5) for every chat this device holds, from the store and the replicator. Read only. */
  /** True while the chat store and replicator run (a device that just left its set, or has none, has no store running: its chat list is empty here, never an error). */
  chatsReady(): boolean { return !!this.#rep && !!this.#repStore; }
  /** Chats with no message yet whose folder and model this device was told (they are nowhere in the store). Memory only: such a chat does not outlive the app. */
  readonly #fresh = new Map<string, FreshChat>();
  async chats(only?: string): Promise<ChatRow[]> {
    const rows = await this.steady(() => this.chatsNow(only));
    return this.#fresh.size === 0 ? rows : rows.map((r) => { const f = r.empty ? this.#fresh.get(r.chatId) : undefined; return f ? { ...r, project: f.cwd, model: f.model } : r; });
  }
  /** Every read the window can make at any moment goes through this. */
  private async steady<T>(read: () => Promise<T>): Promise<T> {
    for (let tried = 0; ; tried++) {
      const store = this.#repStore;
      try { return await read(); }
      catch (e) {
        // WHY asked again: a change of group puts the store away under a read that is running. Only then is the restart waited for (code inside a restart that reads must not wait for itself).
        if (tried >= 3 || !(e instanceof StoreError && e.code === 'closed') || (!this.#restarting && this.#repStore === store)) throw e;
        // (bounded: a switch whose saving keeps failing must not leave the screen waiting for ever)
        await Promise.race([this.#restarting, new Promise<void>((done) => { setTimeout(done, 20_000).unref?.(); })]);
      }
    }
  }
  private async chatsNow(only?: string): Promise<ChatRow[]> { if (!this.chatsReady()) return []; const hc = this.#hostChange; const ctl = this.#ctl; return (await this.withoutHelperCopies((await listChats({ control: hc && ctl ? { decision: (c) => hc.decision(c), chats: () => ctl.chats(), entries: (c) => ctl.entries(c) } : undefined, rep: this.rep, store: this.#repStore as import('./store').ChatStore, roster: this.roster, self: this.id.deviceId }, only)).filter((r) => !this.#foldedStrays.has(r.chatId) || this.#chatFile.has(r.chatId)))).map((r) => (this.#newer.has(r.chatId) ? { ...r, updateNeeded: true as const } : r)); }
  /** WHY: earlier versions copied each helper of a YouCoded chat as a chat of its own. They are left out of the list by what their first line says (the same answer on every device that holds it); nothing is deleted. */
  readonly #helperCopies = new Map<string, boolean>();
  private async withoutHelperCopies(rows: ChatRow[]): Promise<ChatRow[]> {
    for (const r of rows) {
      const v = r.versions.find((x) => x.lines > 0);
      if (!helpersSitAmongChats(r.runtime) || this.#helperCopies.has(r.chatId) || !v) continue;
      try { this.#helperCopies.set(r.chatId, isHelperHeader((await this.chatLines(v.version, 0, 1))[0])); }
      catch { /* benign: the first line is not held here just now: listed, and asked again next time */ }
    }
    return rows.filter((r) => !this.#helperCopies.get(r.chatId));
  }
  /** The chat list as a person sees it: `chats()` without the leftover copies of a moved chat (chat-fold.ts). Callers that decide things (moves, hosts) use `chats()`. */
  async chatList(): Promise<ChatRow[]> {
    const rows = await this.chats(); const rep = this.#rep; const hc = this.#hostChange; if (!rep) return rows;
    // never folded: a chat running here, or carrying its own name, a pin or any flag (the control log says; the same answer everywhere)
    // WHY not `runsHere`/host: a chat's host claim is made for every chat a device copies, including the leftover files, so "has a host" says nothing; what matters is a live app session on this device, or a name, a pin or any flag
    const mustStay = async (chat: string): Promise<boolean> => { if (meshHost()?.sessionIdForChat(chat)) return true; const c = (await hc?.decision(chat))?.control; return !!c && (c.titleSource === 'renamed' || Object.values(c.flags).some(Boolean)); };
    const hide = await foldedChats(rows, (w) => rep.describe(w), mustStay);
    return rows.filter((r) => !hide.has(r.chatId));
  }
  /** The person opened a chat: it is copied ahead of its turn. */
  preferChat(chat: string): void { this.#rep?.prefer(chat); }
  /** Lines [from, to) of one version (hex id) as raw bytes, each checked by the store. Throws 'evicted' or 'unknown version' by name. */
  async chatLines(versionHex: string, from: number, to: number): Promise<Buffer[]> {
    if (!/^[0-9a-f]{2,128}$/.test(versionHex)) throw new Error('bad version id');
    return readChatLines({ rep: this.rep, store: this.#repStore as import('./store').ChatStore, roster: this.roster, self: this.id.deviceId }, Buffer.from(versionHex, 'hex'), from, to);
  }
  /** What the chat feed has copied and what it is stuck on (named reasons, never chat text). Null when no chat folders are given. */
  chatFeedStatus(): FeedStatus | null { return this.#feed?.status() ?? null; }
  /** TEST CONTROL: look at every chat folder now and copy what grew, as a folder watcher would. */
  async chatFeedPoke(): Promise<void> { await this.#recovery; await this.#feed?.poke(); }
  private get rep(): import('./replicator').Replicator { if (!this.#rep || !this.#repStore) throw new Error('the replicator is not running (needs the replicator and a set)'); return this.#rep; }
  /** The replicator and its store, for the read below and for the rig and tests (tests/mesh/test-verbs.ts). */
  repParts(): { rep: import('./replicator').Replicator; store: import('./store').ChatStore; setId: Buffer } {
    return { rep: this.rep, store: this.#repStore as import('./store').ChatStore, setId: this.deviceOwner.k.setId as Buffer };
  }
  /** What this device holds of every chat copy, as advertised (the switch-over inventory compares these). */
  async repHeads(): Promise<Array<{ version: string; lines: number; hash: string; conversationHash: string; state: string; status: string }>> {
    const { rep } = this.repParts(); const out = [];
    for (const e of await rep.advertised()) out.push({ version: e.version.toString('hex'), lines: e.lines, hash: e.hash.toString('hex'), conversationHash: e.conversationHash.toString('hex'), state: e.state, status: (await rep.status(e.version)).state });
    return out;
  }

  // ---------------------------------------------------------------- a chat's side files: helpers' work, saved long results, to-do lists, plans (side-files/)
  #side: SideFiles | null = null;
  private startSideNow(link: Link): void {
    const roots = this.o.chatRoots; if (!roots?.length) return;
    link.follow(GROUP_FETCH);
    const side = new SideFiles({
      dir: path.join(this.dir, 'side'), roots, self: toHex(this.id.deviceId), link, clock: this.clock, log: this.o.log,
      isMember: (h) => this.isMember(h), online: (h) => this.deviceOwner.onNow()?.includes(h) ?? true,
      nameOf: (h) => this.roster.activeDevices().find((d) => toHex(d.deviceId) === h)?.name ?? null,
      phone: /android|ios|iphone|ipad/i.test(this.o.platform), keepsOld: () => this.keepsOldChatsInFull(), superHost: () => this.superHostId(), chats: (only) => this.sideChats(only), running: (chat) => moveHost()?.hasSession(chat) ?? false, landed: (chat, keys) => moveHost()?.helpersLanded?.(chat, keys),
      fileFor: async (chat) => this.#chatFile.fileFor(chat) ?? (await findChatFile(this.o.chatFs ?? realFs, roots, chat)),
      folderFor: async (chat) => { const p = splitChatId(chat); const copy = p ? await this.ownCopy(chat) : null; return p && copy && this.#repStore ? this.#folderHere(p.runtime, (await this.#repStore.summary(copy.local)).cwd) : null; },
    });
    this.#side = side;
    this.bg('start fetching the work that is beside chats (tried at the next start)', side.start());
  }
  /** The name of the folder a chat's file belongs in on THIS device, for the project folder its lines record. */
  async #folderHere(runtime: Parameters<typeof defaultProjectFolder>[0], recorded: Parameters<typeof defaultProjectFolder>[1]): Promise<string | null> {
    return defaultProjectFolder(runtime, await this.localProjectFolder(recorded));
  }

  private async sideChats(only?: string[]): Promise<SideChat[]> {
    const hc = this.#hostChange; const ctl = this.#ctl; if (!hc || !ctl) return [];
    const out: SideChat[] = []; let n = 0;
    // who has run each chat: the writers of its copies
    const ran = new Map<string, Set<string>>(); const rep = this.#rep;
    for (const w of rep?.versions() ?? []) { const d = rep!.describe(w); if (d && !d.writer.equals(this.id.deviceId)) (ran.get(d.chatId) ?? ran.set(d.chatId, new Set()).get(d.chatId)!).add(toHex(d.writer)); }
    for (const chat of only ?? (await ctl.chats())) {
      const dec = await hc.decision(chat); const sum = dec.control.summary; const main = dec.versions[dec.main];
      // (a deleted chat can be restored, so what is kept of it here is left alone)
      if (main && !main.deleted && !this.#helperCopies.get(chat)) out.push({ chat, host: dec.control.host ?? null, stamp: `${dec.control.host}:${sum?.lines ?? 0}:${sum?.replyEndLines ?? 0}`, lastUsedMs: sum?.lastLineAt ?? 0, before: [...(ran.get(chat) ?? [])] });
      if (++n % 25 === 0) await new Promise<void>((r) => setImmediate(r));   // (thousands of chats: the thread is shared)
    }
    return out;
  }
  /** THE MOVE'S STEP (side-files/sync.ts `fetchSideFiles`): after the chat's file is placed here, before its program starts. `signal` = "go on without". */
  async fetchSideFiles(chat: string, from: string, o?: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void }): Promise<SideResult> { return this.#side ? this.#side.fetchSideFiles(chat, from, o) : { ok: false, reason: 'error', missing: { files: 0, bytes: 0 } }; }
  async sideSweep(): Promise<void> { await this.#side?.sweep(); }
  async onFrame(f: LinkFrame): Promise<void> {
    if (carriesData(f.body) && this.roster.signKeyFor(f.header.from)) this.deviceOwner.heardAt.set(toHex(f.header.from), Date.now());
    if (f.header.kind === KIND_WHERE) { this.requireMember(f); this.deviceOwner.onWhere(f.header.from, f.body); return; }
    // the replicator's own kinds (all start with `rep.`) belong to it; with no replicator running they are ignored like any unknown kind
    if (f.header.kind.startsWith('rep.')) { this.requireMember(f); return this.#rep?.onFrame(f); }
    // watching frames (live lane, group `live`): the host router and the watcher's proxies; with watching not running they are ignored like any unknown kind
    // "run it there" frames (move-chat.ts): own group, own kinds; ignored when watching is not running like any unknown kind
    if (f.group === GROUP_NEW_CHAT && isNewChatKind(f.header.kind)) { this.requireMember(f); await this.#newChats?.onFrame(f); return; }
    if (f.group === GROUP_MOVE && isMoveKind(f.header.kind)) { this.requireMember(f); await this.#mover?.onFrame(f); return; }
    if (f.group === GROUP_WATCH) { this.requireMember(f); await this.#watching?.onFrame(f); return; }
    // project-files frames (`files.*`): the carrier of the project this device holds; ignored when project files are not running
    if (MeshFilesTransport.handles(f.header.kind)) { this.requireMember(f); await this.projectOwner.files?.handleFrame(f); return; }
    // "copy this chat's project" frames (`fetch.*`, live): the answering side and the asking side; ignored when project files are not running
    if (f.group === GROUP_FETCH && FETCH_KINDS.has(f.header.kind)) { this.requireMember(f); await this.projectOwner.onFrameFetch(f); this.#side?.onFrame(f); return; }
    // control-log frames (`ctl.`) belong to the control log; with it not running they are ignored like any unknown kind
    if (CONTROL_KINDS.has(f.header.kind)) { this.requireMember(f); await this.#ctl?.onFrame(f); await this.#records?.onFrame(f); return; }
    await this.deviceOwner.onFrame(f);
  }
  /** Frames from a device this set has removed are refused. */
  requireMember(f: LinkFrame): void { if (!this.roster.signKeyFor(f.header.from)) throw new FrameReject('signer-removed'); }

  // ---------------------------------------------------------------- projects: what the app and the tests reach on the service
  superHostWaitingProjects(...a: Parameters<MeshProjects['superHostWaitingProjects']>) { return this.projectOwner.superHostWaitingProjects(...a); }
  superHostStatus(...a: Parameters<MeshProjects['superHostStatus']>) { return this.projectOwner.superHostStatus(...a); }
  filesOffReason(...a: Parameters<MeshProjects['filesOffReason']>) { return this.projectOwner.filesOffReason(...a); }
  largeFiles(...a: Parameters<MeshProjects['largeFiles']>) { return this.projectOwner.largeFiles(...a); }
  missingAt(...a: Parameters<MeshProjects['missingAt']>) { return this.projectOwner.missingAt(...a); }
  largeFile(...a: Parameters<MeshProjects['largeFile']>) { return this.projectOwner.largeFile(...a); }
  projectShared(...a: Parameters<MeshProjects['projectShared']>) { return this.projectOwner.projectShared(...a); }
  projectNeedsSync(...a: Parameters<MeshProjects['projectNeedsSync']>) { return this.projectOwner.projectNeedsSync(...a); }
  recheckAbsent(...a: Parameters<MeshProjects['recheckAbsent']>) { return this.projectOwner.recheckAbsent(...a); }
  syncPersonalPages(...a: Parameters<MeshProjects['syncPersonalPages']>) { return this.projectOwner.syncPersonalPages(...a); }
  syncPersonalFiles(...a: Parameters<MeshProjects['syncPersonalFiles']>) { return this.projectOwner.syncPersonalFiles(...a); }
  registerProject(...a: Parameters<MeshProjects['registerProject']>) { return this.projectOwner.registerProject(...a); }
  resetupProject(...a: Parameters<MeshProjects['resetupProject']>) { return this.projectOwner.resetupProject(...a); }
  onProjectAttention(...a: Parameters<MeshProjects['onProjectAttention']>) { return this.projectOwner.onProjectAttention(...a); }
  heldFiles(...a: Parameters<MeshProjects['heldFiles']>) { return this.projectOwner.heldFiles(...a); }
  restoreHeldFiles(...a: Parameters<MeshProjects['restoreHeldFiles']>) { return this.projectOwner.restoreHeldFiles(...a); }
  projectChats(...a: Parameters<MeshProjects['projectChats']>) { return this.projectOwner.projectChats(...a); }
  projectAttention(...a: Parameters<MeshProjects['projectAttention']>) { return this.projectOwner.projectAttention(...a); }
  unshareFolder(...a: Parameters<MeshProjects['unshareFolder']>) { return this.projectOwner.unshareFolder(...a); }
  get onFailingSaves() { return this.projectOwner.onFailingSaves; }
  set onFailingSaves(v) { this.projectOwner.onFailingSaves = v; }
  failingProjects(...a: Parameters<MeshProjects['failingProjects']>) { return this.projectOwner.failingProjects(...a); }
  lookAtProjects(...a: Parameters<MeshProjects['lookAtProjects']>) { return this.projectOwner.lookAtProjects(...a); }
  waitingProjects(...a: Parameters<MeshProjects['waitingProjects']>) { return this.projectOwner.waitingProjects(...a); }
  retryProject(...a: Parameters<MeshProjects['retryProject']>) { return this.projectOwner.retryProject(...a); }
  isWatching(...a: Parameters<MeshProjects['isWatching']>) { return this.projectOwner.isWatching(...a); }
  reconcileSyncedProjects(...a: Parameters<MeshProjects['reconcileSyncedProjects']>) { return this.projectOwner.reconcileSyncedProjects(...a); }
  stopFolder(...a: Parameters<MeshProjects['stopFolder']>) { return this.projectOwner.stopFolder(...a); }
  stopsSeen(...a: Parameters<MeshProjects['stopsSeen']>) { return this.projectOwner.stopsSeen(...a); }
  switchOnAgain(...a: Parameters<MeshProjects['switchOnAgain']>) { return this.projectOwner.switchOnAgain(...a); }
  stoppedProjectAt(...a: Parameters<MeshProjects['stoppedProjectAt']>) { return this.projectOwner.stoppedProjectAt(...a); }
  syncAgain(...a: Parameters<MeshProjects['syncAgain']>) { return this.projectOwner.syncAgain(...a); }
  removedProjectAt(...a: Parameters<MeshProjects['removedProjectAt']>) { return this.projectOwner.removedProjectAt(...a); }
  shareFolder(...a: Parameters<MeshProjects['shareFolder']>) { return this.projectOwner.shareFolder(...a); }
  shareVerdict(...a: Parameters<MeshProjects['shareVerdict']>) { return this.projectOwner.shareVerdict(...a); }
  sharedProject(...a: Parameters<MeshProjects['sharedProject']>) { return this.projectOwner.sharedProject(...a); }
  localProjectFolder<T extends string | null>(recorded: T): Promise<T | string> { return this.projectOwner.localProjectFolder(recorded); }
  projectIsHereFor(...a: Parameters<MeshProjects['projectIsHereFor']>) { return this.projectOwner.projectIsHereFor(...a); }
  otherProjects(...a: Parameters<MeshProjects['otherProjects']>) { return this.projectOwner.otherProjects(...a); }
  fetchProjectFacts(...a: Parameters<MeshProjects['fetchProjectFacts']>) { return this.projectOwner.fetchProjectFacts(...a); }
  fetchProject(...a: Parameters<MeshProjects['fetchProject']>) { return this.projectOwner.fetchProject(...a); }
  cancelFetch(...a: Parameters<MeshProjects['cancelFetch']>) { return this.projectOwner.cancelFetch(...a); }
  fetchActive(...a: Parameters<MeshProjects['fetchActive']>) { return this.projectOwner.fetchActive(...a); }
  onFetchEvent(...a: Parameters<MeshProjects['onFetchEvent']>) { return this.projectOwner.onFetchEvent(...a); }
  get watchOpens() { return this.#watchOpens; }
  get repNow() { return this.#rep; }
  get side() { return this.#side; }
  get watching() { return this.#watching; }
  get ctl() { return this.#ctl; }
  get erasing() { return this.#erasing; }
  get hostChangeNow() { return this.#hostChange; }
  get hostWaiting() { return this.#hostWaiting; }

  // ---------------------------------------------------------------- devices: what the app and the tests reach on the service
  get seen() { return this.deviceOwner.seen; }
  get inbox() { return this.deviceOwner.inbox; }
  openRelay(...a: Parameters<MeshDevices['openRelay']>) { return this.deviceOwner.openRelay(...a); }
  isSetOfOne(...a: Parameters<MeshDevices['isSetOfOne']>) { return this.deviceOwner.isSetOfOne(...a); }
  inSet(...a: Parameters<MeshDevices['inSet']>) { return this.deviceOwner.inSet(...a); }
  get id() { return this.deviceOwner.id; }
  resealKeys(...a: Parameters<MeshDevices['resealKeys']>) { return this.deviceOwner.resealKeys(...a); }
  superHostId(...a: Parameters<MeshDevices['superHostId']>) { return this.deviceOwner.superHostId(...a); }
  superHostElsewhere(...a: Parameters<MeshDevices['superHostElsewhere']>) { return this.deviceOwner.superHostElsewhere(...a); }
  keepers(...a: Parameters<MeshDevices['keepers']>) { return this.deviceOwner.keepers(...a); }
  isKeeper(...a: Parameters<MeshDevices['isKeeper']>) { return this.deviceOwner.isKeeper(...a); }
  holdsRole(...a: Parameters<MeshDevices['holdsRole']>) { return this.deviceOwner.holdsRole(...a); }
  makeSuperHost(...a: Parameters<MeshDevices['makeSuperHost']>) { return this.deviceOwner.makeSuperHost(...a); }
  stopSuperHost(...a: Parameters<MeshDevices['stopSuperHost']>) { return this.deviceOwner.stopSuperHost(...a); }
  renameThisDevice(...a: Parameters<MeshDevices['renameThisDevice']>) { return this.deviceOwner.renameThisDevice(...a); }
  waitingFor(...a: Parameters<MeshDevices['waitingFor']>) { return this.deviceOwner.waitingFor(...a); }
  waitingForSuperHost(...a: Parameters<MeshDevices['waitingForSuperHost']>) { return this.deviceOwner.waitingForSuperHost(...a); }
  directSetting(...a: Parameters<MeshDevices['directSetting']>) { return this.deviceOwner.directSetting(...a); }
  directAskShown(...a: Parameters<MeshDevices['directAskShown']>) { return this.deviceOwner.directAskShown(...a); }
  setDirectAskShown(...a: Parameters<MeshDevices['setDirectAskShown']>) { return this.deviceOwner.setDirectAskShown(...a); }
  setDirectEnabled(...a: Parameters<MeshDevices['setDirectEnabled']>) { return this.deviceOwner.setDirectEnabled(...a); }
  whoIsOn(...a: Parameters<MeshDevices['whoIsOn']>) { return this.deviceOwner.whoIsOn(...a); }
  directPort(...a: Parameters<MeshDevices['directPort']>) { return this.deviceOwner.directPort(...a); }
  directClockSkew(...a: Parameters<MeshDevices['directClockSkew']>) { return this.deviceOwner.directClockSkew(...a); }
  directDial(...a: Parameters<MeshDevices['directDial']>) { return this.deviceOwner.directDial(...a); }
  directCut(...a: Parameters<MeshDevices['directCut']>) { return this.deviceOwner.directCut(...a); }
  cloudCaching(...a: Parameters<MeshDevices['cloudCaching']>) { return this.deviceOwner.cloudCaching(...a); }
  setCloudCaching(...a: Parameters<MeshDevices['setCloudCaching']>) { return this.deviceOwner.setCloudCaching(...a); }
  newerDevices(...a: Parameters<MeshDevices['newerDevices']>) { return this.deviceOwner.newerDevices(...a); }
  unusableDevices(...a: Parameters<MeshDevices['unusableDevices']>) { return this.deviceOwner.unusableDevices(...a); }
  selfName(...a: Parameters<MeshDevices['selfName']>) { return this.deviceOwner.selfName(...a); }
  isOn(...a: Parameters<MeshDevices['isOn']>) { return this.deviceOwner.isOn(...a); }
  createSet(...a: Parameters<MeshDevices['createSet']>) { return this.deviceOwner.createSet(...a); }
  refreshHoldings(...a: Parameters<MeshDevices['refreshHoldings']>) { return this.deviceOwner.refreshHoldings(...a); }
  openPairing(...a: Parameters<MeshDevices['openPairing']>) { return this.deviceOwner.openPairing(...a); }
  openPairingViaRelay(...a: Parameters<MeshDevices['openPairingViaRelay']>) { return this.deviceOwner.openPairingViaRelay(...a); }
  isMember(...a: Parameters<MeshDevices['isMember']>) { return this.deviceOwner.isMember(...a); }
  devicesOnline(...a: Parameters<MeshDevices['devicesOnline']>) { return this.deviceOwner.devicesOnline(...a); }
  presenceOkSince(...a: Parameters<MeshDevices['presenceOkSince']>) { return this.deviceOwner.presenceOkSince(...a); }
  downtimeSuspect(...a: Parameters<MeshDevices['downtimeSuspect']>) { return this.deviceOwner.downtimeSuspect(...a); }
  holdingCounts(...a: Parameters<MeshDevices['holdingCounts']>) { return this.deviceOwner.holdingCounts(...a); }
  closeInvite(...a: Parameters<MeshDevices['closeInvite']>) { return this.deviceOwner.closeInvite(...a); }
  pairingState(...a: Parameters<MeshDevices['pairingState']>) { return this.deviceOwner.pairingState(...a); }
  pairingPrompt(...a: Parameters<MeshDevices['pairingPrompt']>) { return this.deviceOwner.pairingPrompt(...a); }
  hostPairingMessage(...a: Parameters<MeshDevices['hostPairingMessage']>) { return this.deviceOwner.hostPairingMessage(...a); }
  hostPairingDecide(...a: Parameters<MeshDevices['hostPairingDecide']>) { return this.deviceOwner.hostPairingDecide(...a); }
  joinStart(...a: Parameters<MeshDevices['joinStart']>) { return this.deviceOwner.joinStart(...a); }
  joinMessage(...a: Parameters<MeshDevices['joinMessage']>) { return this.deviceOwner.joinMessage(...a); }
  cancelJoin(...a: Parameters<MeshDevices['cancelJoin']>) { return this.deviceOwner.cancelJoin(...a); }
  joinPrompt(...a: Parameters<MeshDevices['joinPrompt']>) { return this.deviceOwner.joinPrompt(...a); }
  joinDecide(...a: Parameters<MeshDevices['joinDecide']>) { return this.deviceOwner.joinDecide(...a); }
  joinWithCode(...a: Parameters<MeshDevices['joinWithCode']>) { return this.deviceOwner.joinWithCode(...a); }
  joinStatus(...a: Parameters<MeshDevices['joinStatus']>) { return this.deviceOwner.joinStatus(...a); }
  sendNote(...a: Parameters<MeshDevices['sendNote']>) { return this.deviceOwner.sendNote(...a); }
  deviceNotices(...a: Parameters<MeshDevices['deviceNotices']>) { return this.deviceOwner.deviceNotices(...a); }
  forgetRemovedSet(...a: Parameters<MeshDevices['forgetRemovedSet']>) { return this.deviceOwner.forgetRemovedSet(...a); }
  removedHere(...a: Parameters<MeshDevices['removedHere']>) { return this.deviceOwner.removedHere(...a); }
  ackDeviceNotices(...a: Parameters<MeshDevices['ackDeviceNotices']>) { return this.deviceOwner.ackDeviceNotices(...a); }
  disconnectedTooLong(...a: Parameters<MeshDevices['disconnectedTooLong']>) { return this.deviceOwner.disconnectedTooLong(...a); }
  joinedBy(...a: Parameters<MeshDevices['joinedBy']>) { return this.deviceOwner.joinedBy(...a); }
  removeDevice(...a: Parameters<MeshDevices['removeDevice']>) { return this.deviceOwner.removeDevice(...a); }
  resetReadPosition(...a: Parameters<MeshDevices['resetReadPosition']>) { return this.deviceOwner.resetReadPosition(...a); }
  setOffline(...a: Parameters<MeshDevices['setOffline']>) { return this.deviceOwner.setOffline(...a); }
  hasRelayServer(...a: Parameters<MeshDevices['hasRelayServer']>) { return this.deviceOwner.hasRelayServer(...a); }
  status(...a: Parameters<MeshDevices['status']>) { return this.deviceOwner.status(...a); }
  get direct() { return this.deviceOwner.direct; }
}

