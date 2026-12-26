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
import { NO_FOLDER_DIR_NAME, NO_FOLDER_PROJECT_ID } from '../../shared/no-folder';
import { ownNoFolder } from '../no-folder';
import { toHex, utf8 } from './crypto/bytes';
import { meetingIdFor, signRosterStatement } from './crypto/relay-auth';
import { initAdapterState } from './store/adapter';
import { defaultChainSeeds } from './store/chain';
import { checkRemovalChain } from './removal-chain';
import { newSetSecret } from './crypto/keys';
import { encodeStatement, signStatement } from './crypto/generation';
import { DeviceCore, GenBook, type Out } from './device-core';
import { deviceIdFor, setIdFor, type DeviceIdentity } from './crypto/identity';
import { clampAt } from './control/clock';
import { makeGenesisEntry, makeRemoveEntry, makeRenameEntry, makeSuperHostEntry, sanitizeDeviceName, parseEntry, encodeEntry, seenForNextEntry, type SignedEntry } from './crypto/roster';
import { asMap } from './crypto/cbor';
import { JoinFlow } from './join-flow';
import { JoinRefused, legacySetIds, readFeedBase, writeFeedBase, type SwitchStep } from './join-sets';
import { summarize, type HoldingCounts, type MergeOffer, type JoiningInfo } from './crypto/pairing';
import type { RosterVerifier } from './crypto/roster';
import { relayCarrier } from './carrier-relay';
import { startDirect } from './direct';
import { PathCarrier } from './direct/path-carrier';
import { KeeperPath } from './keeper-path';
import { HoldingPolicy } from './holding-policy';
import { privateInterfaceAddresses, type Discovery } from './direct/discovery';
import type { DirectCarrier } from './direct/peers';
import { FrameReject, FrameWait, Link, RelayOff, type Carrier, type LinkFrame } from './link';
import { SendBudget } from './send-budget';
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
import { offHolder } from './files/off-holder';
import { INTERNAL_PROJECT_IDS, PERSONAL_FILES_ID, PERSONAL_PAGES_ID } from './files/internal-projects';
import { containedIn } from './entry-copy';
import { askEverything, pickCarried } from './carried-mode';
import { carryWaiting } from './waiting-words';
import { cleanedSetting, liveStops, projectKey, stopKey, tokensOf, UNREADABLE } from './control/settings';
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
import { MeshKeyStore, type MeshKeys, type SecretSealer } from './keystore';
import { RelaySyncState } from './relay-sync';
import { MeetingClient } from './meeting-client';
import { generateCode } from './crypto/pairing';
import { adoptPairing, MEETING_PART_LENGTH, newTypedCode, PairingHost, PairingJoiner, parseTypedCode } from './pair-flow';
import { RelayClient } from './relay-client';
import { RosterStore } from './roster-store';
/** How long the relay keeps device-list frames for a device that is off (the relay's own CONTROL_FRAME_TTL_MS). */
const RELAY_KEEPS_MS = 90 * 24 * 3_600_000;
import { DeviceSeen } from './device-seen';
import fs, { existsSync, renameSync } from 'fs';
import { analyseLine, replyEndStep, type ReplyState } from './store/classify';
import { ensureDir, readFileIfExists, syncDir, writeFileDurable } from './fs-durable';
import { Eraser, eraseFlag } from './version-erase';
import type { MoveHostApp } from './move-bridge';
import type { ChatStore } from './store';
import { listSide } from './side-files/list';
import { freeBytesNear } from './files/fetch-place';
import { isDiskFull } from './store/storeutil';
import { noRoomWords } from '../../renderer/utils/notice-words';
import { generateIdentity, signWith, verifySig } from './crypto/identity';
import { KIND_WHERE, parseWhere, whereBody } from './direct/where';
import { GROUP_ROSTER, GROUP_TEST_NOTE, KIND_HEADS, KIND_NOTE, KIND_ROSTER, noteBody, parseNoteBody, rosterBody } from './wire';
import { reportFailure } from '../report-failure';
import { dropTurns } from '../chatsearch-index/index-store';
import { LARGE_FILE_BYTES } from './files/large';
import type { LargeRow } from './files/large-fetch';
import { within } from './files/missing-words';
import { MeshFilesTransport } from './files/transport';
import { MeshProject } from './files/project';
import { githubProjectId, olderGitHubHistory, repositoryName } from './files/github-history';
import { setCarrierPrograms } from './files/git-run';
import { FetchClient, FetchHolder, type HeldProject } from './files/fetch';
import { FETCH_KINDS, GROUP_FETCH } from './files/fetch-wire';
import { OtherProjects } from './other-projects';
import { PROJECT_REF, SuperHostProjects, readStatus, statusText, type SuperHostStatus, type WaitingProject } from './super-host-projects';
import { ProjectFetcher, type StopsSeen, type FetchEvent, type FetchFacts, type FetchFailure } from './files/fetcher';
import { ProjectIds } from './files/project-ids';
import { ProjectRefs, placeInside } from './files/project-refs';
import { isNewerEntry } from './control/entries';
import { loadKept, saveKept } from './kept-file';
import type { MeshOtherProject, SendHold } from '../../shared/mesh-devices-types';
import { projectFolderIsHere } from './project-here';
import { checkShareable, cannotShareWhy, realOrResolved } from './files/share-guard';
import { repoNameForSpace } from '../sync-spaces/space-manager';
import { UNWATCHED_PERSONAL } from '../sync-spaces/personal-folders';
import { setMeshRoot, setMeshStopped, hasMeshMarker, hasOriginRemote, meshFolderIdentity, readMeshMarkerId, meshStoppedPaths } from './files/mesh-roots';
import { ensureYoucodedExcluded } from './files/git-exclude';
import { ProjectWatcher } from './files/watcher';
import type { SyncSpace } from '../sync-spaces/types';
import { startWatching, GROUP_WATCH } from './watch';
import type { SessionProxy } from './watch/proxy';
import { makeHostPort } from './watch/host-port';
import { SendLedger, withSendLedger } from './watch/send-ledger';
import { meshHost, meshWatcher, onHostMeta, registerChatAliases, onHostStatus, onSessionPublish, onTranscriptStart } from './watch/app-bridge';
import { SLOW_LINK_MS } from './watch/times';
import { kindOfChatId, type MeshChatKind, byKind, writtenByYouCoded, helpersSitAmongChats } from '../../shared/mesh-chat-kind';

type MeshLog = (event: string, fields?: Record<string, string | number | boolean>) => void;
type ResetupResult = { ok: true } | { ok: false; reason: 'unknown-project' | 'not-needed' | 'folder-not-here' | 'folder-is-another-project' | 'not-running' | 'failed' };
/** The longest device name a person may type (characters, before cleaning). */
export const MAX_RENAME_CHARS = 120;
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
export type RemovalOutcome = 'done' | 'pending';

export interface InboxItem { from: string; counter: number; text: string }
/** One thing that happened to the set that this device did not do itself (see MeshService.deviceNotices). `key` is what acknowledging names; `by` is the signer's device id. */
/** The control-log flag that says an open of a chat was closed by the person: `closed:<open token>`. */
/** How long this device waits for lines or an entry another device has just sent. */
const HELD_WAIT_MS = 8_000;
const NEWS_STEP_MS = 250;
/** How long a moved chat's start waits for files that did not come beforehand. The screen waits longer than this plus the fetch before it (continue-wait.ts). */
/** How long one answer waits for them before saying "not yet": inside the time the asking device listens (move-chat.ts). */
const SIDE_FILES_ANSWER_MS = 30_000;
/** Begins the token of a stop that only undoes a "sync it again" that came to nothing. */
const UNDO = 'u-';
/** How long after start a waiting project says nothing while the relay has not yet said who is on. */
const SETTLE_MS = 5_000;
/** A device that sent us data this recently is on, whatever a late presence answer says. */
const HEARD_MS = 5_000;
/** While something here waits on a device, who is on is asked again at most this often: the relay only drops a silent device when somebody asks. */
const ASK_WHILE_WAITING_MS = 15_000;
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
export interface DeviceNotice {
  key: string; kind: 'added' | 'removed' | 'removed-here' | 'followed'; device: string; name: string; by: string; byName: string;
  /** `followed` only: the other devices now paired with this one, and the `added` keys this one notice stands for. */
  names?: string[]; alsoAck?: string[];
}
export interface MeshStatus {
  deviceId: string;
  inSet: boolean;
  keystore: string;
  relay: string;
  rosterCount: number;
  rosterIds: string[];
  /** Short ids of devices that are on the roster and not removed. */
  activeDevices: string[];
  removedDevices: string[];
  generations: number[];
  /** The generation new frames are sealed under, or null while none is held for the removals this device knows of. */
  currentGeneration: number | null;
  /** Devices on the roster that have not signed an entry of their own yet (pairing not finished). */
  pendingDevices: string[];
  parkedEntries: number;
  inbox: number;
  repairedTailBytes: number;
  parkedRoster: number;
  /** Frames this device refused, by reason (never content), and the latest few with the sender's 8-character id prefix. */
  rejections: { counts: Record<string, number>; recent: Array<{ group: string; seq: number; from: string; reason: string }> };
  /** Frames waiting to be judged (their signer, secret or roster entry has not arrived). */
  waitingFrames: number;
  /** Devices whose removal is recorded here but not yet accepted by the relay ("removal pending"). */
  removalsPending: string[];
  /** Own roster changes the relay has not accepted yet, and refusals it gave, by reason. */
  relayPending: number;
  /** Whether the relay is storing frames for this set (its per-set switch): true/false as the relay last said, null before it has said or with no relay. */
  holding: boolean | null;
  /** True while the relay refuses this device although its own device list still shows it as a member (it keeps retrying; nothing is treated as removal). */
  relayRefusesListedDevice: boolean;
  /** The relay turned this device's sign-in down outright (a group that does not list it, or whose room was erased or retired); it keeps asking slowly. */
  groupRefusesThisDevice: boolean;
  /** Devices connected over the same-wifi direct path right now (empty when that path is off). */
  directPeers: string[];
  relayRefusals: Record<string, number>;
  /** Members judged to be flooding the roster (entries ignored), roster entries refused by reason, and entries still allowed in the log. */
  flaggedDevices: string[];
  rosterRejected: Record<string, number>;
  rosterHeadroom: number;
  /** Pairings this device hosted whose new device has not been seen on the relay yet. */
  unconfirmedJoins: string[];
  rosterGaps: number;
  /** Joining two sets: a genuine note moved this device's set but did not reach this device (nobody who followed knew of it): pair it again. Null otherwise. */
  leftInOldSet: { by: string; toSet: string } | null;
  /** Notes whose writer has since been removed, and the devices named in each that may have followed before they heard (data only). */
  removedInviters: Array<{ by: string; listed: string[] }>;
  /** This device was the super-host and stopped because another device is: that device's id, until this one is made super-host again. */
  superHostStoodDown: string | null;
  /** When this device last heard any other device, if longer ago than the relay keeps things: it may have to be paired again. */
  othersSilentSince: number | null;
  /** A removal statement the relay handed this device was refused: 'too-long' (more statements than any real history has) or 'does-not-check-out' (forged, cut down, reordered, or from a device not trusted at that point). Null when none. */
  removalNotBelieved: 'too-long' | 'does-not-check-out' | null;
  /** How many doorbells the relay has rung on this device (each makes the link fetch). The rig asserts catch-up is bell-driven. */
  doorbells: number;
  /** This device runs as a super-host (the `keeper` option). */
  keeper: boolean;
  /** Devices (hex ids) that have said they are super-hosts and are still on the roster. */
  keepers: string[];
  /** A frame for everyone is waiting because the relay will not hold it and no super-host is reachable. */
  waitingForSuperHost: boolean;
  /** Who frames are waiting for because the relay refused them: device names, or "everyone". Empty when nothing waits. */
  waitingFor: string[];
  /** The owner switched the relay fallback off. */
  fallbackOff: boolean;
}

// WHY these relay answers are retried and the rest are not: a rate limit or a network trouble passes, a refusal such as `banned` or
// `bad-ancestry` never will, and retrying it forever would only hide it.
const TRANSIENT = new Set(['roster-rate-limited', 'rate-limited', 'too-fast', 'relay-busy']);
const ADD_PATIENCE = new Set(['already-member']);

/** A carrier that is never connected (see `activate`): nothing is fetched or passed, and the link keeps no durable frame for it (`standIn`). */
function offlineCarrier(): Carrier {
  return {
    connected: false, standIn: true,
    hold: () => Promise.reject(new RelayOff()),
    fetchAfter: () => Promise.resolve({ frames: [], more: false }),
    received: () => Promise.resolve(),
    ring: () => undefined, onRing: () => undefined, onConnected: () => undefined,
    pass: () => false, onPass: () => undefined,
  };
}
/** The working folders named inside a few of the transcripts in one transcript folder (the first lines hold them). Reads at most three files, 64 KB each. */
async function transcriptCwds(dir: string): Promise<string[]> {
  const out = new Set<string>();
  const names = (await fs.promises.readdir(dir).catch(() => [] as string[] /* benign: unreadable means no evidence */)).filter((n) => n.endsWith('.jsonl')).slice(0, 3);
  for (const n of names) {
    const fh = await fs.promises.open(path.join(dir, n), 'r').catch(() => null /* benign: unreadable means no evidence */); if (!fh) continue;
    try {
      const buf = Buffer.alloc(64 * 1024); const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      for (const line of buf.subarray(0, bytesRead).toString('utf8').split('\n')) {
        try { const j = JSON.parse(line) as { cwd?: unknown }; if (typeof j.cwd === 'string' && path.isAbsolute(j.cwd)) { out.add(j.cwd); break; } } catch { /* benign: a cut or non-JSON line carries no folder */ }
      }
    } finally { await fh.close().catch(() => { /* benign: nothing more to do with a file that will not close */ }); }
  }
  return [...out];
}

/** A pairing was asked for while no relay address is set (a typed error, so callers never match on its words). */
/** The failures a service that is finishing for good is expected to see (a store or link that was closed under it): not the others, which stay reported. */
const endOfService = (cause: unknown): boolean => /\b(closed|stopped|not connected)\b/i.test(cause instanceof Error ? cause.message : String(cause ?? ''));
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

export class NoRelayConfiguredError extends Error { constructor() { super('no relay configured'); this.name = 'NoRelayConfiguredError'; } }

/** A lost same-wifi connection is offered this device's address again no sooner than this. */
const TELL_AGAIN_MS = 60_000;
/** A project id as a file name, as the save counter's file is named (files/project.ts). */
const projectFileName = (id: string): string => id.replace(/[^\w.-]/g, '_');

/** The answer to a copy question one device asks another. */
export type RemoteCopy = { ok: true; facts?: FetchFacts; job?: string; event?: FetchEvent & { chat: string | null } } | { ok: false; failure: FetchFailure };

/** How long a quit waits for a project's sync round that is under way. */
const QUIT_ROUND_MS = 300;
/** Room left over after a chat that moves in: the store's new lines, journals, what the estimate misses. */
const ROOM_SPARE = 64 * 1024 * 1024;
/** The name of one of YouCoded's own projects (stopped and recorded by name too), from any device's path to it. */
function projectNameOf(folder: string): string | undefined {
  const [name, parent, root] = folder.split(/[\\/]/).filter(Boolean).reverse();
  return parent === 'Projects' && root === 'YouCoded' ? name : undefined;
}

export class MeshService {
  readonly dir: string;
  readonly keys: MeshKeyStore;
  readonly roster: RosterStore;
  /** When each other device was last heard, and which 30-day offers were made (the Devices screen reads it; device-seen.ts). */
  readonly seen: DeviceSeen;
  /** Since when the relay has answered "who is on" without a break (null = it has not, or stopped). The 30-day offer is only judged after this has held for a while (review F3). */
  #presenceOkSince: number | null = null;
  #downtimeSuspect = false;
  #presenceTimer: ReturnType<typeof setInterval> | null = null;
  #k!: MeshKeys;
  #relay: RelayClient | null = null;
  #link: Link | null = null;
  #host: PairingHost | null = null;
  #joiner: { j: PairingJoiner; identity: DeviceIdentity } | null = null;
  /** The meeting this device opened as host, and the guest connection (relay `gen`) the host is currently talking to. */
  #hostMeeting: { client: MeetingClient; gen: number; timer: NodeJS.Timeout } | null = null;
  #joinMeeting: MeetingClient | null = null;
  #joinState: { stage: string; sas?: string; done: boolean; failed?: string; offer?: MergeOffer; refusal?: { why: string; have: number; joining: number } } = { stage: 'none', done: false };
  /** What the device being joined calls itself (the pairing exchange); shown beside the matching number. */
  #joinHostName: string | undefined;
  /** Joining two sets (join-flow.ts). */
  readonly #join: JoinFlow;
  /** What this device holds, as last counted (the combine-or-cancel screen reads it). */
  #holdings: HoldingCounts | null = null;
  /** The joiner's own merge declaration was sent: this pairing is a join of two sets. */
  #merging = false;
  /** This join is by a device whose own set is only itself: it joins the other set without being asked (design 2.4); the host's person is still asked "Add this device?". */
  /** The roster this device sent in its hello when it began a join: exactly what the host's person approved (the companions are these devices and no others). */
  #sync: RelaySyncState;
  #draining = false;
  /** Roster changes between "queued for the relay" and "written to the log" (see drainRelay). */
  #queueingEntry = 0;
  #drainAgain = false;
  #retryTimer: NodeJS.Timeout | null = null;
  #retryAttempt = 0;
  readonly #settled = new Map<string, 'ok' | 'refused'>();
  readonly #waiters = new Map<string, Array<(r: 'ok' | 'refused') => void>>();
  readonly #refusals = new Map<string, number>();
  readonly #rosterRejected = new Map<string, number>();
  #core: DeviceCore | null = null;
  #book = new GenBook();
  #planTimer: { cancel(): void } | null = null;
  #headsTimer: { cancel(): void } | null = null;
  readonly #clock: Clock;
  #afterChain: Promise<unknown> = Promise.resolve();
  #opChain: Promise<unknown> = Promise.resolve();
  #rosterGaps = 0;
  readonly inbox: InboxItem[] = [];
  #offline = false;
  #doorbells = 0;
  #removed = false;
  /** The relay refuses this device although its own roster lists it (see the `refused-while-listed` handler). */
  #relayRefusesMe = false;
  /** The same-wifi direct path, when the fence allowed it (null otherwise). */
  #direct: DirectCarrier | null = null;
  #unNet: (() => void) | null = null;
  /** Watching chats across devices (mesh/watch): the host router and the watcher's proxies. Created with the replicator, same fence. */
  #watching: ReturnType<typeof startWatching> | null = null;
  #unsubPublish: (() => void) | null = null;
  #unsubTranscript: (() => void) | null = null;
  #unsubStatus: (() => void) | null = null;
  /** chat id -> the id of the claim that makes THIS device the chat's host (null: not the host). Kept from the control log so the router can ask synchronously. */
  readonly #hostEntries = new Map<string, string | null>();
  #stopped = false;
  #watchOpens: WatchOpens | null = null;
  /** Set ONLY by stop() (never by a live restart, a quiesce or a set switch, which also set #stopped for a moment): this service is finished for good. */
  #closedForGood = false;
  /** Chats whose summary was owed while the live parts were being restarted: written again once the restart is up. */
  #summaryOwed = new Set<string>();
  /** A set switch is committing: nothing may write the old set's secrets into the key file any more. */
  #switching = false;
  /** Who removed this device (hex device id), once it holds a checked statement of its removal (from the relay's refusal); null when unknown. */
  #removedBy: string | null = null;
  /** True while the removal is held only as a CHECKED STATEMENT from a refusal (never a removal in the device's own log): it is self-healing, see healRemoval. */
  #removedBelieved = false;
  /** The relay turned this device's sign-in down outright (not a member of that group, or the group's room was erased or retired); cleared when it is accepted. */
  #groupRefuses = false;
  /** Why a removal statement from the relay was not believed (named, for the screen): 'too-long' or 'does-not-check-out'; null when none was refused. */
  #removalRefused: 'too-long' | 'does-not-check-out' | null = null;
  /** stop() was called: nothing scheduled earlier may run any more. */
  #halted = false;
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
  /** Project files carrier (mesh/files); null unless the fence allows it. */
  #files: MeshFilesTransport | null = null;
  /** "Copy this chat's project to this device" (files/fetch.ts, files/fetcher.ts): the folder-to-id registry, the answering side, the asking side and the job. All null unless project files run. */
  #projectIds: ProjectIds | null = null;
  #fetchHolder: FetchHolder | null = null;
  #fetcher: ProjectFetcher | null = null;
  /** A super-host's own copying of the other devices' projects (super-host-projects.ts). */
  #superProjects: SuperHostProjects | null = null;
  #otherProjects: OtherProjects | null = null;
  superHostWaitingProjects(): WaitingProject[] { return this.#superProjects?.waiting() ?? []; }
  /** How the super-host says things stand (its own words to the group, so every device reads the same). */
  async superHostStatus(): Promise<SuperHostStatus | null> {
    const holder = this.superHostId();
    return holder ? readStatus((await this.settingsOf(SET_PREFS_KEY)).superHostStatus, holder) : null;
  }
  async #publishSuperHostStatus(waiting: WaitingProject[]): Promise<void> {
    if (!this.holdsRole()) return;
    const restartRefused = (await this.o.restartRefused?.()) ?? false;
    const cur = (await this.settingsOf(SET_PREFS_KEY)).superHostStatus;
    const text = statusText(toHex(this.id.deviceId), { restartRefused, waiting });
    if (cur === text || (cur === undefined && !restartRefused && !waiting.length)) return;
    await this.setSetting(SET_PREFS_KEY, 'superHostStatus', text);
    this.o.onPresenceChange?.();
  }
  #fetchClient: FetchClient | null = null;
  #fetchListeners = new Set<(e: FetchEvent & { chat: string | null }) => void>();
  /** The latest event of every copy still going (progress or waiting), so a window opened later can show the strip. Removed when the copy ends. */
  #fetchLast = new Map<string, FetchEvent & { chat: string | null }>();
  /** Folders of this device that are shared, with their project: what the answering side serves from. */
  readonly #sharedProjects = new Map<string, HeldProject>();
  /** Projects that should be syncing here and could not be started (id -> folder): they carry the "Sync problem" mark. */
  readonly #unsynced = new Map<string, string>();
  readonly #projectRefs = new ProjectRefs();
  /** Chats holding an entry a newer build wrote that this one must not act on (control/entries.ts isNewerEntry). Read again from the log at every start, so an update applies it by itself. */
  readonly #newer = new Set<string>();
  chatNeedsUpdate(chat: string): boolean { return this.#newer.has(chat); }
  /** The same answer read from the log itself, for the gates that may be asked before the log's first pass has run. */
  async needsUpdate(chat: string): Promise<boolean> { if (!this.#newer.has(chat)) await this.readEntries(chat); return this.#newer.has(chat); }
  /** Folders (fold keys) a copy request is sharing that the list did not name before it: the only ones its undo may take back off the list. */
  readonly #addedByRequest = new Set<string>();
  /** How to take back a list entry that sharing a folder added (used only when a request is undone). */
  readonly #unlist = new Map<string, () => void>();
  /**
   * Folders the Mesh carries for the app itself and that are NOT the person's projects (today: the personal Pages folder). They are registered like any shared folder (one carrier, one history), but every list of projects leaves them out:
   * the project lists, "needs attention", "Restore deleted files", the chats-by-project map and what another device may ask to copy. A folder that appeared in those lists would read as a project the person never made.
   */
  #listedProjects(): HeldProject[] { return [...this.#sharedProjects.values()].filter((h) => !INTERNAL_PROJECT_IDS.has(h.id)); }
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
  /** Project folders of THIS device registered for project-file sharing (the only fact the app has about whether a project's files travel). */
  readonly #sharedFolders = new Set<string>();
  /** Folders being registered right now (key: the real folder, case-folded where the disk folds): a second call for the same folder gets the same answer. */
  readonly #registering = new Map<string, Promise<MeshProject>>();
  /** One folder watch per shared project: a local save starts a round (files/watcher.ts). */
  readonly #projectWatchers = new Map<string, ProjectWatcher>();
  /** Per folder (by name key): which hidden parts already existed before a request began sharing it (so its undo removes only what the request itself made). */
  readonly #madeByRequest = new Map<string, { sync: boolean; remote: boolean; files: boolean }>();
  /** The folder's identity (device and file number) when the sharing check looked at it. */
  readonly #verified = new Map<string, { dev: number; ino: number }>();
  #removedSeen = 0;
  /** Super-host path: the relay-side carrier before any wrapping, the wrapper (when used) and the offers. */
  #base: Carrier | null = null;
  #pathCarrier: PathCarrier | null = null;
  /** The owner's own switch: relay fallback OFF (never hold). Saved in <mesh>/relay-fallback.json. */
  #fallbackOff = false;
  #stoodDown: string | null = null;
  #saidLeft = false;
  #holdPolicy: HoldingPolicy | null = null;
  #holdWake: { cancel(): void } | null = null;
  readonly o: MeshServiceOptions;
  constructor(opts: MeshServiceOptions) {
    // WHY one clock: a test that moves time by hand must move every timer of this service together (a day offline is one jump); with no clock given everything is as it was.
    this.#clock = opts.clock ?? realClock;
    this.#keeperOn = opts.keeper === true;
    this.o = opts.clock && !opts.now ? { ...opts, now: () => (opts.clock as Clock).now() } : opts;
    const o = this.o;
    this.dir = path.join(o.userData, 'mesh');
    this.#providers = new ChatProviderRecords(path.join(this.dir, 'chat-provider'));
    this.#modelChoices = new ChatProviderRecords(path.join(this.dir, 'chat-model-choice'));
    this.keys = new MeshKeyStore(this.dir, o.sealer);
    this.roster = new RosterStore(this.dir, o.now);
    this.seen = new DeviceSeen(this.dir, () => this.now());
    this.#sync = new RelaySyncState(this.dir);
    this.#join = new JoinFlow({
      dir: this.dir, sealer: o.sealer, keys: this.keys, roster: this.roster,
      identity: () => this.#k.identity,
      setId: () => this.#k.setId,
      now: () => this.now(), log: (e, f) => this.o.log(e, f),
      persist: () => this.persistBook(),
      // WHY not optional and not wide: the news must reach the companions (a frame that is dropped when no secret is usable yet would lose it) and a removed device must not read it
      publish: async (entries) => {
        const l = this.#link; if (!l) throw new Error('not connected');
        // (device-list frames are kept by the relay even with its holding switched off, and never take the super-host path: path-carrier.ts)
        await l.sendDurable({ group: GROUP_ROSTER, kind: KIND_ROSTER, body: rosterBody(entries), wide: false, optional: false });
      },
      caughtUp: async () => (await this.#link?.caughtUp(GROUP_ROSTER)) === true,
      quiesce: async () => { this.holdReaders(); this.#switching = true; this.#stopped = true; await this.shutdownLive(); },
      restartLive: () => this.restartLive(),
      later: (fn, ms) => { const t = setTimeout(() => { if (!this.#halted && (!this.#stopped || this.#switching)) fn(); }, ms); t.unref?.(); },
      crash: o.joinCrash,
    });
  }

  /** Create the folder, load (or, on first enable, create) the identity, load the roster, and go live if already in a set. */
  /** Why project files are not running on this device (null = they are, or were never asked for). Machine name only. */
  #filesOffReason: string | null = null;
  /** Super-host phase 2: does THIS device act as the super-host right now? Starts from the `keeper` option (the saved setting) and changes at run time with makeSuperHost / stopSuperHost / a newer statement naming someone else. */
  #keeperOn = false;
  filesOffReason(): string | null { return this.#filesOffReason; }
  async start(): Promise<void> {
    // WHY here and undone in stop(): the git runner is shared by the whole process, so only a device that said "no programs" turns it off, and only while this service lives
    if (this.o.canRunPrograms === false) { setCarrierPrograms(false); this.#setPrograms = true; }
    // WHY before anything is created: a keeper without the chat store would pass for a keeper in the roster of an owner who trusts it to hold every chat while the laptop sleeps. Loud and named, nothing written.
    // WHY only the chat store is asked for (phase 2): the app now turns the role on from a screen, in a normal build too; testMode used to be required only because no other way to be a keeper existed
    if (this.o.keeper && !this.o.replicator) { this.o.log('keeper-refused', { reason: 'no-chat-store' }); throw new Error('keeper-needs-chat-store'); }
    await ensureDir(this.dir);
    this.#k = await this.keys.loadOrCreate();
    // WHY before the roster is read: a set switch (join-sets.ts) that a kill stopped half way is finished (committed) or removed (not committed) here, so the roster and the
    // keys can never be read from two different sets.
    const found = await this.#join.recoverFiles(this.#k.setId);
    if (found === 'finished') { this.keys.forget(); this.#k = await this.keys.loadOrCreate(); }
    // WHY: a device that left a set it was removed from (forgetRemovedSet) and was killed after its key file changed finishes putting the old device list away, so a new set can never be written after it
    if (!this.#k.setId) await this.finishForget(null);
    await this.roster.load();
    // a removal this device had already checked is remembered across restarts (the relay may be unreachable)
    const rmRaw = this.#k.setId ? await readFileIfExists(path.join(this.dir, 'removal.json')) : undefined;
    if (rmRaw) { try { const j = JSON.parse(rmRaw.toString('utf8')) as { by?: unknown }; this.#removed = true; this.#removedBelieved = true; this.#removedBy = typeof j.by === 'string' ? j.by : null; } catch (cause) { reportFailure({ what: 'read the note that this device was removed (it asks the relay again)', cause, where: 'mesh.service' }); } }
    await this.seen.load();
    // WHY here (review F4b): was this device itself off for a day or more, or did its clock go back? Then it cannot know how long the OTHER devices have been away, and the 30-day offer waits longer.
    const up = this.seen.ownUp;
    this.#downtimeSuspect = up !== null && (this.now() - up >= 24 * 3600_000 || this.now() < up - 3600_000);
    this.seen.prune(new Set(this.roster.activeDevices().map((d) => toHex(d.deviceId))));
    await this.#sync.load();
    // the owner's relay-fallback switch (absent file: not switched off); a damaged file is reported and treated as "not switched off"
    const fb = await readFileIfExists(path.join(this.dir, 'relay-fallback.json'));
    if (fb) { try { this.#fallbackOff = (JSON.parse(fb.toString('utf8')) as { off?: unknown }).off === true; } catch (cause) { reportFailure({ what: 'read the relay fallback setting (treated as not switched off)', cause, where: 'mesh.service' }); } }
    const sd = await readFileIfExists(path.join(this.dir, 'stood-down.json'));
    if (sd) { try { const to = (JSON.parse(sd.toString('utf8')) as { to?: unknown }).to; this.#stoodDown = typeof to === 'string' ? to : null; } catch (cause) { reportFailure({ what: 'read why this device stopped being the super-host (it is not said)', cause, where: 'mesh.service' }); } }
    // WHY inside the existing fences: a set of one makes keys, a roster entry and (through activate) the chat store; none of that may exist for a user who has not switched the mesh on AND the replicator, so the
    // option is honoured only with test mode and the replicator flag, exactly like the store itself
    if (!this.inSet() && this.o.setOfOne === true && this.o.replicator) await this.createSet();
    if (this.inSet()) await this.activate();
    this.o.log('started', { inSet: this.inSet(), keystore: this.keys.kind });
    if (this.inSet()) {
      // a merge this device had decided but not yet delivered to its companions is finished; removals to repeat after a move are repeated
      if (found === 'prepared') this.bg('finish joining two device sets (it is tried again after a restart)', this.#join.resumePrepared());
    }
  }
  #setPrograms = false;
  #quitting = false;
  /** The app is closing: stop() no longer sits out a project's sync round. */
  appQuitting(): void { this.#quitting = true; }
  async stop(): Promise<void> {
    if (this.#setPrograms) { this.#setPrograms = false; setCarrierPrograms(true); }
    this.#stopped = true; this.#closedForGood = true;
    // WHY: once stopped for good, a retry that a set switch scheduled before must not run (a stopped service is a dead process: it writes nothing more)
    this.#halted = true;
    await this.shutdownLive();
    this.releaseReaders();
  }
  /** Everything stop() does after setting the flag; also the first half of a set switch (restartLive). */
  private async shutdownLive(): Promise<void> {
    if (this.#presenceTimer) { clearInterval(this.#presenceTimer); this.#presenceTimer = null; }
    this.#relayIdleTimer?.cancel(); this.#relayIdleTimer = null;
    this.#presenceOkSince = null;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#planTimer?.cancel();
    this.#headsTimer?.cancel(); this.#absentTimer?.cancel(); this.#absentTimer = null; this.#absent.clear();
    // the feed stops first: a copy of a chat file in flight finishes before the store closes
    this.#unregAliases?.(); this.#unregAliases = null; this.#unsubPublish?.(); this.#unsubTranscript?.(); this.#unsubStatus?.(); this.#unsubMeta?.(); this.#watching?.stop(); this.#handOver?.close(); this.#watchOpens?.close();
    await this.#feed?.stop().catch((cause) => reportFailure({ what: 'stop copying chat files when the mesh stops', cause, where: 'mesh.service' }));
    await this.#side?.stop().catch((cause) => reportFailure({ what: 'stop fetching the work beside chats when the mesh stops', cause, where: 'mesh.service' }));
    // WHY before the store closes: a copy in progress is cancelled (and its half removed) and a prepared copy for another device is deleted, so nothing of them is left on disk
    // WHY a quit gives a round in progress only a moment: it can take many seconds on a big project, and one cut short is finished at the next start (project.ts recovers a half-applied update)
    const rounds = Promise.all([...this.#projectWatchers.values()].map((w) => w.stop())); this.#projectWatchers.clear();
    await (this.#quitting ? Promise.race([rounds, new Promise<void>((r) => { setTimeout(r, QUIT_ROUND_MS).unref?.(); })]) : rounds);
    this.#superProjects?.stop(); this.#superProjects = null; this.#fetcher?.suspendAll(); await this.#fetcher?.idle().catch((cause) => reportFailure({ what: 'finish cancelling a project copy when the mesh stops', cause, where: 'mesh.service' })); await this.#fetchHolder?.shutdown().catch((cause) => reportFailure({ what: 'remove a prepared project copy when the mesh stops', cause, where: 'mesh.service' }));
    this.#rep?.stop();
    await this.#repStore?.close().catch((cause) => reportFailure({ what: 'close the chat store when the mesh stops', cause, where: 'mesh.service' }));
    // WHY waited for (review): a switch of set or a new relay address starts a new link on the same folder at once; Link.stop returns when the saves already running have landed
    await this.#link?.stop().catch((cause) => reportFailure({ what: 'finish saving the link state when the mesh stops', cause, where: 'mesh.service' }));
    this.#unNet?.(); this.#unNet = null;
    this.#files?.stop();
    await this.#direct?.stop().catch((cause) => reportFailure({ what: 'close the same-wifi connections when the mesh stops', cause, where: 'mesh.service' }));
    this.#relay?.stop();
    this.closeHostMeeting();
    this.#joinMeeting?.close();
    // WHY wait: a save already in flight must finish before stop() returns, so nothing writes into this folder after the caller moves on (a restart on the same folder, or a test removing it).
    await this.#afterChain;
    await this.#sync.idle();
    await this.seen.flush().catch((cause) => reportFailure({ what: 'save when each device was last seen when the mesh stops', cause, where: 'mesh.devices' }));
    // WHY told: a stopped Mesh owns no folder, or the older sync (put back in this same run) would go on leaving these projects out
    for (const folder of this.#sharedFolders) setMeshRoot(folder, false);
  }
  /** WHY: a background step that fails (a full disk during a save) is reported, never left as an unhandled rejection, which Node can treat as a crash. Nothing is lost: each such step runs again by itself. */
  private bg(what: string, p: Promise<unknown>): void {
    // WHY nothing is reported once this service has stopped (live run 10: about 70 "closed" lines at every start): work that was still running when the service was stopped (the trial start of the switch-over stops its first copy within a moment) finds its store closed; that is the expected end of that work, and the next start does it again from what is saved
    void p.catch((cause) => { if (this.#closedForGood && endOfService(cause)) return; reportFailure({ what, cause, where: 'mesh.service' }); });
  }
  /** The log the control and host steps get: a step that fails because this service has stopped is an expected end, not a failure line. */
  private quietWhenStopped = (e: string, f?: Record<string, string | number | boolean>): void => { if (this.#closedForGood && (e === 'host-duty-failed' || e === 'control-step-failed') && endOfService(f?.reason)) return; this.o.log(e, f); };

  /**
   * A set switch finished on disk (join-sets.ts): forget every part of the old set and go live on the new one. The folders of the chat store, the replicator and the chat
   * feed are NOT touched: they hold the user's chats and are the same on both sides of the switch.
   */
  /** Set while the store is put away to be opened again; readers wait for it. */
  #restarting: Promise<void> | null = null;
  #reopened: (() => void) | null = null;
  private holdReaders(): void { this.#restarting ??= new Promise<void>((done) => { this.#reopened = done; }); }
  private releaseReaders(): void { this.#reopened?.(); this.#reopened = null; this.#restarting = null; }
  private restartLive(): Promise<void> {
    this.holdReaders();
    return this.restartNow().finally(() => this.releaseReaders());
  }
  private async restartNow(): Promise<void> {
    this.#stopped = true;
    await this.shutdownLive();
    // WHY checked after every wait (review): a stop() that arrives while this restart is running must stay a stop; setting `#stopped = false` below would bring a stopped service back to life
    if (this.#halted) return;
    this.#relay = null; this.#link = null; this.#host = null; this.#core = null; this.#planTimer = null; this.#headsTimer = null; this.#retryTimer = null; this.#direct = null;
    this.#watching = null; this.#unsubPublish = null; this.#unsubTranscript = null; this.#unsubStatus = null; this.#unsubMeta = null; this.#rep = null; this.#repStore = null; this.#feed = null; this.#ctl = null; this.#records = null; this.#hostChange = null; this.#eraser = null; this.#feedStarted = false; this.#erasing.clear(); this.#files = null; this.#projectIds = null; this.#fetchHolder = null; this.#fetchClient = null; this.#fetcher = null; this.#side = null; this.#sharedProjects.clear(); this.#unsynced.clear(); this.#addedByRequest.clear(); this.#registering.clear(); this.#mover?.stop(); this.#mover = null; this.#newChats?.stop(); this.#newChats = null; this.#untouchedTimer?.cancel(); this.#untouchedTimer = null; this.#untouched.clear(); this.#handOver = null; this.#watchOpens = null; this.#initiated.clear(); this.#adopted.clear(); this.#movedAway.clear(); this.#marksHandled.clear(); this.#metaRev.clear(); this.#providerNoted.clear();
    this.#sharedFolders.clear();
    this.#hostMeeting = null; this.#joinMeeting = null;
    this.#book = new GenBook(); this.#removed = false; this.#removedBy = null; this.#relayRefusesMe = false; this.#removedSeen = 0; this.#hostEntries.clear(); this.#endOwed.clear(); this.#oldSession.clear(); this.#shut.clear(); this.#newer.clear();
    this.#settled.clear(); this.#waiters.clear(); this.#queueingEntry = 0; this.#draining = false; this.#drainAgain = false; this.#retryAttempt = 0; this.#rosterGaps = 0;
    this.roster.flagged.clear();
    this.keys.forget();
    this.#k = await this.keys.loadOrCreate();
    if (this.#halted) return;
    await this.roster.load();
    if (this.#halted) return;
    this.#sync = new RelaySyncState(this.dir);
    await this.#sync.load();
    if (this.#halted) return;
    this.#switching = false;
    this.#stopped = false;
    // (a device that left a set it was removed from is in no set now: nothing to start)
    if (!this.inSet()) return;
    await this.activate();
    // a stop that came while the live parts were starting: stop them again, so nothing is left running
    if (this.#halted) { this.#stopped = true; await this.shutdownLive(); return; }
    this.o.log('switched-set', { setId: toHex(this.#k.setId as Buffer).slice(0, 8) });
  }

  /** What quitting looks at before it goes (quit-sync.ts). */
  quitPort(): import('./quit-sync').QuitSyncPort {
    const carrier = (): Carrier | null => this.#pathCarrier ?? this.#base;
    return { dir: this.dir, oneDevice: () => !this.inSet() || this.isSetOfOne(), poke: () => this.chatFeedPoke(), waiting: () => this.#link?.unsentLines() ?? 0, connected: () => carrier()?.connected === true,
      nobodyToReach: async () => (!this.o.relayUrl || !(await this.cloudCaching())) && this.keepers().length === 0 && !carrier()?.peersOn?.().length };
  }
  /** How many durable frames the link holds in memory waiting for a connection (a set of one keeps none). */
  outboxFrames(): number { return this.#link?.outboxSize() ?? 0; }
  /** Messages and holds this device sent in the relay's current window (file pieces share it). */
  sendWindow(): { messages: number; holds: number } { return this.#link?.budget.used() ?? { messages: 0, holds: 0 }; }
  /** A set of one opens NO relay connection (owner rule: a one-device person costs the relay nothing). It is asked for here, by "Add a device" and "Join" (and by an address learned late): the live parts restart on the real carrier.
   *  The offline stand-in kept nothing (see `standIn` in link.ts): the heal protocols (heads, requests, the feed's own re-offer) bring a new device up to date once it is paired. Returns once the relay is ready, or after a bounded wait
   *  (the caller then sees the ordinary not-ready state). With no relay address at all it does nothing: there is nothing to open, and nothing throws. Safe to call again and from two places at once. */
  async openRelay(url?: string): Promise<void> {
    // WHY counted for the whole call (review, found by a 1-in-10 failure): the idle look is started while the relay is still getting ready; on a slow start it fired inside that wait and closed the relay under the person who had just asked
    this.#relayAsking++;
    try { await this.openRelayNow(url); } finally { this.#relayAsking--; }
  }
  #relayAsking = 0;
  private async openRelayNow(url?: string): Promise<void> {
    const changed = url !== undefined && this.o.relayUrl !== url;
    if (changed) (this.o as { relayUrl?: string }).relayUrl = url;
    // WHY a restart in flight is waited for BEFORE the stopped check (found by a 1-in-10 failure): a restart (the idle close of the previous invitation) marks the service stopped while it runs, so an ask that arrived in that moment
    // returned at once as if the relay were open, and "Add a device" then failed with "relay not connected". It now waits for the restart, then judges again whether to open (the loop below).
    if (this.#relayOpening && !this.#halted) await this.#relayOpening.catch(() => undefined /* benign: the caller below starts its own attempt and reports its failure */);
    if (!this.o.relayUrl || this.#stopped) return;
    this.#relayAsked = true;
    // WHY one single-flight for opening AND for the idle close (review): the idle close used to call restartLive on its own, so a second Add/Join arriving during it ran a second restart and the two tore each other down (a wait of more than 30 s could be cut).
    // Now every restart goes through #relayOpening; a caller first lets one in flight finish, then judges again whether the relay is open (at most three rounds).
    // WHY undone when a restart fails: a failed restart must not leave the ask recorded, or the next ask would think the relay is already being opened and pairing would answer not-ready until the app restarts.
    try {
      let forced = false;
      for (let n = 0; n < 3; n++) {
        if (this.#relayOpening) await this.#relayOpening;
        const need = this.inSet() && !this.#halted && ((changed && !forced) || !this.#relay);
        if (!need) break;
        forced = true;
        await (this.#relayOpening ??= this.restartLive().finally(() => { this.#relayOpening = null; }));
      }
    } catch (cause) { this.#relayAsked = false; throw cause; }
    // WHY the look is started over on every ask (review, full-check failure in set-of-one): an older look from the PREVIOUS invitation kept running and could fire right after this call returned, before the caller had
    // opened its meeting, closing the relay under a person who had just pressed "Add a device" ("relay not connected"). A fresh ask now gets a whole idle window.
    this.#relayIdleTimer?.cancel(); this.#relayIdleTimer = null;
    this.watchRelayIdle();   // after the restart above (it cancels the look)
    const relay = this.#relay;
    if (!relay || relay.state === 'ready') return;
    await new Promise<void>((resolve) => {
      const done = (): void => { clearTimeout(t); relay.off('ready', done); resolve(); };
      const t = setTimeout(done, 15_000); t.unref?.();
      relay.on('ready', done);
    });
    // (not thrown when still not ready: a device the relay refuses or has removed never becomes ready, and the join path must go on and learn that; the callers that need a ready relay say so themselves)
  }
  #relayAsked = false;
  #relayIdleTimer: { cancel(): void } | null = null;
  /** WHY (owner rule: a one-device person costs the relay nothing): a set of one that opened the relay for "Add a device" or "Join" closes it again once nothing is being paired
   *  (the invitation was closed or ran out, the join failed or ended without a second device). Looked at again every `relayIdleMs` while the relay is held open; a pairing under way,
   *  a second device, or a roster change still waiting for the relay keeps it open. */
  private watchRelayIdle(): void {
    if (this.#relayIdleTimer || !this.#relayAsked || this.#stopped) return;
    this.#relayIdleTimer = this.#clock.setTimeout(() => {
      this.#relayIdleTimer = null;
      if (this.#stopped || !this.#relayAsked) return;
      const joining = !!this.#joinMeeting && !this.#joinState.done && !this.#joinState.failed;
      // WHY looked at again right before closing (review): an opening in flight, a meeting, a joiner or a join in progress all mean somebody is using the relay now
      if (!this.isSetOfOne() || this.#hostMeeting || this.#joiner || this.#merging || joining || this.#relayOpening || this.#pairingStarting > 0 || this.#relayAsking > 0) { this.watchRelayIdle(); return; }
      this.#relayAsked = false;
      if (this.wantsRelay()) return;                   // a roster change or pairing still waits for the relay: it stays open
      if (this.#relay && !this.#halted) this.bg('close the relay again for a device that is alone (it is opened again by Add a device or Join)', (this.#relayOpening ??= this.restartLive().finally(() => { this.#relayOpening = null; })));
    }, this.o.relayIdleMs ?? 30_000);
  }
  #relayOpening: Promise<void> | null = null;
  /** The relay connection exists only for a device that is not alone: more than one device, one that asked for it (see openRelay), or one with a roster change or a pairing still waiting to be finished with the relay (a kill in the middle of a pairing). */
  private wantsRelay(): boolean { return !!this.o.relayUrl && (this.#relayAsked || !this.isSetOfOne() || this.#sync.pending.length > 0 || this.#sync.joins.length > 0); }
  /** True when this device's set has only ever had this device in it. Decided from the signed roster history, never from a claim: a companion that was added and later removed still counts (it may hold the set's secret), so a set that ever had one is NOT a set of one. */
  isSetOfOne(): boolean {
    return this.inSet() && !this.#removed && this.roster.activeDevices().length + this.roster.removedIds().size === 1 && this.roster.activeDevices().every((d) => d.deviceId.equals(this.id.deviceId));
  }
  inSet(): boolean {
    return !!this.#k.setId && this.#k.secrets.size > 0 && this.roster.size > 0;
  }
  private get id(): DeviceIdentity {
    return this.#k.identity;
  }
  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  // ---------------------------------------------------------------- going live
  private async activate(): Promise<void> {
    if (this.#link || this.#stopped) return;
    // WHY a regular look at who is on (review F3): "last heard" must keep up while connected, not only on someone connecting or the screen opening. Every five minutes, and it does nothing while the relay is not ready.
    if (!this.#presenceTimer) { this.#presenceTimer = setInterval(() => { if (!this.#halted) this.bg('look at who is on (it is done again in five minutes)', this.devicesOnline()); }, this.o.presenceEveryMs ?? 300_000); this.#presenceTimer.unref?.(); }
    const setId = this.#k.setId as Buffer;
    if (this.o.relayUrl && this.wantsRelay()) {
      const isGenesis = this.roster.entries[0] && this.roster.entries[0].device.equals(this.id.deviceId);
      this.#relay = new RelayClient({
        url: this.o.relayUrl, setId, identity: this.id, createSet: !!isGenesis, log: this.o.log,
        // WHY (review): the relay counts every write; the link's budget learns about the ones nobody reserved room for (pings, sign-in, the client's own fetches and stores) here
        onWrite: () => this.#link?.budget.noteWrite(),
        baseDelayMs: this.o.relayBaseDelayMs,
        // WHY: the relay closing the door on a device this roster still lists is NOT proof of removal (the relay's own list may be wrong); the client then reports
        // 'refused-while-listed' and retries instead of going quiet for good. Only this device's own VERIFIED roster counts (listed and not removed).
        rosterListsMe: () => this.roster.activeDevices().some((d) => d.deviceId.equals(this.id.deviceId)) && !this.roster.isRemoved(this.id.deviceId) && !this.#removed,
        keepTryingWhenRemoved: () => this.#removedBelieved && !this.roster.isRemoved(this.id.deviceId), removedRetryMs: this.o.removedRetryMs,
      });
      // Loud and named in status(); cleared when the relay lets this device in again. NEVER sets #removed: only a removal in the roster does.
      this.#relay.on('refused-while-listed', () => { this.#relayRefusesMe = true; this.roleOffNow('relay-refuses'); this.o.log('relay-refuses-listed-device'); });
      this.#relay.on('ready', () => {
        this.#relayRefusesMe = false; this.#groupRefuses = false;
        // the relay ACCEPTS this device again: a removal it only believed from a checked statement was false (or the relay is honest again): drop it and carry on as a member
        if (this.#removedBelieved && !this.roster.isRemoved(this.id.deviceId)) this.bg('drop a removal that the relay no longer holds against this device', this.healRemoval());
      });
      this.#relay.on('group-refuses', () => { if (!this.#groupRefuses) this.o.log('group-refuses-this-device'); this.#groupRefuses = true; });
      // The relay refused this device as removed and handed it the statement that removed it: believed only if a member this device already trusts signed it.
      this.#relay.on('removal-statement', (st: unknown) => { this.bg('note that this device was removed (checked against the keys it already trusts)', this.takeRemovalStatement(st)); });
      // A removed device learns it here: nothing more is sent, and the screen (later) says so.
      // WHY the link is stopped too: its queued frames would otherwise wait forever for a connection that will never return.
      this.#relay.on('removed', () => { this.#removed = true; this.roleOffNow('removed'); if (this.#link) this.bg('finish saving the link state after this device was removed', this.#link.stop()); this.o.log('removed-from-set'); this.o.onRosterChange?.(); /* WHY: this device's own screens (the Settings "Devices" row, the chip, the Resume list) still said it was paired until the app was reopened */ });
      this.#relay.on('doorbell', () => { this.#doorbells++; });
      // WHY kick on "on": frames kept while the relay was off are offered again at once, not at the next slow retry.
      this.#relay.on('holding-changed', (m: { on: boolean }) => { this.o.log('relay-holding', { on: m.on }); if (m.on) this.#link?.kick(); });
      this.#relay.on('version-refused', () => this.o.log('relay-version-refused'));
      // The relay is reachable (again): the queue of roster changes it still owes is worked off, and devices seen online confirm pairings.
      // WHY `presence()` and not the `devices` list in the sign-in answer: that list is the whole roster, online or not, so it proves nothing about a
      // pairing; the presence answer is who is connected right now.
      this.#relay.on('ready', () => { this.#watchOpens?.wake(); this.nudgeProjectWatchers(); this.#files?.helloAll(); this.#rep?.hello(); this.announceControl(true); this.#retryAttempt = 0; this.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay()); void this.confirmOnline(); this.bg('look at who is on (it is done again in five minutes)', this.devicesOnline()); this.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true)); });
      this.#relay.on('presence-change', (p: { device: string; state: string }) => { if (this.isMember(p.device)) this.seen.note(p.device); /* WHY on 'on' AND 'off': the moment a device disconnects is the last time it was heard; WHY members only: the relay's word alone must not grow the map (review F8) */ if (p.state === 'on') { this.#superProjects?.soon(); this.confirmJoin(p.device); this.announceControl(); this.#watchOpens?.wake(); this.#side?.changed(); this.#files?.large.retry(p.device); } if (this.isMember(p.device)) this.o.onPresenceChange?.(); /* WHY: a device coming on or going off must show on this device's open screens by itself (Devices list, chip, Resume rows) */ });
    }
    // The device-layer decisions (parked entries, which secret is current, who makes the next one) live in DeviceCore; see device-core.ts.
    this.#core = new DeviceCore({ identity: this.id, setId, roster: this.roster, book: this.#book, takeoverMs: this.o.genTakeoverMs ?? 15_000 });
    this.#core.adoptWelcome(this.#k.secrets, this.#k.stmts ?? new Map());
    this.#book.dirty = false;
    const baseCarrier = this.o.carrier ?? (this.#relay ? relayCarrier(this.#relay) : null);
    // The same-wifi direct path: one PathCarrier over the relay (or none) and the direct connections; the link sees one carrier. startDirect() returns null (and opens nothing) unless the fence allows it.
    const dopt = this.o.direct;
    await this.loadSettings();   // WHY here: the person's same-wifi choice decides whether the path starts listening at all (loaded again later with the rest; reading is harmless)
    this.#direct = dopt ? await startDirect({ switch: { on: true, testMode: this.o.testMode }, env: dopt.env, carrier: {
      identity: this.id, secrets: () => this.#book.secrets(), currentLabel: () => this.#core?.currentLabel() ?? null, signKeyFor: (d) => this.roster.signKeyFor(d),
      greet: (peer) => (this.#core?.news(peer) ?? []).flatMap((o) => { const frame = this.#link?.sealFor({ group: GROUP_ROSTER, kind: o.kind, body: o.body, to: o.to as Buffer, wide: o.wide }); return frame ? [{ group: GROUP_ROSTER, frame }] : []; }),
      bindHosts: dopt.bindHosts ?? (() => privateInterfaceAddresses()), allowLoopback: dopt.allowLoopback, port: dopt.port, discovery: dopt.discovery,
      log: (e, f) => this.o.log(`direct-${e}`, f), startPaused: !this.directWanted(),
    } }) : null;
    this.#base = baseCarrier;
    // WHY (engine state `path`): a same-wifi link forming or dropping changes a device's row from relay to direct and back, so open screens are poked at once, the same way a relay presence change does (they ask for the state again)
    this.#direct?.onPeerChange((what) => { if (what === 'addresses') this.#toldWhere.clear(); this.tellWhere(); this.#watchOpens?.wake(); this.o.onPresenceChange?.(); });
    // WHY (review N1): refreshNetwork() existed but nothing called it; after a wake the listener must move to the addresses that exist now
    this.#unNet = this.o.networkEvents ? this.o.networkEvents(() => { this.#link?.revive(true); void this.refreshNetwork(); }) : null;   // (the computer woke)
    // The super-host path (keeper-path.ts) is wrapped in only when asked for (a keeper always asks); everything else is exactly as before.
    const selfHex = toHex(this.id.deviceId);
    const kpOn = (this.o.keeperPath === true || this.#keeperOn) && baseCarrier !== null;
    const keeperOpts = kpOn ? {
      path: new KeeperPath({ relay: baseCarrier as Carrier, identity: this.id, signKeyFor: (h) => this.roster.signKeyFor(Buffer.from(h, 'hex')), timer: (fn, ms) => this.#clock.setTimeout(fn, ms), log: (e, f) => this.o.log(`keeper-${e}`, f) }),
      keepers: () => this.keepers().filter((h) => h !== selfHex), selfKeeper: () => this.isKeeper(selfHex), log: (e: string) => this.o.log(e),
    } : undefined;
    const carrier0 = this.#direct || keeperOpts ? (this.#pathCarrier = new PathCarrier({ relay: baseCarrier, direct: this.#direct, keeper: keeperOpts, members: () => this.roster.activeDevices().filter((d) => !d.deviceId.equals(this.id.deviceId)).map((d) => toHex(d.deviceId)) })) : baseCarrier;
    // WHY an offline stand-in for a set of one with no relay: the chat store, the control log and the feed are built on the link, which needs a carrier; this one is never connected and keeps nothing, so the link
    // keeps no durable frame (`standIn`) until a real carrier replaces it when the device pairs. Only for the set of one, only with the replicator.
    const carrier = carrier0 ?? (this.o.replicator && (this.o.setOfOne === true || (!!this.o.relayUrl && this.isSetOfOne())) ? offlineCarrier() : null);
    if (!carrier) return; // no relay configured: identity and roster work, nothing connects
    // WHY presence is watched: the holding automation needs to know when a super-host comes or goes (holding-policy.ts). Only a device that has a keeper path cares.
    // WHY a project round when anyone comes on or goes off: a device that returned is sent what it missed (project content waits for a connected device, nothing is stored for it)
    carrier.onPresence?.(() => { this.nudgeProjectWatchers(); this.lookAtProjects(); this.o.onPresenceChange?.(); /* this device's own connection coming or going */ });
    this.#startedAt = this.now();
    this.#clock.setTimeout(() => { this.lookAtProjects(); this.o.onPresenceChange?.(); /* the start-up hold is over: the screens ask again */ }, SETTLE_MS);
    carrier.onPresence?.(() => this.tellWhere());
    // WHY always (phase 2): the role can be switched on later; reviewHolding() itself does nothing while this device is the super-host
    if (kpOn) carrier.onPresence?.(() => this.reviewHolding());
    // a device or keeper coming on is a reason to try every frame the relay refused (the link keeps them, one pause per destination)
    if (kpOn) carrier.onPresence?.(() => this.#link?.kick());
    // An injected connection (test world) has no relay client to say "ready", so its own reconnect signal starts the same work.
    if (this.o.carrier) carrier.onConnected(() => { this.nudgeProjectWatchers(); this.#files?.helloAll(); this.#rep?.hello(); this.announceControl(); this.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true)); });
    this.#link = new Link({
      identity: this.id, setId, carrier, meshDir: this.dir,
      secrets: () => this.#book.secrets(),
      // WHY (review N3, N12): notes are sealed only under the secret made for exactly the removals this device knows of, and not at all
      // until one is held. Control traffic (roster entries, bundles, heads, requests) uses the FIRST secret, which every device ever paired holds,
      // so it is always readable, including by a device that has just been removed by another (mutual removals must still exchange entries).
      // Third review, finding 7: only `wide` frames (removal bundles, removal entries, the removal-proof answer to a removed device) use the first secret that
      // removed devices still hold; every other control frame uses the secret made for the removals this device knows of, which excludes them.
      sealLabel: (group, _kind, wide) => (group === GROUP_ROSTER && wide ? (this.#core?.oldestLabel() ?? null) : (this.#core?.currentLabel() ?? null)),
      signKeyFor: (d) => this.roster.knownSignKeyFor(d),
      isRemoved: (d) => this.roster.isRemoved(d),
      now: this.o.now,
      // the budget and timers follow the one clock (a test's virtual one); with the real clock this is what the link made for itself anyway
      ...(this.o.clock ? { budget: new SendBudget(() => (this.o.clock as Clock).now()), timer: (fn: () => void, ms: number) => (this.o.clock as Clock).setTimeout(fn, ms) } : {}),
      // The receiver save number lives in the sealed key file (see link.ts for why and where it falls short).
      counter: { get: () => this.#k.receiverSaves, set: async (n) => { this.#k = await this.keys.update((k) => { k.receiverSaves = Math.max(k.receiverSaves, n); }); } },
      onFrame: (f) => this.onFrame(f),
      onEvent: (e, info) => {
        if (e === 'gap' && info.group === GROUP_ROSTER) { this.#rosterGaps++; this.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true)); }
        // a device that is behind announces its heads at once (at most every 5 s), so the others answer with the proof of what it missed
        if (e === 'waiting' && info.group === GROUP_ROSTER && this.now() - this.#lastWaitingHeads >= 5_000) { this.#lastWaitingHeads = this.now(); this.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true)); }
      },
      log: this.o.log,
    });
    await this.#link.start(this.o.testMode ? [GROUP_ROSTER, GROUP_TEST_NOTE] : [GROUP_ROSTER]);
    if (this.o.replicator) await this.startReplicator(setId, this.#link);
    if (!this.#offline) this.#relay?.start();
    // Heads are repeated now and then so that a frame the relay dropped, or an entry that never left its author, still reaches everyone.
    const armHeads = (): void => {
      this.#headsTimer = this.#clock.setTimeout(() => { this.bg('apply the cloud caching switch (it is tried again within half a minute)', this.applyCloudCaching()); this.announceControl(); this.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true)); if (!this.#stopped) armHeads(); }, this.o.headsEveryMs ?? 30_000);
    };
    armHeads();
    // Whatever a previous run left half done is finished now (a killed backend between the steps of a pairing).
    void this.resume().catch(() => this.o.log('resume-failed'));
    this.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(false));
    // The set's super-host statement follows the setting: written for a keeper the set has none for, withdrawn if it names a device that no longer acts.
    this.bg('publish whether this device is a super-host (it is checked again at the next start)', this.syncRole());
    this.reviewHolding();
  }

  // ---------------------------------------------------------------- super-host role, path and relay-holding automation (design 2.5, 5.10)
  /** Who holds the super-host role, as a hex device id, or null: the set's newest `super-host` statement (crypto/roster.ts `makeSuperHostEntry`; only a device's own
   *  statement takes the role, and a removed device never counts). A statement naming THIS device counts only while it acts as one. */
  /** Write the keys again under what protects them now (boot-hook.ts moves them when the role is turned on). */
  async resealKeys(): Promise<void> { await this.keys.update(() => undefined); }
  superHostId(): string | null {
    const to = this.roster.superHostEntry()?.to ?? null;
    return to === toHex(this.id.deviceId) && !this.#keeperOn ? null : to;
  }
  /** The name of ANOTHER device that is the super-host, or null. For asking a person before the role is moved away from it. */
  superHostElsewhere(): string | null {
    const to = this.superHostId();
    if (!to || to === toHex(this.id.deviceId)) return null;
    return this.roster.activeDevices().find((d) => toHex(d.deviceId) === to)?.name ?? null;
  }
  /** The super-host as a list: empty or ONE id (kept as a list because holding-policy, the path carrier and the keeper path were built for several). */
  keepers(): string[] { const id = this.superHostId(); return id ? [id] : []; }
  isKeeper(deviceHex: string): boolean { return this.superHostId() === deviceHex; }
  /** This device acts as the super-host right now (keeps everything, speaks the keeper path, never runs the relay holding switch). */
  holdsRole(): boolean { return this.#keeperOn; }
  /** WHY at every start: a kill between writing the statement and saving the setting, or a lost setting, must not leave the set believing in a holder that is not acting. */
  private async syncRole(): Promise<void> {
    if (this.#removed || this.#stopped || !this.inSet()) return;
    const e = this.roster.superHostEntry();
    if (this.#keeperOn && !e) await this.writeRoleStatement(this.id.deviceId);
    else if (!this.#keeperOn && e?.to === toHex(this.id.deviceId)) await this.writeRoleStatement(null);
  }
  /** Write one `super-host` statement (to this device, or "none"), signed above every believable earlier one so it wins by time. */
  private writeRoleStatement(to: Buffer | null): Promise<void> {
    return this.serial(async () => {
      const nowMs = this.now();
      const at = clampAt(Math.max(nowMs, this.roster.latestRoleAt(nowMs) + 1), nowMs); // WHY clampAt: the control log's one limit on how far past this clock a time may go (control/clock.ts)
      const entry = makeSuperHostEntry(this.id, to, seenForNextEntry(this.roster.entries, this.id.deviceId), at);
      // WHY not queued for the relay: the relay only vouches for who may connect (add, remove, rename); the role is between devices
      await this.roster.append(entry);
      void this.publishRoster([entry]).catch((cause) => reportFailure({ what: 'send the super-host statement to the other devices (it is offered again with the next change)', cause, where: 'mesh.roster' }));
    });
  }
  /** Make THIS device the set's super-host. The statement moves the role from whoever held it (that device stops by itself when it sees this, even if it was off during the move).
   *  Refused by name, nothing written: `phone` (a phone never holds it), `no-secret-store`, `no-chat-store`, `not-in-set`. */
  async makeSuperHost(): Promise<{ ok: true } | { ok: false; reason: 'phone' | 'no-secret-store' | 'no-chat-store' | 'not-in-set' }> {
    if (/android|ios|iphone|ipad/i.test(this.o.platform)) return { ok: false, reason: 'phone' };
    // WHY the sealer's own word: a device whose key is not held by a real secret store must not be the one box that holds everything (the same rule superhost-key.ts applies before a windowless start; test mode is the rig's throwaway)
    // WHY 'key-file' is accepted (owner, 2026-12-19): a super-host with no OS keeper keeps its key in an owner-only file (superhost-sealer.ts); only the insecure test file is still refused
    if (this.o.sealer.kind !== 'os-secret-store' && this.o.sealer.kind !== 'key-file' && !this.o.testMode) return { ok: false, reason: 'no-secret-store' };
    if (!this.o.replicator) return { ok: false, reason: 'no-chat-store' };
    if (!this.inSet() || this.#removed || this.#stopped) return { ok: false, reason: 'not-in-set' };
    const self = toHex(this.id.deviceId);
    if (!(this.superHostId() === self && this.#keeperOn)) {
      if (this.roster.superHostEntry()?.to !== self) await this.writeRoleStatement(this.id.deviceId);
      this.#keeperOn = true;
      await this.#setStoodDown(null);
      await this.o.onSuperHostChange?.(true);
      this.#superProjects?.soon();
      this.o.log('super-host-on', {});
    } else if (await this.o.restartRefused?.()) {
      // WHY: "Try again" on a super-host that would not come back after a restart asks the computer once more
      await this.o.onSuperHostChange?.(true);
      this.#superProjects?.soon();
    }
    this.#holdWake?.cancel(); this.#holdWake = null;
    this.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true));
    return { ok: true };
  }
  /** Stop being the super-host: "none" is written, so the set has no super-host (the other devices do not pick one). Only the holder may; any other device is refused (`not-holder`). */
  async stopSuperHost(): Promise<{ ok: true } | { ok: false; reason: 'not-holder' | 'not-in-set' }> {
    if (!this.inSet() || this.#removed || this.#stopped) return { ok: false, reason: 'not-in-set' };
    const self = toHex(this.id.deviceId);
    // WHY the raw statement too (review): a statement naming this device that it never acted on (role off) must still be withdrawable, or the set is stuck believing in a holder
    if (!this.#keeperOn && this.superHostId() !== self && this.roster.superHostEntry()?.to !== self) return { ok: false, reason: 'not-holder' };
    if (this.roster.superHostEntry()?.to === self) await this.writeRoleStatement(null);
    this.#keeperOn = false;
    await this.o.onSuperHostChange?.(false);
    this.o.log('super-host-off', {});
    this.reviewHolding();
    this.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true));
    return { ok: true };
  }
  /** WHY (review): a removed, refused or departed device must stop acting as the super-host AT ONCE (tray, login entry, keep-awake, super-host.json), not only when a newer statement arrives (reconcileRole returns early once removed). Does not write a statement: a removed device cannot sign for the set. A later re-pair starts with the role off. */
  private roleOffNow(why: string): void {
    if (!this.#keeperOn) return;
    this.#keeperOn = false;
    this.o.log('super-host-off-' + why, {});
    this.bg('remember that this device is no longer the super-host', Promise.resolve(this.o.onSuperHostChange?.(false)));
  }
  /** A newer statement names someone else (or "none"): this device stops acting as the super-host by itself. Called at every roster change; costs nothing while nothing moved. */
  private reconcileRole(): void {
    if (!this.#keeperOn || this.#stopped || this.#removed) return;
    const e = this.roster.superHostEntry();
    if (!e || e.to === toHex(this.id.deviceId)) return;
    this.#keeperOn = false;
    this.o.log('super-host-moved-away', {});
    // WHY remembered on disk: the computer that stood down may be nobody's desk (two groups joined, or it was off), so the sentence must still be there when someone looks
    if (e.to) this.bg('remember which device took over as super-host', this.#setStoodDown(e.to));
    this.bg('remember that this device is no longer the super-host', Promise.resolve(this.o.onSuperHostChange?.(false)));
  }
  async #setStoodDown(to: string | null): Promise<void> {
    if (this.#stoodDown === to) return;
    this.#stoodDown = to;
    await writeFileDurable(path.join(this.dir, 'stood-down.json'), Buffer.from(JSON.stringify({ to })));
  }
  /** Rename THIS device. Names are cleaned like every other (control and look-alike characters removed); an empty name or one over 120 characters is refused by name, nothing written. */
  async renameThisDevice(name: string): Promise<{ ok: true; name: string } | { ok: false; reason: 'empty' | 'too-long' | 'not-in-set' }> {
    if (!this.inSet() || this.#removed || this.#stopped) return { ok: false, reason: 'not-in-set' };
    const typed = String(name).trim();
    if (typed.length > MAX_RENAME_CHARS) return { ok: false, reason: 'too-long' };
    const clean = sanitizeDeviceName(typed);
    if (!typed || clean === 'Unnamed device') return { ok: false, reason: 'empty' };
    const mine = this.roster.activeDevices().find((d) => d.deviceId.equals(this.id.deviceId));
    if (mine?.name === clean) return { ok: true, name: clean };
    await this.serial(async () => {
      const entry = makeRenameEntry(this.id, clean, seenForNextEntry(this.roster.entries, this.id.deviceId), this.now());
      const id = toHex(entry.id);
      // WHY queued for the relay (unlike the role): the relay vouches for names too (add, remove, rename), the same path the pairing name-clash rename takes
      this.#queueingEntry++;
      try { await this.#sync.enqueue(id); await this.roster.append(entry); } finally { this.#queueingEntry--; }
      this.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay());
      void this.publishRoster([entry]).catch((cause) => reportFailure({ what: 'send the new device name to the other devices (it is offered again with the next change)', cause, where: 'mesh.roster' }));
      this.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true));
    });
    return { ok: true, name: clean };
  }
  /** The relay's holding switch under the rules in holding-policy.ts. Keepers never run it; a device with no keeper in the set does nothing. */
  private reviewHolding(): void {
    const base = this.#pathCarrier ?? this.#base;
    if (this.#stopped || this.#removed || this.#keeperOn || !base?.setHolding || !base.connected) return;
    this.#holdWake?.cancel(); this.#holdWake = null;
    const g = this.o.holdingGraceMs ?? 20_000;
    const policy = (this.#holdPolicy ??= new HoldingPolicy({ onGraceMs: g, offGraceMs: g }));
    const self = toHex(this.id.deviceId);
    const keepers = this.keepers().filter((h) => h !== self);
    // WHY the relay's presence list ONLY (review F5): the holding switch is one switch for the whole set, so every device must decide from what every device sees the same way. A keeper seen only over
    // a same-wifi link does not count here, or a device on that wifi and a device away from it would flip the switch in opposite directions for ever.
    const on = new Set(base.peersOn?.() ?? []);
    const a = policy.review({ now: this.now(), haveKeepers: keepers.length > 0, keeperReachable: keepers.some((k) => on.has(k)), userOff: this.#fallbackOff, holding: base.holding?.() ?? null });
    if (a.action) this.bg('change the relay holding switch for the super-host rules (they are checked again at the next change)', base.setHolding(a.action === 'on').then(() => undefined));
    if (a.wakeInMs !== null) this.#holdWake = this.#clock.setTimeout(() => { this.#holdWake = null; this.reviewHolding(); }, Math.max(10, a.wakeInMs));
  }
  /** Names of the devices frames are waiting for (the link keeps one queue per destination, so a stuck frame for Phone is shown as "Phone", never blamed on the super-host). */
  waitingFor(): string[] {
    const names = new Map(this.roster.activeDevices().map((d) => [toHex(d.deviceId), d.name]));
    return (this.#link?.outboxBlocked() ?? []).map((b) => (b.to === null ? 'everyone' : (names.get(b.to) ?? b.to.slice(0, 8))));
  }
  /** True while a frame cannot leave because the relay will not hold it and no super-host is reachable (shown as "waiting for the super-host"). */
  waitingForSuperHost(): boolean { return this.#pathCarrier?.waitingForKeeper === true; }

  /** Everything that follows a change to the roster or the secrets, one at a time: save new secrets, wake waiting frames, and send what
   *  DeviceCore says to send (hello, a new secret when it is our turn, requests, heads when `announce`). */
  private afterChange(announce: boolean): Promise<void> {
    const run = async (): Promise<void> => {
      const core = this.#core;
      if (!core || this.#stopped) return;
      // A companion of a set that joined another one finds out here (a `moved` entry of its own set). NOT awaited: following it restarts this service, which waits for this very step to end.
      this.bg('follow a device set that was joined to another (it is looked at again at the next change)', this.#join.maybeMove().then(() => {
        // WHY: being left behind changes no device list, so nothing else would tell this device's windows
        const left = this.#join.leftBehind() !== null;
        if (left !== this.#saidLeft) { this.#saidLeft = left; this.o.onRosterChange?.(); }
      }));
      // WHY not stopped for good (convergence): a removal this roster shows can later turn out to have no effect (its signer was itself removed
      // at the same moment, see roster.ts VOID), so a device that sees itself removed only goes QUIET (no secrets made, nothing sent of its own,
      // no notes) and still reads and answers roster traffic; it resumes by itself if the removal is voided. A removal by the RELAY is final.
      // a device the roster no longer lists loses its direct socket at once (the carrier's own 5 s re-check is only the backstop)
      this.#direct?.revalidate();
      await this.#direct?.setActive(this.directWanted());   // (the first other device opens the listener; the last one leaving closes it)
      this.tellWhere();   // (a device that has only just joined may be on already)
      // a removed device stops being a watcher at once (its frames are refused too: isMember)
      if (this.#watching) for (const id of this.roster.removedIds()) this.#watching.router.dropDevice(id);
      // a removal can change a chat's host or what a device owes (a release on behalf of a removed owner): look at every chat again when the removed set changed
      if (this.#ctl && this.roster.removedIds().size !== this.#removedSeen) { this.#removedSeen = this.roster.removedIds().size; for (const c of await this.#ctl.chats()) this.bg('apply a control change (host, duties; the next change applies it again)', this.onControlChanged(c)); }
      // a claim that waits for the host's copy to arrive here (it needs the lines, not just the host's word) is looked at again at every tick
      for (const c of this.#erasing) this.eraseSoon(c);   // (copies and files that arrived since, and ones left in use)
      if (this.#hostChange) for (const c of [...this.#hostChange.waitingChats(), ...this.#hostWaiting]) this.bg('apply a control change (host, duties; the next change applies it again)', this.onControlChanged(c));
      if (this.#removed) return;
      const r = await core.tick(this.now(), announce);
      await this.persistBook();
      this.emit(r.out);
      if (this.#planTimer) { this.#planTimer.cancel(); this.#planTimer = null; }
      if (r.nextAt !== null) {
        this.#planTimer = this.#clock.setTimeout(() => { this.#planTimer = null; this.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(false)); }, Math.max(10, r.nextAt - this.now()));
      }
      this.#link?.retryPending();
      this.#link?.kick();
      this.reconcileRole(); // a newer super-host statement may name someone else: this device then stops being the super-host by itself
      this.reviewHolding(); // a super-host statement may have arrived or been withdrawn
      this.o.onRosterChange?.();
    };
    const p = this.#afterChain.then(run, run);
    this.#afterChain = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed step from blocking the chain */
    return p;
  }
  #lastWaitingHeads = 0;
  private emit(out: Out[]): void {
    // optional: a frame that needs the current secret when none is held yet is dropped, not queued (it would block the bundle that creates that secret); heads and requests repeat
    for (const o of out) void this.#link?.sendDurable({ group: GROUP_ROSTER, kind: o.kind, body: o.body, to: o.to, wide: o.wide === true, optional: o.wide !== true, ...(o.kind === KIND_HEADS ? { replaces: `${KIND_HEADS}/${o.to ? toHex(o.to) : '*'}` } : {}) }).catch((cause) => { if (!(this.#closedForGood && endOfService(cause))) reportFailure({ what: 'send a device-list frame (heads and requests repeat)', cause, where: 'mesh.roster' }); });
  }
  private async persistBook(): Promise<void> {
    // WHY: while a set switch commits, the key file is being replaced; the old set's secrets (same generation numbers as the new set's) must never be merged into it
    if (this.#switching || !this.#book.dirty) return;
    this.#book.dirty = false;
    const held = [...this.#book.held];
    this.#k = await this.keys.update((k) => {
      for (const [label, h] of held) {
        k.secrets.set(label, h.secret);
        if (h.stmt) (k.stmts ??= new Map()).set(label, encodeStatement(h.stmt));
      }
    });
  }

  /** Open the chat store and start the replicator. Loaded lazily so a process without the flag never even imports them. */
  private async startReplicator(setId: Buffer, link: Link): Promise<void> {
    const [{ ChatStore }, { Replicator }] = await Promise.all([import('./store'), import('./replicator')]);
    // WHY `now`: the store's "last line arrived" stamp follows the service's clock (one clock; tests move it by hand).
    const store = await ChatStore.open(path.join(this.dir, 'store'), { now: () => this.#clock.now(), onLineTime: () => this.o.onChatsChange?.(), ...(this.o.storeFs ? { fs: this.o.storeFs } : {}) });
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
      clock: this.#clock,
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
      onChange: (key) => { if (key === SET_PREFS_KEY) { this.bg('apply the cloud caching switch (it is tried again within half a minute)', this.applyCloudCaching()); this.o.onPresenceChange?.(); /* the super-host's status lives here too: the screens read again */ } this.tellRecordListeners(key); },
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
    await this.loadSettings();
    this.startStorageNow(link, store);
    this.startWatchingNow(link);
    // WHY here too: a device that has just joined holds no names, and with the relay already connected nothing else asks until the next round
    this.announceControl(true);
    if (this.o.files?.env.YOUCODED_MESH_FILES === '1') {
      // WHY skipped, not failed: without programs there is no git, and project history and copies are built on it (no git-free way to keep a project's files in step exists in this design).
      // The reason is recorded so "why are project files off here" has an answer; every other part of the Mesh keeps running.
      if (this.o.canRunPrograms === false) { this.#filesOffReason = 'cannot-run-programs'; this.o.log('files-off', { reason: 'cannot-run-programs' }); }
      else this.startFilesNow(link);
    }
    // WHY only after project files are started: a listener shares the Pages and Personal folders, and that gives up until the next app start when project files are not running yet (first pairing, on a busy computer).
    for (const l of this.#logStartListeners) { try { l(); } catch (cause) { reportFailure({ what: 'bring tags, projects, notes and Pages to the new device set (tried at the next start)', cause, where: 'mesh.records' }); } }
    // The chat files flow into the store only after the replicator is running (a version is announced through it).
    if (this.o.chatRoots && this.o.chatRoots.length > 0) {
      // WHY the feed keeps the set id its versions were first derived from (join-sets.ts feedBase): after a join the set id changes, and a derived id that changed with it would give every chat a second version
      const feedBase = (await readFeedBase(this.dir)) ?? setId;
      await writeFeedBase(this.dir, feedBase);
      const eraser = this.makeEraser(store); await eraser.load(); this.#eraser = eraser;
      const feed = new ChatFeed({ ignore: (f) => eraser.ignores(f), placedCopyOf: (c) => this.#aliasOf.get(c) ?? null, dir: path.join(this.dir, 'feed'), roots: this.o.chatRoots, setId: feedBase, self: id.deviceId, rep: this.#rep, store, clock: this.#clock, log: this.o.log, scanMs: this.o.feedScanMs, watch: this.o.feedWatch, compareMaxBytes: this.o.feedCompareMaxBytes, compareMaxLines: this.o.feedCompareMaxLines, onChatIngested: (c) => this.recordChatAndTell(c), onAppended: async (chat) => {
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
      const b = e.body; if (b?.kind === 'summary' && b.projectId && b.projectDir) this.#projectRefs.add(b.projectDir, b.projectId, b.projectRel ?? '');
    }
    if (newer) this.#newer.add(chat); else this.#newer.delete(chat);
  }
  /** What a summary says about the project a folder of this device is in (nothing when it is in none). */
  private async projectOfDir(dir: string | null): Promise<{ projectId?: string; projectDir?: string; projectRel?: string }> {
    if (!dir || !path.isAbsolute(dir)) return {};
    // WHY named like a project: the other devices learn that this path, whatever it looks like on them, means their own No folder
    const own = path.join(this.o.userData, NO_FOLDER_DIR_NAME);
    if (this.isNoFolder(dir) || await realOrResolved(dir).catch(() => dir /* benign: compared as recorded */) === await realOrResolved(own).catch(() => own /* benign: not made yet */)) {
      return { projectId: NO_FOLDER_PROJECT_ID, projectDir: dir, projectRel: '' };
    }
    const ids = this.#projectIds; if (!ids) return {};
    const listed = await ids.all().catch(() => [] as Array<[string, string]>); // benign: an unreadable list is reported at start
    const real = await realOrResolved(dir).catch(() => path.resolve(dir)); // benign: a folder that is gone is compared as recorded
    let best: { id: string; rel: string; depth: number } | null = null;
    for (const [id, folder] of listed) {
      if (INTERNAL_PROJECT_IDS.has(id)) continue;
      const rel = placeInside(folder, real) ?? placeInside(folder, dir);
      if (rel !== null && (!best || folder.length > best.depth)) best = { id, rel, depth: folder.length };
    }
    return best ? { projectId: best.id, projectDir: dir, projectRel: best.rel } : {};
  }
  /** Name the project of every chat whose folder is in one here and that no summary names yet: a project shared after the chat, and chats recorded before chats named one. Its host's copy of the chat speaks for it. */
  private async nameChatProjects(): Promise<void> {
    const ctl = this.#ctl; const hc = this.#hostChange; if (!ctl || !hc) return;
    const self = toHex(this.id.deviceId);
    for (const row of await this.chats()) {
      if (row.deleted || !row.project || row.hostDevice !== self) continue;
      const named = await this.projectOfDir(row.project);
      if (!named.projectDir || this.#projectRefs.has(named.projectDir, named.projectId!, named.projectRel!)) continue;
      const last = (await hc.decision(row.chatId)).control.summary; if (!last) continue;   // its first summary names it
      await ctl.summary(row.chatId, { title: last.title, ...named, projectName: last.projectName, lastLineAt: last.lastLineAt, lines: last.lines, replyEndLines: last.replyEndLines, model: last.model });
      this.#projectRefs.add(named.projectDir, named.projectId!, named.projectRel!);
    }
  }
  #naming: Promise<void> = Promise.resolve();
  private nameChatProjectsSoon(): void {
    const run = this.#naming.then(() => this.nameChatProjects());
    this.#naming = run.catch(() => undefined); // benign: reported by bg below
    this.bg('tell the other devices which project each chat is in (tried again when a project next starts)', run);
  }
  private async onControlChanged(chat: string): Promise<void> {
    const hc = this.#hostChange; if (!hc || this.#stopped) return;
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
    const hc = this.#hostChange; if (!hc || this.#stopped || this.removedHere()) return;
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
  /** "Start this chat over on this device" (owner deck 17, R-3): for each copy of the chat that another device wrote and that is stuck here, set it aside (kept on disk) and fetch a fresh one. What the stuck copy held that
   *  no other device is known to hold stays on this device as an ordinary second version (`leftovers()`). Returns what happened per copy; copies that are not stuck are not touched. */
  async startChatOver(chat: string): Promise<Array<{ version: string; outcome: 'started' | 'refused'; leftover?: string | null; why?: string }>> {
    const rep = this.rep; const out: Array<{ version: string; outcome: 'started' | 'refused'; leftover?: string | null; why?: string }> = [];
    for (const w of rep.versions()) {
      const d = rep.describe(w); if (!d || d.chatId !== chat || d.writer.equals(this.id.deviceId)) continue;
      const r = await rep.startOver(w);
      if (r.outcome === 'started') out.push({ version: toHex(w), outcome: 'started', leftover: r.leftover }); else if (r.why === 'not-stuck') continue; else out.push({ version: toHex(w), outcome: 'refused', why: r.why });
    }
    return out;
  }
  /** Copies this device holds that no other device lists (what a start-over left that nobody else has): shown on THIS device only as an ordinary second version. Data only; nothing here is announced. */
  async leftovers(): Promise<Array<{ chat: string; copy: string; lines: number; partingPoint: number | null }>> {
    return (await this.rep.unlistedView()).map((u) => ({ chat: u.chatId, copy: u.copies[0], lines: u.lines, partingPoint: u.partingPoint }));
  }
  /** Lines [from, to) of a leftover copy (its id from `leftovers()`), as raw bytes. Throws 'evicted' by name. */
  async leftoverLines(copyHex: string, from: number, to: number): Promise<Buffer[]> {
    if (!/^[0-9a-f]{2,128}$/.test(copyHex)) throw new Error('bad copy id');
    if (!(await this.rep.unlistedView()).some((u) => u.copies.includes(copyHex))) throw new Error('not a leftover copy');
    const r = await (this.#repStore as import('./store').ChatStore).read(Buffer.from(copyHex, 'hex'), 0, from, to);
    if (r === 'evicted') throw new Error('evicted');
    return r;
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
    if (this.#stopped) { this.#summaryOwed.add(chat); return; }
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
    await ctl.summary(chat, { title, ...(await this.projectOfDir(sum.cwd)), projectName: sum.cwd, lastLineAt: sum.lastAppendMs ?? this.now(), lines: sum.lines, replyEndLines: done, model: sum.model });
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
      if (!hc || !ctl || !rep || !store || this.#stopped || !this.o.chatRoots || this.o.chatRoots.length === 0) return;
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
  private async loadSettings(): Promise<void> {
    const got = await loadKept(path.join(this.dir, 'mesh-settings.json'), (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v as { directEnabled?: unknown; directAskShown?: unknown } : undefined));
    if (!got) return;
    // WHY off: the choice cannot be read, and "off" must never turn into "on" by itself
    if (got === 'damaged') { this.#directChosen = false; reportFailure({ what: 'read the mesh settings file (same-wifi stays off until it is switched on)', cause: new Error('both copies are damaged'), where: 'mesh.service' }); return; }
    this.#directAsk = got.value.directAskShown === true;
    this.#directChosen = typeof got.value.directEnabled === 'boolean' ? got.value.directEnabled : null;
  }
  /** The file holds the same-wifi choice, and exists only once it was chosen. */
  private async saveSettings(): Promise<void> {
    await saveKept(path.join(this.dir, 'mesh-settings.json'), { ...(this.#directChosen === null ? {} : { directEnabled: this.#directChosen }), ...(this.#directAsk ? { directAskShown: true } : {}) });
  }
  /** The person's same-wifi choice (null = never chosen: on, per DECISIONS section 9: same wifi is used whenever it is available). */
  #directChosen: boolean | null = null;
  /** Has the person answered the network-access window once? Only asked of on Windows and macOS (the system asks about network access the first time a program listens; the app shows its own explanation first). */
  #directAsk = false;
  private directNeedsAsk(): boolean { return (this.o.platform === 'win32' || this.o.platform === 'darwin') && !this.#directAsk; }
  /** Listen and announce? WHY not with only one device in the set: there is nobody to connect to, and someone who never pairs gets no open port and no firewall question. */
  private directWanted(): boolean { return this.#directChosen !== false && !this.directNeedsAsk() && this.roster.activeDevices().length > 1; }
  /** Same-wifi setting: `enabled` is the saved choice, `available` is whether this build runs the path at all (direct/index.ts), `needsAsk` is true while Windows or macOS still waits for the person to answer the network-access window (nothing listens until then), and only once there is another device to find. */
  directSetting(): { enabled: boolean; available: boolean; needsAsk?: true } { return { enabled: this.#directChosen !== false, available: this.#direct !== null, ...(this.directNeedsAsk() && this.roster.activeDevices().length > 1 ? { needsAsk: true as const } : {}) }; }
  directAskShown(): boolean { return this.#directAsk; }
  /** The window was answered (or not): remembered. Answered starts listening and discovery now when the setting is on; no restart. */
  async setDirectAskShown(shown: boolean): Promise<boolean> {
    this.#directAsk = shown;
    await this.saveSettings();
    this.#toldWhere.clear();
    await this.#direct?.setActive(this.directWanted());
    return this.#directAsk;
  }
  /** Turn the same-wifi path on or off now, and remember the choice across restarts. Off leaves no listener, no discovery and no socket; on starts them again. With no direct path in this build only the choice is saved. */
  async setDirectEnabled(on: boolean): Promise<{ enabled: boolean; available: boolean; needsAsk?: true }> {
    this.#directChosen = on;
    await this.saveSettings();
    this.#toldWhere.clear();
    await this.#direct?.setActive(this.directWanted());   // WHY: on Windows and macOS nothing listens before the person has answered the network-access window
    return this.directSetting();
  }
  // ---------------------------------------------------------------- how much this device holds (design 2.2, 5.8): engine only, no screen yet
  private startStorageNow(link: Link, store: import('./store').ChatStore): void {
    const rep = this.#rep; if (!rep) return;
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
    const clock = this.#clock;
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
      client: { reachable: (hex) => { this.askAgainWhileWaiting(); return this.isOn(hex); } },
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
      self: selfHex, link, needsUpdate: (chat) => this.#newer.has(chat), isMember: (h) => this.isMember(h), setTimeout: (fn, ms) => this.#clock.setTimeout(fn, ms), now: () => this.now(), log: this.o.log,
      nameOf: (h) => this.deviceName(h),
      sending: (h) => this.heardFrom(h, SENDING_MS),
      port: this.movePort(selfHex),
    });
    // WHY one open per chat, kept apart from the hand-over: it may wait minutes for a device that cannot be reached (open-watch.ts)
    this.#watchOpens = new WatchOpens({
      open: async (chat, windowId, endedSessionId, wanted) => activeMeshUi()?.openChat(chat, windowId ?? undefined, endedSessionId, wanted, true),
      swap: (windowId, ended, sessionId) => meshWatcher()?.endedInto?.(windowId, ended, sessionId),
      runsHere: (chat) => moveHost()?.hasSession(chat) ?? false, finished: () => this.#closedForGood,
      paired: async (chat) => stillPaired(await this.chats(chat), chat, (h) => this.isMember(h)),
      after: (ms, fn) => this.#clock.setTimeout(fn, ms), log: (e, f) => this.o.log(e, f ?? {}),
    });
    // WHY a note on disk and a start-up pass: a kill between learning of the move and ending the session must still end it (move-follow.ts)
    this.#handOver = new HandOver({
      dir: path.join(this.dir, 'handover'), app: () => moveHost(),
      hold: (chat, to) => { this.#ending.set(chat, this.deviceName(to) ?? 'another device'); this.noteLeft(chat, to); }, release: (chat) => { this.#ending.delete(chat); },
      initiated: (chat, to) => this.#initiated.get(chat) === to, setTimeout: (fn, ms) => this.#clock.setTimeout(fn, ms),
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
      self: toHex(this.id.deviceId), link, isMember: (h) => this.isMember(h), setTimeout: (fn, ms) => this.#clock.setTimeout(fn, ms), now: () => this.now(), log: this.o.log, sending: (h) => this.heardFrom(h, SENDING_MS),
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
    if (this.#untouchedTimer || this.#untouched.size === 0 || this.#stopped) return;
    this.#untouchedTimer = this.#clock.setTimeout(() => {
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
  private deviceName(hex: string): string | null { return this.roster.activeDevices().find((d) => toHex(d.deviceId) === hex)?.name ?? null; }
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
      const go = (): Promise<boolean> => this.startChatHere(chat, wish.talk ? { talkOnly: true, filesOn: this.deviceName(from) } : undefined).catch((e: unknown) => { thrown = e instanceof Error ? e.message : String(e); return false; });
      // WHY one second try and no more: what may pass by itself does; `ensureRunning` runs one start per chat at a time
      const ok = await go() || await go();
      if (ok) { this.clearStartFailed(chat); return { ok: true }; }
      const full = this.#noRoom.get(chat);
      if (full !== undefined) {
        // (kept here as "this device"; the answer goes to another computer, so it names this one)
        await this.noteStartFailed(chat, noRoomWords(full), from);
        return { ok: false, reason: 'cannot-start', detail: noRoomWords(full, this.deviceName(toHex(this.id.deviceId)) ?? this.o.deviceName) };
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
      while (!done && !moveHost()?.hasSession(chat)) await Promise.race([ran, new Promise<void>((next) => { this.#clock.setTimeout(next, TAB_STEP_MS); })]);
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
        if (facts?.cwd && this.isNoFolder(facts.cwd)) facts = { ...facts, cwd: null };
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
        if (wish.copy) { this.#copyAnswers.set(chat, await this.#copyStep(chat, wish.copy)); return 'project-missing'; }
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
          await new Promise<void>((done) => { this.#clock.setTimeout(done, NEWS_STEP_MS); });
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
          await new Promise<void>((done) => { this.#clock.setTimeout(done, NEWS_STEP_MS); });
        }
        // WHY waited out: 'pending' is copies still being compared (this device writes some of those comparisons itself), not "someone else's"
        await this.onControlChanged(chat);
        for (const until = this.now() + HELD_WAIT_MS; (await hostNow(chat)) === 'pending' && this.now() < until;) await new Promise<void>((done) => { this.#clock.setTimeout(done, NEWS_STEP_MS); });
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
    await Promise.race([gone, new Promise<void>((done) => { t = this.#clock.setTimeout(done, ms); })]);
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
    if (!this.inSet() || this.isSetOfOne() || this.removedHere() || !this.#link || !this.#ctl) return;
    if (!(await this.chats(chat)).some((r) => r.chatId === chat)) return;
    const r = await this.#link.catchUp([GROUP_ROSTER, this.#ctl.group], START_ANSWER_MS, START_CATCH_UP_MS);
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
  private noteLeft(chat: string, to: string): void { this.#left.set(chat, { to: this.deviceName(to) ?? 'another device', at: this.now() }); }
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
  /** Is this project folder of this device shared with the other devices (project files)? Only a folder that was registered is. */
  /** Large files of the synced project at `folder` that are not on this device. Null: that folder is not a synced project. */
  async largeFiles(folder: string): Promise<ReturnType<MeshFilesTransport['large']['rows']> | null> {
    const at = this.#files?.projectAt(folder);
    if (!at) return null;
    await this.#files!.large.refresh(at.o.projectId);
    const rows = this.#files!.large.rows(at.o.projectId);
    return Promise.all(rows.map(async (r) => {
      const from = r.state === 'cant-now' && !r.refused ? await this.#offHolder(at, r.path) : null;
      return from ? { ...r, from } : r;
    }));
  }
  /** Who is on right now, without asking: THE rule for calling a device off or sending it files. The relay's list alone is not it: a device can be connected over the same wifi only, or be sending us data. Undefined: cannot tell. */
  #onNow(): string[] | undefined {
    const relay = (this.#pathCarrier ?? this.#base)?.peersOn?.();
    if (!relay) return undefined;
    const sending = this.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((h) => this.heardFrom(h, HEARD_MS));
    return [...new Set([...relay, ...(this.#direct?.peerIds() ?? []), ...sending])];
  }
  async #offHolder(at: { addedBy(rel: string): Promise<string | null> }, rel: string): Promise<string | null> {
    const on = this.#onNow();
    if (!on) return null;
    const others = this.roster.activeDevices().filter((d) => !d.deviceId.equals(this.id.deviceId)).map((d) => ({ id: toHex(d.deviceId), name: d.name }));
    return offHolder(others, on, () => at.addedBy(rel), (id) => this.seen.get(id) ?? this.seen.firstSeen(id));
  }
  /** The synced project that holds `file`, with its files that are not here and, for a file inside it, that file's path in the project. */
  async missingAt(file: string): Promise<{ folder: string; rel: string | null; rows: LargeRow[] } | null> {
    const at = this.#files?.projectHolding(file);
    if (!at) return null;
    const r = await this.largeFiles(at.o.space.root);
    return { folder: at.o.space.root, rel: within(at.o.space.root, file), rows: r ?? [] };
  }
  async largeFile(what: 'get' | 'stop', folder: string, rel: string): Promise<boolean> {
    const at = this.#files?.projectAt(folder);
    if (!at) return false;
    const id = at.o.projectId;
    if (what === 'get') return this.#files!.large.get(id, rel);
    return this.#files!.large.stopOne(id, rel);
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
  projectShared(folder: string | null): boolean { return !!folder && this.#sharedFolders.has(folder); }
  /** Is this chat's project a folder here that COULD be kept in step and is not? False while project files are off, and for a folder that is never shared (the home folder): there would be nothing to offer. */
  async projectNeedsSync(row: ChatRow): Promise<boolean> {
    if (!this.#files || !row.project) return false;
    const local = path.resolve(await this.localProjectFolder(row.project) ?? row.project);
    return !this.#sharedFolders.has(local) && (await this.shareVerdict(local, row)).ok;
  }
  // ---------------------------------------------------------------- project files over the mesh (design 5.7): engine only, no screen, no setting
  private startFilesNow(link: Link): void {
    const selfHex = toHex(this.id.deviceId);
    this.#files = new MeshFilesTransport({
      deviceName: this.o.deviceName, selfId: selfHex, link, now: () => this.now(), trash: this.o.trashItem, counterDir: path.join(this.dir, 'files', 'seen'),
      // phones fetch a large file only when it is asked for (owner decision); so nothing downloads by itself on mobile data
      autoLarge: this.o.platform !== 'android', largeFileBytes: LARGE_FILE_BYTES,
      // the roster minus this device and removed ones (activeDevices already leaves removed devices out)
      peers: () => this.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((h) => h !== selfHex),
      // WHY the relay's list of who is connected: a project's files go only to a device that is on right now (live), never into the relay's storage; a carrier that cannot say counts as on
      online: (h) => this.#onNow()?.includes(h) ?? true,
      onEvent: (e) => this.o.log(`files-${e.type}`),
      log: (m) => this.o.log('files', { note: m.slice(0, 80) }),
    });
    // "copy this chat's project": its live group is followed, and the three parts are built here (they only do something when a frame or a call reaches them)
    link.follow(GROUP_FETCH);
    const home = this.o.homeFolder;
    const ids = new ProjectIds(path.join(this.dir, 'files', 'project-ids.json'), undefined, this.#projectRefs); this.#projectIds = ids;
    const isMember = (h: string): boolean => this.isMember(h);
    this.#fetchHolder = new FetchHolder({
      link, isMember, online: (h) => this.#onNow()?.includes(h) ?? true, home: home ?? '', log: this.o.log, workDir: path.join(this.dir, 'files', 'survey'), survey: { largeBytes: LARGE_FILE_BYTES },
      port: {
        projectOfChat: async (chat) => {
          if (chat.startsWith(PROJECT_REF)) return this.#listedProjects().find((h) => h.id === chat.slice(PROJECT_REF.length)) ?? 'no-project';
          const row = (await this.chats(chat)).find((r) => r.chatId === chat);
          if (!row || row.deleted) return 'no-such-chat';
          if (!row.project) return 'no-project';
          return this.heldContaining(await realOrResolved(await ids.resolve(row.project))) ?? 'not-shared';
        },
        // WHY the folder is not counted among the shared ones: it would always overlap itself. Nothing is written; the verdict is the one the request would get.
        heldRefusal: async (chat, held) => {
          const row = (await this.chats(chat)).find((r) => r.chatId === chat); if (!row) return null;
          const v = await this.shareVerdict(await realOrResolved(held.folder), row, { ownShared: true });
          return v.ok ? null : cannotShareWhy(v.why);
        },
        projectById: (id) => this.#listedProjects().find((h) => h.id === id) ?? null,
        allProjects: () => this.#listedProjects(),
        usedAt: (folder) => this.o.folderUsedAt?.(folder),
        counts: async (folder) => this.o.folderCounts?.(folder),
        unsharedOfChat: async (chat) => {
          const row = (await this.chats(chat)).find((r) => r.chatId === chat);
          if (!row || row.deleted) return 'no-such-chat';
          if (!row.project) return 'no-project';
          // WHY the chat's own record, resolved the same way as everywhere else (a copy kept at another path): never a path that came over the wire
          const recorded = path.resolve(await ids.resolve(row.project));
          if (!(await projectFolderIsHere(recorded))) return 'no-project';
          const v = await this.shareVerdict(recorded, row);
          if (!v.ok) { this.o.log('files', { note: `not shared: ${v.why}` }); return { refusal: 'cannot-share' as const, why: cannotShareWhy(v.why) }; }
          // WHY the REAL folder from here on: it is what is looked at, registered and remembered, so a link can never point the sharing somewhere else
          // WHY the mark's id first (M1): a folder whose hidden mark already names a project keeps THAT id (a crash before the registry was written, a reset profile, a moved folder); a copy of a shared folder is refused
          const marked = await this.markedIdFor(v.real, ids);
          if (marked && 'duplicate' in marked) return { refusal: 'cannot-share' as const, why: 'overlaps-shared-project' as const };
          const id = marked ? marked.id : await ids.previewFor(v.real);
          // removed here: another device's ask does not bring it back. A STOPPED one is offered like one never synced: only the person's Enable sync lifts the stop (and `share` waits for that)
          if ((await this.readStop(id))?.removed) return { refusal: 'cannot-share' as const, why: cannotShareWhy('stopped-here') };
          return { id, folder: v.real, name: path.basename(v.real) };
        },
        // WHY no watcher yet: the first round would send the whole history and compete with the copy being cut for this very request; the watcher starts once the copy is kept (keep)
        share: async (folder, id) => {
          const real = await realOrResolved(folder);
          try {
          if (await ids.lookup(real)) this.#addedByRequest.delete(this.foldKey(real)); else this.#addedByRequest.add(this.foldKey(real));
          // WHY remembered BEFORE anything is written: what this request creates is the only thing its undo may remove (a history that was already there stays)
          if (!this.#madeByRequest.has(this.foldKey(real))) this.#madeByRequest.set(this.foldKey(real), await this.existingHidden(real));
          const stopped = (await this.readStop(id)) !== null || (await this.stoppedById(id));
          // WHY waited for: the asking device's "sync it again" record can arrive a moment after its request
          for (let n = 0; stopped && n < 50 && (await this.stoppedById(id)); n++) await new Promise<void>((r) => setTimeout(r, 200));
          await this.registerProject({ id: `project:${id}`, kind: 'project', root: folder }, id, { watch: false });
          if (stopped) await this.dropStop(id, real);
          const h = this.heldAt(folder); if (!h) throw new Error('the folder was not shared'); return h;
          } catch (e) { await this.removeMadeByRequest(real); throw e; }
        },
        keep: async (folder, id) => { await this.claimId(ids, id, folder); this.#madeByRequest.delete(this.foldKey(await realOrResolved(folder))); this.startWatcher(folder); },
        // WHY only what this request added: a listed project can be "not running yet" (a start-up still under way), and the undo of its failed copy took it off the list for good
        unshare: async (folder) => {
          if (!this.#addedByRequest.delete(this.foldKey(await realOrResolved(folder)))) return;
          await this.unshareFolder(folder); await ids.forget(folder); await this.removeMadeByRequest(folder);
          this.#unlist.get(this.foldKey(await realOrResolved(folder)))?.();
        },
      },
    });
    this.#fetchClient = new FetchClient({ link, heard: this.#heardAt, log: this.o.log, isOnline: async (h) => (await this.devicesOnline()).includes(h) });
    // WHY no fetcher without a home folder: a copy cannot be placed "the same place relative to home" without one; every call then answers `off`
    if (home) this.#fetcher = new ProjectFetcher({
      client: this.#fetchClient, ids, home, selfHex, autoLarge: this.o.platform !== 'android', folderIsHere: (x) => (this.o.projectIsHere ? this.o.projectIsHere(x) : projectFolderIsHere(x)), journal: path.join(this.dir, 'files', 'fetch-jobs.json'),
      // WHY the chat is added here: the engine's events name only the job, but the strip belongs to a chat (also after a restart, when the window never started the job)
      emit: (e) => {
        const chat = this.#fetcher?.chatOf(e.job) ?? this.#fetchLast.get(e.job)?.chat ?? null;
        const full = { ...e, chat };
        if (e.type === 'progress') this.#fetchLast.set(e.job, full); else { this.#fetchLast.delete(e.job); if (chat) this.#fetchEnded.set(chat, full); }
        for (const cb of this.#fetchListeners) cb(full);
        if (e.type !== 'progress') this.#superProjects?.soon(); // the next project
      },
      log: this.o.log,
      port: {
        stopsSeen: async (project, folder) => (await this.stopsSeen(project, projectNameOf(folder))) ?? this.stopsKeptOn(project, projectNameOf(folder)),
        // WHY the stops made since the press are looked at: one that only undid another device's press (UNDO) is not a person's Stop, and must not end a press still waiting its turn
        switchOnAgain: async (project, folder, at) => {
          const name = projectNameOf(folder); const undone = (await this.stopsSeen(project, name))?.seen.filter((t) => t.startsWith(UNDO)) ?? [];
          await this.switchOnAgain(project, name, { seen: [...at.seen, ...undone], byName: at.byName });
        },
        stopAgain: (project, folder, byName) => this.stopAgain(project, byName ? projectNameOf(folder) : undefined),
        chatFolder: async (chat) => { if (chat.startsWith(PROJECT_REF)) return this.#superProjects?.folderOf(chat) ?? (await this.#otherProjects?.folderOf(chat)) ?? null; const row = (await this.chats(chat)).find((r) => r.chatId === chat); return !row || row.deleted ? 'no-such-chat' : (row.project || null); },
        holders: async (chat) => {
          const online = new Set(await this.devicesOnline());
          let host: string | null = null;
          try { const d = await this.hostChange.decision(chat); const h = d.versions[d.main]?.host; host = typeof h === 'string' ? h : null; } catch { /* benign: the host is only used to ask it first */ }
          const others = this.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((h) => h !== selfHex);
          const on = others.filter((h) => online.has(h)).sort((a, b) => (a === host ? -1 : b === host ? 1 : 0));
          return { online: on, offlineCount: others.length - on.length, host };
        },
        isOnline: async (h) => (await this.devicesOnline()).includes(h),
        nameOf: (h) => this.roster.activeDevices().find((d) => toHex(d.deviceId) === h)?.name ?? null,
        tempProject: (root, projectId) => new MeshProject({
          space: { id: `project:${projectId}`, kind: 'project', root }, projectId, unpacking: true, deviceName: this.o.deviceName, selfId: selfHex, group: `project:${projectId}`, peers: () => [], now: () => this.now(), log: (m) => this.o.log('files', { note: m.slice(0, 80) }),
          // a copy being unpacked has no link: nothing is sent from it
          link: { sendLive: () => false },
        }),
        syncedFolders: () => [...this.#sharedProjects.keys()],
        releaseGone: () => this.releaseGone(),
        // WHY claimed first: refused while the project's old folder still works; a moved or deleted one gives up the record
        joinExisting: async (folder, projectId) => { await this.claimId(ids, projectId, path.resolve(folder)); return this.joinExisting(projectId, path.resolve(folder)); },
        markedFolder: (project) => this.markedFolder(project),
        noteProblem: (folder, reason) => { this.heldAt(path.resolve(folder))?.project.noteAttention(reason); this.#tellAttention(); },
        registerSync: async (folder, projectId) => { await this.registerProject({ id: `project:${projectId}`, kind: 'project', root: path.resolve(folder) }, projectId, { chosen: true }); },
      },
    });
    const client = this.#fetchClient;
    const onThisDevice = async (id: string): Promise<boolean> => {
      // WHY the folder and not the registration: a project whose folder was deleted stays registered while the app runs, and must be offered again (only ever offered: a person's press fetches)
      const at = this.#listedProjects().find((h) => h.id === id)?.folder ?? (await ids.folderOf(id)); return at !== null && (await projectFolderIsHere(at));
    };
    if (home) this.#otherProjects = new OtherProjects({
      file: path.join(this.dir, 'files', 'other-projects.json'),
      members: () => this.roster.activeDevices().map((d) => ({ id: toHex(d.deviceId), name: d.name })).filter((d) => d.id !== selfHex),
      online: () => this.devicesOnline(),
      list: (h) => client.list(h),
      goneFrom: async (id) => {
        const at = this.#listedProjects().find((h) => h.id === id)?.folder ?? (await ids.folderOf(id));
        return at !== null && !(await projectFolderIsHere(at)) ? at : null;
      },
      size: async (h, ref) => { const r = await client.ask(h, ref); return r.ok ? (r.info.bytes ?? 0) + (r.info.largeBytes ?? 0) : null; },
      hidden: async (p) => {
        // WHY a project only removed from THIS device stays listed: turning it on here is the person's act that brings it back
        const stop = await this.readStop(p.id);
        // WHY the mark is looked for: a stopped folder the person has since deleted is not on this device, and must be listed again once the project is on again
        if ((stop && !stop.removed && (await readMeshMarkerId(stop.folder ?? '')) === p.id) || (await onThisDevice(p.id)) || (await this.stoppedById(p.id))) return true;
        // WHY the name too: YouCoded's own projects are stopped and removed by name, which a device that is off cannot have told us itself
        const [name, parent, root] = p.folder.split(/[\\/]/).filter(Boolean).reverse();
        if (parent !== 'Projects' || root !== 'YouCoded') return false;
        const s = await this.settingsOf(projectKey(name));
        return liveStops(s).length > 0 || s.removed === true;
      },
    });
    if (home) this.#superProjects = new SuperHostProjects({
      holdsRole: () => this.holdsRole(),
      online: async () => (await this.devicesOnline()).filter((h) => h !== selfHex && this.isMember(h)),
      list: (h) => client.list(h),
      // WHY removed counts here too: nobody is at this screen to choose it again
      have: async (id) => (await this.readStop(id)) !== null || (await onThisDevice(id)),
      start: async (ref) => this.#fetcher?.start(ref, this.o.copyBesideExisting ? 'beside' : undefined) ?? { ok: false, failure: { reason: 'off' } },
      timer: (fn, ms) => this.#clock.setTimeout(fn, ms) as { cancel(): void },
      nameOf: (h) => this.roster.activeDevices().find((d) => toHex(d.deviceId) === h)?.name ?? '',
      publish: (waiting) => this.#publishSuperHostStatus(waiting),
    });
    // WHY after the window is up and not here in line (performance rule 14): a copy cut short by a crash is cleaned up, and every folder this device shares is registered again
    this.bg('clean up a project copy that a crash cut short, and register the shared folders again', this.restoreSharedFolders(ids));
  }
  private async restoreSharedFolders(ids: ProjectIds): Promise<void> {
    // WHY wrapped: a failed sweep (an unreadable list, a disk error) must never skip registering the shared folders below
    try { await this.#fetcher?.sweep(); } catch (cause) { reportFailure({ what: 'clean up or continue project copies after a restart', cause, where: 'mesh.service' }); }
    // WHY only now: a look before the sweep could take a half-placed copy for someone else's folder and make another beside it
    this.#superProjects?.start();
    // WHY caught: an unreadable list is left exactly as it is, and the step below still marks the projects it named
    for (const [id, folder] of await ids.all().catch((cause) => { reportFailure({ what: 'read the list of projects this device syncs', cause, where: 'mesh.service' }); return [] as Array<[string, string]>; })) {
      if (!(await projectFolderIsHere(folder))) { await this.noteAbsent(id, folder); continue; }
      // WHY: a folder at the remembered place that is not this project's (no mark of ours, or another project's) is never written into or adopted at a restart
      { const ident = await meshFolderIdentity(folder, id); if (ident !== 'ok') { await this.noteAbsent(id, folder, ident === 'none' ? 'history-gone' : 'other'); continue; } }
      // WHY a stop already known is carried out here, with its record: refused by registerProject instead, a switch-on arriving a moment later found no record to take up
      // (in turn with every other look at the stops: two at once would both set the history aside)
      const stop = this.#reconciling.then(async () => (await this.stoppedById(id)) && (await this.stopHere(folder), true));
      this.#reconciling = stop.then(() => undefined, () => undefined /* benign: the caller gets the failure from `stop` */);
      if (await stop) continue;
      // WHY through registerProject (idempotent, one at a time per folder): a request that shares the same folder while this runs gets the same project, never a second one
      await this.registerProject({ id: `project:${id}`, kind: 'project', root: folder }, id).catch((cause) => { this.#unsynced.set(id, folder); this.#tellAttention(); reportFailure({ what: 'share a project folder again after a restart (it stays shared; the next start tries again)', cause, where: 'mesh.service' }); });
    }
    // WHY caught apart: an unreadable project list must not stop the copies below from being swept
    try { await this.reconcileSyncedProjects(); } catch (cause) { reportFailure({ what: 'carry the synced projects over to device sync (the next start tries again)', cause, where: 'mesh.service' }); }
    // WHY after the folders are registered: kept copies are looked for in the shared projects; expired ones go now, the rest get their expiry timer
    await this.#fetchHolder?.sweepHeld([...this.#sharedProjects.values()]);
  }
  /** Registered projects whose folder is not there (renamed away, unplugged, deleted) at start or while running: reported once, kept registered, looked at again every minute and at every connect/hello. */
  readonly #absent = new Map<string, { folder: string; told: string; at?: number }>();
  #absentTimer: { cancel(): void } | null = null;
  private async noteAbsent(id: string, folder: string, because?: 'missing' | 'unreadable' | 'empty' | 'other' | 'history-gone'): Promise<void> {
    const why = because ?? await fs.promises.stat(folder).then((st) => (st.isDirectory() ? 'unreadable' : 'missing'), (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'missing' : 'unreadable') /* benign: the answer IS the reason */);
    if (!this.#absent.has(id)) reportFailure({ what: 'sync a project (its folder is not here; it stays registered and is looked for again every minute)', cause: new Error(`project-root-gone:${why}`), where: 'mesh.files', scope: id });
    { const prev = this.#absent.get(id); this.#absent.set(id, { folder, told: why, at: prev?.told === why ? prev.at : this.now() }); this.#tellAttention(); }
    this.heldAt(folder)?.project.noteAttention(`project-root-gone:${why}`); this.armAbsent();
  }
  private armAbsent(): void {
    // WHY also while projects are running (fifth live run, R7a): a renamed-away root of a RUNNING project gave no file event and no peer traffic for 4.5 minutes, so nothing looked; one cheap look per project each minute does not depend on either
    if (this.#absentTimer || (this.#absent.size === 0 && this.#sharedProjects.size === 0) || this.#stopped) return;
    // WHY re-armed in `finally` (review S5): a look that threw used to end the loop for good
    this.#absentTimer = this.#clock.setTimeout(() => {
      this.#absentTimer = null;
      void this.recheckAbsent().catch((cause) => reportFailure({ what: 'look again for a project folder that was not here', cause, where: 'mesh.files' })).finally(() => this.armAbsent());
    }, 60_000);
  }
  #absentRun: Promise<void> | null = null;
  /** `p`, or `dflt` when it has not answered in `ms` (a dead network share or a removable drive can hang a folder look for ever). */
  private async within<T>(p: Promise<T>, ms: number, dflt: T): Promise<T> {
    let t: { cancel(): void } | undefined;
    const late = new Promise<T>((res) => { t = this.#clock.setTimeout(() => res(dflt), ms); });
    try { return await Promise.race([p, late]); } finally { t?.cancel(); }
  }
  /** What a look at one project's folder finds: 'ok', or why not. `unreadable` also when the look did not answer in time: a folder that cannot be asked is never "gone" or "empty". */
  private async lookAt(id: string, folder: string): Promise<'ok' | 'missing' | 'unreadable' | 'other' | 'history-gone'> {
    return this.within((async () => {
      if (!(await projectFolderIsHere(folder))) return 'missing' as const;
      const ident = await meshFolderIdentity(folder, id);
      return ident === 'ok' ? 'ok' as const : ident === 'none' ? 'history-gone' as const : 'other' as const;
    })(), 10_000, 'unreadable' as const);
  }
  /** One look at every running project, and at the ones that were told as absent. Never two at once (a second caller gets the run in progress, so nothing is reported twice). */
  recheckAbsent(): Promise<void> {
    if (this.#absentRun) return this.#absentRun;
    const run = this.recheckAbsentOnce().finally(() => { this.#absentRun = null; });
    this.#absentRun = run; return run;
  }
  /** A registered project whose folder is back (the same one: mesh's marker and history, naming this project) is picked up again; a different folder at that path is never adopted and is said so, once. */
  private async recheckAbsentOnce(): Promise<void> {
    // running projects first: one look each (all at once); a root that is gone or is not this project's is noted (said once) and stays registered
    // WHY here too: a prepared copy of a project is let go within a minute of the asking device having it (see FetchHolder.sweepHeld)
    // WHY not awaited (review S8): one busy project's queue must not hold up the absent-folder check for all the others
    void this.#fetchHolder?.sweepHeld([...this.#sharedProjects.values()]).catch((cause) => reportFailure({ what: 'let go of prepared project copies that are no longer wanted', cause, where: 'mesh.files' }));
    const running = [...this.#sharedProjects.values()].filter((h) => !this.#absent.has(h.id));
    const seen = await Promise.all(running.map(async (h) => ({ h, r: await this.lookAt(h.id, h.folder) })));
    for (const { h, r } of seen) if (r !== 'ok') await this.noteAbsent(h.id, h.folder, r === 'missing' ? undefined : r);
    for (const [id, a] of [...this.#absent]) {
      const r = await this.lookAt(id, a.folder);
      if (r === 'missing' || r === 'unreadable') continue;
      // WHY: a folder that was told as empty or unreadable is back only when it has files / can be read again (else it would be "found" and reported again every minute)
      if (a.told === 'empty' || a.told === 'unreadable') {
        const names = await this.within(fs.promises.readdir(a.folder).catch(() => null /* benign: still unreadable */), 10_000, null);
        if (!names || (a.told === 'empty' && names.every((n) => n === '.youcoded'))) continue;
      }
      if (r === 'ok') {
        this.#absent.delete(id); this.heldAt(a.folder)?.project.clearAttention('project-root-gone'); this.#tellAttention();
        // WHY a nudge: a project that stayed registered is picked up by a round now, not at the next safety poll
        this.#projectWatchers.get(this.foldKey(path.resolve(a.folder)))?.nudge();
        await this.registerProject({ id: `project:${id}`, kind: 'project', root: a.folder }, id).catch((cause) => { this.#absent.set(id, a); reportFailure({ what: 'share a project folder again after it came back', cause, where: 'mesh.files' }); });
      } else if (a.told !== r) {
        this.#absent.set(id, { ...a, told: r, at: this.now() }); this.#tellAttention(); this.heldAt(a.folder)?.project.clearAttention('project-root-gone'); this.heldAt(a.folder)?.project.noteAttention(`project-root-gone:${r}`);
        reportFailure({ what: 'sync a project (a different folder is at its place now; it is never taken over)', cause: new Error(`project-root-gone:${r}`), where: 'mesh.files', scope: id });
      }
    }
  }
  /** Before a person's copy: a project whose folder is gone lets go of its running registration, which would otherwise hold its own old place against the copy. It stays on record, and is taken up again if the folder returns. */
  private async releaseGone(): Promise<void> {
    await this.recheckAbsent();
    for (const a of [...this.#absent.values()]) if (a.told === 'missing' && this.heldAt(a.folder)) await this.unshareFolder(a.folder);
  }
  private foldsNames(): boolean { return process.platform === 'win32' || process.platform === 'darwin'; }
  private foldKey(p: string): string { return this.foldsNames() ? p.toLowerCase() : p; }
  /** The shared project at this REAL folder (compared the way this disk compares names), or null. */
  /** The shared project a folder is, or is inside. */
  private heldContaining(real: string): HeldProject | null {
    let best: HeldProject | null = null;
    for (const h of this.#listedProjects()) if (placeInside(h.folder, real) !== null && (!best || h.folder.length > best.folder.length)) best = h;
    return best ?? this.heldAt(real);
  }
  private heldAt(real: string): HeldProject | null { const k = this.foldKey(path.resolve(real)); for (const h of this.#sharedProjects.values()) if (this.foldKey(h.folder) === k) return h; return null; }
  /**
   * Carry the personal Pages folder between this person's devices as one more shared folder with a fixed id (the same on every device), through the project-files carrier: it merges files, keeps history, and makes a "(from device, date)" copy for
   * two edits of one file. Safe to call at every start (a folder already carried is returned as it is). The folder is made if it is not there. Two things are kept out of the carrier on purpose: `.pins` (which pages THIS device has pinned: per device, never
   * shared; a `.gitignore` inside the folder says so) and the history folder itself. Returns false when project files are not running here (the caller tries again at the next start).
   */
  async syncPersonalPages(folder: string): Promise<boolean> {
    if (!this.#files || !this.#link) return false;
    await fs.promises.mkdir(folder, { recursive: true });
    // WHY a .gitignore and not a rule in the carrier: the staging step already honours a folder's own .gitignore, and a person who reads the folder sees why `.pins` does not travel. Written only when there is none (never over the person's own).
    // WHY the older sync is checked first and is NOT a failure (2026-12-19, review): while the older two-way sync still manages Personal (the switch-over has not finished) the folder cannot be shared by both, and registering throws. That is an expected state, not an error, and
    // it would have been reported at every start. The Pages folder simply waits; the start after the switch-over (when the older sync is push-only) registers it.
    if (await this.oldSyncClaims(folder)) { this.o.log('pages-wait-older-sync', {}); return false; }
    const gi = path.join(folder, '.gitignore');
    const line = '.pins/';
    const have = await fs.promises.readFile(gi, 'utf8').catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
    if (have === null) await fs.promises.writeFile(gi, `# This device's pinned pages stay on this device.\n${line}\n`, { flag: 'wx' }).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e; });
    // WHY appended when the person's own .gitignore lacks it (2026-12-19, review): their file stays theirs (nothing else is touched), but this device's pins must never be sent to the others
    else if (!have.split(/\r?\n/).some((l) => /^\/?\.pins\/?$/.test(l.trim()))) await fs.promises.appendFile(gi, `${have === '' || have.endsWith('\n') ? '' : '\n'}# This device's pinned pages stay on this device.\n${line}\n`);
    await this.registerProject({ id: `project:${PERSONAL_PAGES_ID}`, kind: 'project', root: folder }, PERSONAL_PAGES_ID, { seedRoot: true });
    return true;
  }
  /**
   * Carry the person's own files in ~/YouCoded/Personal between their devices, as Pages are. The app's folders there stay out (personal-folders.ts). Safe to call
   * at every start. False when project files are not running here, or the older two-way sync still owns the folder (the next start tries again).
   */
  async syncPersonalFiles(folder: string): Promise<boolean> {
    if (!this.#files || !this.#link) return false;
    await fs.promises.mkdir(folder, { recursive: true });
    if (await this.oldSyncClaims(folder)) { this.o.log('personal-wait-older-sync', {}); return false; }
    await this.registerProject({ id: `project:${PERSONAL_FILES_ID}`, kind: 'project', root: folder }, PERSONAL_FILES_ID);
    return true;
  }
  /** Turn project sharing on for one folder of THIS device (a project this device chose to hold; nothing is downloaded otherwise). Returns the project to drive rounds with `pump()`. Throws when project files are not running.
   *  Registering a folder again returns the project it already has (WHY: the startup restore and a request can arrive together; two registrations of one folder would be two competing histories). */
  async registerProject(space: SyncSpace, projectId: string, opt: { watch?: boolean; seedRoot?: boolean; chosen?: boolean } = {}): Promise<MeshProject> {
    if (!this.#files || !this.#link) throw new Error('project files are not running (needs the replicator, project files not switched off, and a set)');
    // WHY the real folder: a link or a different spelling of the same folder must be one project, and the history is written where the folder REALLY is
    const real = await realOrResolved(space.root); const key = this.foldKey(real);
    const have = this.heldAt(real); if (have) { if (opt.watch !== false) this.startWatcher(real); return have.project; }
    const flying = this.#registering.get(key); if (flying) return flying;
    const run = this.registerNew({ ...space, root: real }, projectId, opt.watch !== false, opt.seedRoot === true, opt.chosen === true).finally(() => { if (this.#registering.get(key) === run) this.#registering.delete(key); });
    this.#registering.set(key, run);
    return run;
  }
  private async registerNew(space: SyncSpace, projectId: string, watch: boolean, seedRoot = false, chosen = false): Promise<MeshProject> {
    const files = this.#files; const link = this.#link;
    if (!files || !link) throw new Error('project files are not running (needs the replicator, project files not switched off, and a set)');
    // WHY: a project removed here, or stopped by its id, is shared again only when a person on this device asks for it. A stop by NAME is left to the lists (a renamed folder is switched on again); another
    // device's request is refused for any stop before it gets here (unsharedOfChat)
    const stop = await this.readStop(projectId);
    if (!chosen && (stop?.removed || (await this.stoppedById(projectId)))) throw new Error('project-stopped-here');
    // WHY first of all: the older sync keeps its history in the same hidden place; a folder it manages (or one inside or above such a folder) is never shared by both
    if (await this.oldSyncClaims(space.root)) throw new Error('This folder is already kept in sync by the older sync; project files cannot share it as well.');
    // WHY the identity checked again here: the folder was looked at a moment ago (the sharing check); a folder replaced by a link or by another folder since must not be registered
    await this.assertSameFolder(space.root);
    // WHY (M1): a mark that names ANOTHER project is never written over and never shared under this id; it is refused here by name rather than failing every later round
    { const m = await readMeshMarkerId(space.root); if (m && m !== projectId) throw new Error('duplicate-of-shared-project'); }
    // WHY first: the project may be a git repository of its own; this app's hidden folder must not show up as new files in it
    await ensureYoucodedExcluded(space.root, (n) => this.o.log('files', { note: n.slice(0, 80) }));
    // WHY before anything is shared, and a failure stops it: nothing may sync on a device without being on its project list
    if (!INTERNAL_PROJECT_IDS.has(projectId)) {
      const undo = await this.o.listProject?.(space.root); if (undo) this.#unlist.set(this.foldKey(space.root), undo);
      setMeshStopped(space.root, false);
    }
    this.#sharedFolders.add(space.root); setMeshRoot(space.root, true);
    const p = files.register(space, { projectId, extra: { onAttention: () => { this.#tellAttention(); this.lookAtProjects(); }, oldSyncTwoWay: async () => (await (this.o.oldSyncTwoWay?.() ?? true)), windowsPeer: () => this.#otherProjects?.anyHas(projectId, this.roster.activeDevices().filter((d) => d.platform === 'win32' && toHex(d.deviceId) !== toHex(this.id.deviceId)).map((d) => toHex(d.deviceId))) ?? false, ...(seedRoot ? { seedRoot: true } : {}) } });
    link.follow(`project:${projectId}`);
    try {
      await p.init();
      // WHY: a first pairing restarts project files while this may still be starting. Remembered, it looked shared but belonged to the closed connection, and the folder never synced until the app was restarted
      if (this.#files !== files) throw new Error('project files restarted while this folder was being shared');
      // WHY remembered by folder: the answering side finds a chat's project from the folder the chat records (fetch.ts HolderPort)
      this.#sharedProjects.set(path.resolve(space.root), { id: projectId, project: p, folder: path.resolve(space.root), name: path.basename(space.root) });
      if (this.#unsynced.delete(projectId)) this.#tellAttention();
      this.lookAtProjects();
      if (!INTERNAL_PROJECT_IDS.has(projectId)) this.#clock.setTimeout(() => { if (!this.#stopped) this.nameChatProjectsSoon(); }, 2_000);   // after the list names it (keep)
      await p.hello(); this.armAbsent();
      // WHY one tidy a few seconds after a project starts (live run 7: an older project sat at 2.7 times its size for 25 minutes): the shrink otherwise waits for a round that has something to do
      this.#clock.setTimeout(() => { if (this.#stopped) return; void p.tidyNow().catch((cause) => reportFailure({ what: 'tidy a project\'s hidden history after it started', cause, where: 'mesh.files', scope: projectId })); }, 5_000);
      // WHY here: a round runs only when something starts it. Without this a local save waited for the OTHER device to send something first (the live test saw edits arrive minutes late, and only after a restart).
      // It also covers a restart and a freshly copied project: both come through here.
      if (watch) this.startWatcher(space.root);
      this.#absent.delete(projectId);   // wherever it is now, it is no longer missing
      if (stop) { await fs.promises.rm(this.stopRecord(projectId), { force: true }); if (stop.folder) setMeshStopped(stop.folder, false); }
    } catch (e) {
      // WHY undone: a project that failed to start must not stay half-registered (a later attempt would find it "shared" and a restart would take it up again)
      // (after a restart there is nothing of this attempt left to undo, and the folder may already be shared again)
      if (this.#files === files) await this.unshareFolder(space.root, space).catch((cause) => reportFailure({ what: 'undo a project sharing that failed to start', cause, where: 'mesh.service' }));
      throw e;
    }
    return p;
  }
  /** Re-setup of a registered project whose hidden history was lost (it is listed with the reason `history-gone`). Called only when the person asks (a button), never by itself: a folder with no
   *  mark cannot be told from a stranger's folder. Builds a new local history from the files that are there and joins the other devices with NO common base: files only here are added there, files only
   *  there arrive here, a file on both with different bytes is kept as both versions (the usual conflict names), identical files stay identical. Nothing is ever deleted or overwritten on any device
   *  (a file another device deleted while this one was gone, and that is still here, comes back there). Answers `{ok:true}` or `{ok:false, reason}`; reasons are a closed list:
   *  'unknown-project' (not registered), 'not-needed' (the history is fine), 'folder-not-here' (missing or unreadable at the registered place), 'folder-is-another-project' (a different project's mark is there),
   *  'not-running' (project files are off), 'failed'. */
  async resetupProject(id: string): Promise<{ ok: true }> {
    const r = await this.resetupResult(id);
    // WHY it throws: the screen layer turns any throw into its one general message; the closed reason is in the error text for the log only
    if (!r.ok) throw new Error(`resetup-refused:${r.reason}`);
    return { ok: true };
  }
  /** The one way two histories that share nothing are combined (set up again, and "same project"): register, then join with no common base. */
  private async joinExisting(id: string, folder: string): Promise<{ done(): Promise<boolean>; leave(): Promise<void> }> {
    // the mark is written by the project's own start (for THIS id only; a mark naming another project is refused there)
    // WHY the old running copy is dropped first: its picture of a lost history (caches, open files) must not be reused; the new start builds a fresh one from the files
    if (this.heldAt(await realOrResolved(folder))) await this.unshareFolder(folder);
    // WHY no watcher yet: the project must be told to join unrelated histories before any round can run and refuse a peer's tip as unrelated
    const p = await this.registerProject({ id: `project:${id}`, kind: 'project', root: folder }, id, { watch: false, chosen: true });
    await p.rejoinWithoutBase();
    // WHY asked now (live run 7: the join took minutes): say hello and ask each device for its history, so the exchange starts at once instead of at the next timer
    await p.hello(); await p.askPeersNow();
    this.startWatcher(folder);
    this.#projectWatchers.get(this.foldKey(path.resolve(folder)))?.nudge();
    return { done: () => p.hasJoined(), leave: () => this.unshareFolder(folder) };
  }
  private async resetupResult(id: string): Promise<ResetupResult> {
    const ids = this.#projectIds;
    if (!ids || !this.#files) return { ok: false, reason: 'not-running' };
    const folder = (await ids.all()).find(([i]) => i === id)?.[1] ?? [...this.#sharedProjects.values()].find((h) => h.id === id)?.folder;
    if (!folder) return { ok: false, reason: 'unknown-project' };
    const flying = this.#resetups.get(id); if (flying) return flying;
    const run = (async () => {
      const r = await this.lookAt(id, folder);
      if (r === 'missing' || r === 'unreadable') return { ok: false as const, reason: 'folder-not-here' as const };
      if (r === 'other') return { ok: false as const, reason: 'folder-is-another-project' as const };
      const running = r === 'ok' ? this.heldAt(await realOrResolved(folder))?.project : undefined;
      // WHY a healthy folder can still need this: its history and another device's share nothing, and the person has answered "same project"
      if (r === 'ok' && !(running && (await running.hasDiverged()))) return { ok: false as const, reason: 'not-needed' as const };
      try {
        await this.joinExisting(id, folder);
        this.#absent.delete(id); this.heldAt(await realOrResolved(folder))?.project.clearAttention('project-root-gone'); this.#tellAttention();
        return { ok: true as const };
      } catch (cause) {
        reportFailure({ what: 'set a project up again after its history was lost', cause, where: 'mesh.service', scope: id });
        return { ok: false as const, reason: 'failed' as const };
      }
    })().finally(() => { this.#resetups.delete(id); });
    this.#resetups.set(id, run);
    return run;
  }
  readonly #resetups = new Map<string, Promise<ResetupResult>>();
  readonly #attentionCbs = new Set<() => void>(); #attentionQueued = false;
  /** Run `cb` whenever any project's list of things needing a person changes (an entry appears or clears, a project goes absent or comes back). Returns the way to stop. Calls are batched: many changes in one moment are one call. */
  onProjectAttention(cb: () => void): () => void { this.#attentionCbs.add(cb); return () => { this.#attentionCbs.delete(cb); }; }
  #tellAttention(): void {
    if (this.#attentionQueued || this.#attentionCbs.size === 0) return;
    this.#attentionQueued = true;
    queueMicrotask(() => { this.#attentionQueued = false; for (const cb of [...this.#attentionCbs]) { try { cb(); } catch (cause) { reportFailure({ what: 'tell a screen that the sync problems changed', cause, where: 'mesh.service' }); } } });
  }
  /** Removed files held in each registered project's holding place (files/held.ts), for "Restore deleted files". Projects whose folder is not here are left out. */
  async heldFiles(): Promise<Array<{ project: string; name: string; folder: string; files: import('./files/held').HeldFile[] }>> {
    const ids = this.#projectIds; if (!ids) return [];
    const known = new Map<string, string>(await ids.all()); for (const h of this.#listedProjects()) if (!known.has(h.id)) known.set(h.id, h.folder);
    const { listHeld } = await import('./files/held'); const out = [];
    for (const [id, folder] of known) { const files = await listHeld(folder); if (files.length > 0) out.push({ project: id, name: path.basename(folder) || folder, folder, files }); }
    return out;
  }
  /** Put held files back (ids from `heldFiles`: `<project>|<file id>`). Never overwrites: see files/held.ts. */
  async restoreHeldFiles(ids: string[]): Promise<{ restored: Array<{ id: string; path: string; keptAs: string }>; failed: string[] }> {
    const projects = await this.#projectIds?.all(); const known = new Map<string, string>(projects ?? []); for (const h of this.#listedProjects()) if (!known.has(h.id)) known.set(h.id, h.folder);
    const byProject = new Map<string, string[]>(); const failed: string[] = [];
    for (const id of ids) { const bar = id.indexOf('|'); const p = bar > 0 ? id.slice(0, bar) : ''; if (!known.has(p)) { failed.push(id); continue; } byProject.set(p, [...(byProject.get(p) ?? []), id.slice(bar + 1)]); }
    const { restoreHeld } = await import('./files/held'); const restored: Array<{ id: string; path: string; keptAs: string }> = [];
    for (const [p, list] of byProject) { const r = await restoreHeld(known.get(p) as string, list, { deviceName: this.o.deviceName }); for (const x of r.restored) restored.push({ ...x, id: `${p}|${x.id}` }); for (const f of r.failed) failed.push(`${p}|${f}`); }
    return { restored, failed };
  }
  /** For every registered project (running or absent): the chats that belong to it, from this device's list of chats. `chatIds` are the chats; `recorded` are the folder names the chats themselves carry (what ANOTHER device calls the project's folder),
   *  so a screen can tie a chat row from another device to the local project either way. Chats that were deleted are left out. */
  async projectChats(): Promise<Array<{ id: string; folder: string; chatIds: string[]; recorded: string[] }>> {
    const ids = this.#projectIds; if (!ids) return [];
    const known = new Map<string, string>(await ids.all()); for (const h of this.#listedProjects()) if (!known.has(h.id)) known.set(h.id, h.folder);
    const rows = (await this.chats()).filter((r) => !r.deleted && r.project);
    // WHY each distinct project string is looked up once (review S5): many chats share one project, and this runs on every attention change; every lookup touches the disk
    const keyOf = new Map<string, Promise<string>>();
    const keyFor = (project: string): Promise<string> => { let k = keyOf.get(project); if (!k) { k = (async () => this.foldKey(path.resolve(await realOrResolved(await ids.resolve(project)).catch(() => path.resolve(project) /* benign: an unresolvable name is compared as written */)))) (); keyOf.set(project, k); } return k; };
    const resolved = await Promise.all(rows.map(async (r) => ({ r, key: await keyFor(r.project!) })));
    const out: Array<{ id: string; folder: string; chatIds: string[]; recorded: string[] }> = [];
    for (const [id, folder] of known) {
      const key = this.foldKey(path.resolve(await realOrResolved(folder).catch(() => path.resolve(folder) /* benign: an absent folder is compared as registered */)));
      const mine = resolved.filter((x) => x.key === key || x.key.startsWith(key + path.sep)).map((x) => x.r);
      out.push({ id, folder, chatIds: mine.map((r) => r.chatId), recorded: [...new Set(mine.map((r) => r.project!))] });
    }
    return out;
  }
  /** What needs a person, for EVERY registered project, running or absent (folder renamed away, history lost ...). Reason codes are a closed list: file-over-limit, project-root-gone:<missing|unreadable|empty|other|history-gone>,
   *  update-never-arrived (with `device`, not `path`), transfer-stopped, large-deletion, file-kept-changing, trash-failed, history-rebuilt, repair-postponed. Memory only; a restart starts empty and the next look refills what still applies. */
  async projectAttention(): Promise<Array<{ id: string; folder: string; attention: Array<{ reason: string; path?: string; device?: string; to?: string; at: number }> }>> {
    const ids = this.#projectIds; if (!ids) return [];
    // WHY the running ones too: a project registered by a path that does not record an id (a test, an old start) is still a registered project
    const known = new Map<string, string>(await ids.all().catch(() => [] as Array<[string, string]>) /* benign: reported at start; the projects it named are in #unsynced */); for (const h of this.#listedProjects()) if (!known.has(h.id)) known.set(h.id, h.folder);
    for (const [id, folder] of this.#unsynced) if (!known.has(id)) known.set(id, folder);
    const out: Array<{ id: string; folder: string; attention: Array<{ reason: string; path?: string; device?: string; to?: string; at: number }> }> = [];
    for (const [id, folder] of known) {
      const list = new Map<string, { reason: string; path?: string; device?: string; to?: string; at: number }>();
      const running = this.#listedProjects().find((h) => h.id === id);
      if (running) for (const a of running.project.attentionNow()) list.set(`${a.reason}|${a.path ?? a.device ?? ''}`, a);
      // WHY only while it is not running: a hand copy of its folder is refused under the same id, and the original is fine
      if (this.#unsynced.has(id) && !running) list.set('not-started|', { reason: 'not-started', at: this.now() });   // the screens' general sentence
      const a = this.#absent.get(id);
      if (a) list.set(`project-root-gone:${a.told}|`, { reason: `project-root-gone:${a.told}`, at: a.at ?? this.now() });
      out.push({ id, folder: running?.folder ?? folder, attention: [...list.values()] });
    }
    return out;
  }
  /** Undo `registerProject` completely for one folder: no longer registered, no longer followed, not in the shared lists. (The hidden history already written stays: it is the person's files' record and is reused on a new try.) */
  async unshareFolder(folder: string, space?: SyncSpace): Promise<void> {
    const real = await realOrResolved(folder);
    const held = this.heldAt(real);
    this.#sharedProjects.delete(held?.folder ?? path.resolve(real));
    this.#sharedFolders.delete(real); this.#sharedFolders.delete(folder); setMeshRoot(real, false);
    const w = this.#projectWatchers.get(this.foldKey(real)); this.#projectWatchers.delete(this.foldKey(real)); await w?.stop();
    const sp: SyncSpace | undefined = space ?? (held ? { id: `project:${held.id}`, kind: 'project', root: held.folder } : undefined);
    // WHY the gathering of packs is waited for before the project is let go (review): it rewrites the history's own store, and what follows may delete the hidden folder
    await held?.project.storeIdle();
    if (sp) { this.#files?.unregister(sp); await this.#link?.unfollow(sp.id); }
    this.lookAtProjects();
  }
  /** Start the folder watcher of a shared folder (once). */
  private startWatcher(folder: string): void {
    const real = path.resolve(folder); const held = this.heldAt(real); const key = this.foldKey(held?.folder ?? real);
    if (!held || this.#projectWatchers.has(key)) return;
    // WHY the app's folders are not watched in the Personal share: chats are written there all the time and none of it travels
    if (held.id === PERSONAL_FILES_ID) for (const d of UNWATCHED_PERSONAL) held.project.unwatched.add(d);
    const w = ProjectWatcher.start({ ignoredDirs: held.project.unwatched, root: held.folder, pump: () => held.project.pump(), failingChanged: () => this.onFailingSaves?.(), rootGone: (why) => { void this.noteAbsent(held.id, held.folder, why); }, log: (n) => this.o.log('files', { note: n.slice(0, 80) }), ...this.o.projectWatch });
    // WHY: files still being written are kept out of the next commit (a half-written file must never be sent as the final one)
    held.project.setUnsettled(() => w.unsettled());
    this.#projectWatchers.set(key, w);
  }
  /** Set by the app: told when a project starts or stops failing to save. */
  onFailingSaves: (() => void) | null = null;
  /** Shared project folders whose saves keep failing here. */
  failingProjects(): Array<{ folder: string; why: string }> { return [...this.#projectWatchers.values()].filter((w) => w.keepsFailing).map((w) => ({ folder: w.root, why: w.why })); }
  /** Tell the screens to read the project chips again when what they say has changed (shared, stopped or waiting). No event says so otherwise: not a device going off, nor a project taken up after a restart. */
  lookAtProjects(): void {
    if (!this.onFailingSaves) return;   // nobody to tell yet: the first call after there is tells them
    const now = JSON.stringify([[...this.#sharedProjects.keys()].sort(), [...meshStoppedPaths()].sort(), this.waitingProjects()]);
    if (now !== this.#shown) { this.#shown = now; this.onFailingSaves(); }
  }
  #shown = '';
  /** Projects whose join is up to a device that is off (no question while it is: nothing could answer it). */
  waitingProjects(): Array<{ folder: string; device: string }> {
    const who = this.whoIsOn();
    if (who === 'starting') return [];
    const knows = who === 'known';
    // WHY an empty name: with no answer about who is on, or with that device on the same wifi, nothing may call it off. The screens then say only "Waiting".
    const named = (d: string): string => (!knows || this.#direct?.peerIds().includes(d) ? '' : this.roster.activeDevices().find((x) => toHex(x.deviceId) === d)?.name ?? 'another device');
    return [...this.#sharedProjects.values()].flatMap((h) => h.project.waitingForOff().slice(0, 1).map((d) => ({ folder: h.folder, device: named(d) })));
  }
  /** Only 'known' lets another device be called off: 'starting' is the first moments while the relay has not answered, 'unknown' is after them. */
  whoIsOn(): 'known' | 'starting' | 'unknown' {
    const c = this.#base;
    if (c && (c.heard?.() ?? c.connected)) return 'known';
    return this.now() - this.#startedAt < SETTLE_MS ? 'starting' : 'unknown';
  }
  #startedAt = 0;
  async retryProject(folder: string): Promise<void> { await this.#projectWatchers.get(this.foldKey(path.resolve(folder)))?.retryNow(); }
  /** Is a folder watched for local saves right now? */
  isWatching(folder: string): boolean { return this.#projectWatchers.has(this.foldKey(path.resolve(folder))); }
  /** A round soon in every shared project (the relay connected again: a network came back or the computer woke). */
  private nudgeProjectWatchers(): void { for (const w of this.#projectWatchers.values()) w.nudge(); if (this.#absent.size) void this.recheckAbsent().catch((cause) => reportFailure({ what: 'look again for a project folder that was not here', cause, where: 'mesh.files' })); }

  private async existingHidden(real: string): Promise<{ sync: boolean; remote: boolean; files: boolean }> {
    const has = (n: string): Promise<boolean> => fs.promises.lstat(path.join(real, '.youcoded', n)).then(() => true, () => false /* benign: not there */);
    return { sync: await has('sync.git'), remote: await has('mesh-remote.git'), files: await has('mesh-files') };
  }
  /** Take out what a request made when it is undone: only mesh's own three parts, and only when the history did not exist before the request. Never anything else in `.youcoded` (comments, notes ...). */
  private async removeMadeByRequest(folder: string): Promise<void> {
    const real = await realOrResolved(folder); const k = this.foldKey(real);
    const before = this.#madeByRequest.get(k); this.#madeByRequest.delete(k);
    if (!before || before.sync) return;
    const dir = path.join(real, '.youcoded');
    for (const [name, existed] of [['sync.git', before.sync], ['mesh-remote.git', before.remote], ['mesh-files', before.files]] as const) {
      if (!existed) await fs.promises.rm(path.join(dir, name), { recursive: true, force: true }).catch((cause) => reportFailure({ what: 'remove the hidden history of a project sharing that did not start', cause, where: 'mesh.service' }));
    }
    // the hidden folder itself only when nothing else is in it (a plain rmdir refuses otherwise)
    await fs.promises.rmdir(dir).catch(() => { /* benign: it holds other things (or is gone), so it stays */ });
  }
  /** Does the older sync claim this folder: equal to, inside or above a folder it manages, or a hidden history with an `origin` remote (its mark)? */
  private async oldSyncClaims(real: string): Promise<boolean> {
    // WHY first: only genuinely running two-way sync owns a folder (a fresh install lists every project folder but syncs none; after the switch the old engine is a push-only backup that writes no files)
    if (!(await (this.o.oldSyncTwoWay?.() ?? true))) return false;
    const k = this.foldKey(path.resolve(real)); const sep = path.sep;
    const within = (a: string, b: string): boolean => a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
    for (const r of (await this.o.syncSpacesRoots?.()) ?? []) {
      const rk = this.foldKey(await realOrResolved(r).catch(() => path.resolve(r)));
      if (within(k, rk) || within(rk, k)) return true;
    }
    return hasOriginRemote(real);
  }
  private async assertSameFolder(root: string): Promise<void> {
    const st = await fs.promises.lstat(root).catch(() => null /* benign: gone means the check below refuses */);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new Error('the folder changed before it was shared');
    const was = this.#verified.get(this.foldKey(root));
    if (was && was.ino !== 0 && (was.dev !== st.dev || was.ino !== st.ino)) throw new Error('the folder was replaced before it was shared');
  }
  /** Share a folder of THIS device with the other devices: it keeps one project id for good (project-ids.ts) and is registered again at every start. Returns the project. */
  /** The id the folder's own mark names and what to do with it (M1): `{id}` = keep that id (not registered anywhere, here already, or its old folder is gone: moved); `{duplicate}` = another existing folder is registered under it with the same mark (a COPY of a shared folder, never shared under the same id); null = no id in the mark. */
  private async markedIdFor(real: string, ids: ProjectIds): Promise<{ id: string } | { duplicate: true } | null> {
    const id = await readMeshMarkerId(real); if (!id) return null;
    const at = await ids.folderOf(id);
    if (!at || path.resolve(at) === path.resolve(real)) return { id };
    if ((await projectFolderIsHere(at)) && (await meshFolderIdentity(at, id)) === 'ok') return { duplicate: true };
    return { id };
  }
  /** The one listed folder that carries this project's mark (null: none, or more than one). */
  private async markedFolder(project: string): Promise<string | null> {
    const found = new Map<string, string>();   // keyed by the real folder: one folder listed under two spellings is one
    for (const f of this.o.listedFolders?.() ?? []) if (await readMeshMarkerId(f) === project) found.set(await realOrResolved(f), path.resolve(f));
    return found.size === 1 ? [...found.values()][0] : null;
  }
  /** Make the registry say `id` lives at `folder`: adopt when it is new, move when its old folder is gone. A shared old place is let go of (its hidden history stays). */
  private async claimId(ids: ProjectIds, id: string, folder: string): Promise<void> {
    const at = await ids.folderOf(id);
    if (at && path.resolve(at) !== path.resolve(folder)) {
      if ((await projectFolderIsHere(at)) && (await meshFolderIdentity(at, id)) === 'ok') throw new Error('duplicate-of-shared-project');
      if (this.heldAt(at)) await this.unshareFolder(at);
      await ids.move(id, folder); return;
    }
    // a stale id minted for this folder (never used) is dropped, so the folder has exactly one id: the mark's
    // WHY one write (`move`): forgetting and then adopting leaves the folder off the list if the app stops between the two
    await ids.move(id, folder);
  }
  /** Make what this device shares match what its screens list as synced (design 2.9). Nothing while the older two-way sync still runs, or before project files run. Safe to call at any time. */
  reconcileSyncedProjects(): Promise<void> {
    // WHY one at a time: two at once could read the list before a stop and clear the record of that stop after it
    const run = this.#reconciling.then(() => this.reconcileNow());
    this.#reconciling = run.catch(() => undefined); // benign: the caller gets the failure from `run`
    return run;
  }
  #reconciling: Promise<void> = Promise.resolve();
  /** Stop keeping a folder outside YouCoded Projects in step. `everywhere` (the Stop syncing button) records it under the project's shared id, so every device that has the project stops; Remove stops this device only.
   *  WHY not the name, as for YouCoded's own projects: an outside folder can share its name with one of those, and a stop by name is for good. */
  async stopFolder(folder: string, everywhere: boolean, tokens: string[] = []): Promise<boolean> {
    if (!this.#projectIds) return false;
    const real = await realOrResolved(folder);
    const id = (await this.#projectIds.lookup(real)) ?? this.heldAt(real)?.id;
    if (id === undefined || INTERNAL_PROJECT_IDS.has(id)) return false;
    if (everywhere && (tokens.length || !liveStops(await this.settingsOf(stopKey(id))).some((t) => !t.startsWith(UNDO)))) await this.setSetting(stopKey(id), 'stops', (tokens.length ? tokens : [randomBytes(8).toString('hex')]).join(' '));
    const run = this.#reconciling.then(() => this.stopHere(real, !everywhere));
    this.#reconciling = run.catch(() => undefined); // benign: the caller gets the failure from `run`
    await run;
    return true;
  }
  private async stopHere(folder: string, removed = false): Promise<void> {
    const ids = this.#projectIds!;
    const real = await realOrResolved(folder);
    for (const [id, at] of this.#unsynced) if (path.resolve(at) === path.resolve(real)) { this.#unsynced.delete(id); this.#tellAttention(); }
    const id = (await ids.lookup(real)) ?? (await readMeshMarkerId(real));
    const before = id === null ? null : await this.readStop(id);
    const first = id !== null && !before;
    // a stop for every device outranks an earlier Remove here
    if (first || (before?.removed && !removed)) { await fs.promises.mkdir(path.dirname(this.stopRecord(id!)), { recursive: true }); await writeFileDurable(this.stopRecord(id!), Buffer.from(JSON.stringify({ id, folder: real, removed, seen: tokensOf((await this.settingsOf(stopKey(id!))).onAgain) }))); }
    // WHY forgotten as well as let go: a registered id is shared again at the next start
    if (this.heldAt(real) || (await ids.lookup(real))) { await this.unshareFolder(real); await ids.forget(real); }
    // WHY the history is set aside (never deleted) when a project is stopped: sync switched on again would otherwise save everything removed meanwhile as removals and send them.
    // With a new history the copies share nothing, so they are only combined after the person says "same project", and combining removes nothing.
    if (first) await this.setHistoryAside(real, id);
    // a removed folder added again is a plain, unsynced folder, not a "Sync stopped" one
    if (id !== null) setMeshStopped(real, (await this.readStop(id))?.removed !== true);
  }
  private async stoppedById(id: string): Promise<boolean> { return liveStops(await this.settingsOf(stopKey(id))).length > 0; }
  private async dropStop(id: string, folder: string): Promise<void> {
    await fs.promises.rm(this.stopRecord(id), { force: true });
    setMeshStopped(await realOrResolved(folder), false);
  }
  /** The stops of a project this device has seen, under its shared id and, for one of YouCoded's own, its name; null when it is not stopped. */
  async stopsSeen(id: string, name?: string): Promise<StopsSeen | null> {
    const byName = name === undefined ? [] : liveStops(await this.settingsOf(projectKey(name)));
    const seen = [...new Set([...liveStops(await this.settingsOf(stopKey(id))), ...byName])];
    const note = await this.readStop(id);
    return seen.length === 0 && !(note && !note.removed) ? null : { seen, byName: byName.length > 0 };
  }
  /**
   * A person's "sync it again" (only ever a press): lifts the stops in `at`, those seen at the press. A stop not among them stays, and wins. Every device that had stopped takes the
   * project up again at its next look (`reconcileNow`). False: it was not stopped.
   */
  async switchOnAgain(id: string, name?: string, at?: StopsSeen | null): Promise<boolean> {
    at ??= await this.stopsSeen(id, name);
    if (!at) return false;
    const lift = (at.seen.length ? at.seen : [randomBytes(8).toString('hex')]).join(' ');
    await this.setSetting(stopKey(id), 'onAgain', lift);
    if (name !== undefined && at.byName) await this.setSetting(projectKey(name), 'onAgain', lift);
    await this.setSetting(this.keepingKey(id), 'keeping', lift);
    return true;
  }
  private keepingKey(id: string, device = this.status().deviceId): string { return `${stopKey(id)}:${device}`; }
  /** The stops other devices have switched off and not taken back. */
  private async keptByOthers(id: string): Promise<string[]> {
    const self = this.status().deviceId;
    const others = this.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((h) => h !== self);
    return (await Promise.all(others.map(async (h) => tokensOf((await this.settingsOf(this.keepingKey(id, h))).keeping)))).flat();
  }
  /** A press made after another device's already lifted the stop: this one holds the same stops off, so that one taken back does not end both. */
  private async stopsKeptOn(id: string, name?: string): Promise<StopsSeen | null> {
    const seen = [...new Set(await this.keptByOthers(id))];
    if (seen.length === 0) return null;
    const byName = name !== undefined && tokensOf((await this.settingsOf(projectKey(name))).onAgain).some((t) => seen.includes(t));
    return { seen, byName };
  }
  /** A "sync it again" that came to nothing: a new stop, under the name too when the name was stopped. Not while another device still holds the same stops off: the last to give up stops it. */
  private async stopAgain(id: string, name?: string): Promise<void> {
    const mine = tokensOf((await this.settingsOf(this.keepingKey(id))).keeping);
    await this.setSetting(this.keepingKey(id), 'keeping', '');
    if ((await this.keptByOthers(id)).some((t) => mine.includes(t))) return;
    const token = UNDO + randomBytes(8).toString('hex');
    await this.setSetting(stopKey(id), 'stops', token);
    if (name !== undefined) await this.setSetting(projectKey(name), 'stops', token);
  }
  /** The stopped project in this folder, or null. */
  async stoppedProjectAt(folder: string): Promise<string | null> {
    const id = (await readMeshMarkerId(folder)) ?? (await this.#projectIds?.lookup(await realOrResolved(folder))) ?? null;
    if (id === null) return null;
    const note = await this.readStop(id);
    if (note?.removed) return null;
    const name = projectNameOf(folder);
    return note || (await this.stoppedById(id)) || (name !== undefined && liveStops(await this.settingsOf(projectKey(name))).length > 0) ? id : null;
  }
  /** Enable sync pressed on the stopped project in this folder. False: it was not stopped. */
  async syncAgain(folder: string): Promise<boolean> {
    const id = await this.stoppedProjectAt(folder); if (id === null) return false;
    const name = projectNameOf(folder); const at = await this.stopsSeen(id, name);
    await this.switchOnAgain(id, name, at);
    // WHY the note goes last: a quit in between leaves it, and the next look takes the project up (`takeUpAgain`)
    try { await this.shareFolder(folder, { chosen: true }); }
    catch (cause) { if (at) await this.stopAgain(id, at.byName ? name : undefined); throw cause; }
    await this.dropStop(id, folder);
    return true;
  }
  /** One empty file per project the person stopped syncing, named by project id. WHY by id: the "stopped" record names a folder, and the folder can be renamed. */
  /** Was the project in this folder removed from this device? Its hidden mark is still there, but the person may add it and switch sync on again. */
  async removedProjectAt(folder: string): Promise<boolean> {
    const id = await readMeshMarkerId(folder);
    return id !== null && (await this.readStop(id))?.removed === true;
  }
  private readStop(id: string): Promise<{ folder: string; removed: boolean; seen?: string[] } | null> {
    return fs.promises.readFile(this.stopRecord(id), 'utf8').then(
      (t) => { try { const j = JSON.parse(t) as { folder?: unknown; removed?: unknown }; return { folder: typeof j.folder === 'string' ? j.folder : '', removed: j.removed === true }; } catch { return { folder: '', removed: true }; /* benign: a note that cannot be read is taken as the stronger one (Remove): only a person shares the project again */ } },
      // WHY not thrown: one note that cannot be opened must not keep every other project from starting
      (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : { folder: '', removed: true }));
  }
  private stopRecord(id: string): string { return path.join(this.dir, 'files', 'stopped', projectFileName(id)); }
  private async setHistoryAside(folder: string, id: string): Promise<void> {
    if ((await meshFolderIdentity(folder, id)) !== 'ok' || (await hasOriginRemote(folder))) return;   // only the Mesh's own history
    // the history, the copy it is sent through and the notes that point into them go together; only the mark stays, so the project keeps its id
    const hidden = path.join(folder, '.youcoded'); const aside = path.join(hidden, `sync-stopped-${this.now()}`);
    const mark = await fs.promises.readFile(path.join(hidden, 'mesh-files', 'owner'));
    await fs.promises.mkdir(aside);
    for (const name of ['sync.git', 'mesh-remote.git', 'mesh-files']) await fs.promises.rename(path.join(hidden, name), path.join(aside, name)).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
    await fs.promises.mkdir(path.join(hidden, 'mesh-files'));
    await writeFileDurable(path.join(hidden, 'mesh-files', 'owner'), mark);
  }
  /** A project whose own record cannot be read says so, until it can. */
  readonly #damaged = new Map<string, string>();
  private async markDamaged(folders: string[]): Promise<void> {
    const now = new Map<string, string>();
    for (const folder of folders) { const id = await readMeshMarkerId(folder); if (id) now.set(id, await realOrResolved(folder)); }
    for (const [id, folder] of this.#damaged) if (!now.has(id)) { this.#damaged.delete(id); this.#unsynced.delete(id); this.heldAt(folder)?.project.clearAttention('record-damaged'); this.#tellAttention(); }
    for (const [id, folder] of now) {
      const held = this.heldAt(folder);
      if (held) held.project.noteAttention('record-damaged');
      else if (!this.#unsynced.has(id)) { this.#unsynced.set(id, folder); this.#tellAttention(); }
      this.#damaged.set(id, folder);
    }
  }
  private async reconcileNow(): Promise<void> {
    if (!this.#files || !this.#projectIds || !this.o.syncedProjects || (await (this.o.oldSyncTwoWay?.() ?? true))) return;
    const { on, off, all = [], unsure, damaged = [] } = await this.o.syncedProjects();
    // WHY not while a "stopped" record cannot be read: a stopped project must never come back by itself
    if (!unsure) await this.restoreUnlisted(this.#projectIds, [...on, ...all], off);
    await this.takeUpAgain(off);
    // the record names its folder, so a stop goes on showing after a restart
    const records = path.dirname(this.stopRecord('x'));
    for (const n of await fs.promises.readdir(records).catch(() => [] as string[]) /* benign: nothing was ever stopped */) {
      const at = await fs.promises.readFile(path.join(records, n), 'utf8').then((t) => { const j = JSON.parse(t) as { folder: string; removed?: boolean }; return j.removed ? '' : j.folder; }).catch(() => '' /* benign: just removed, or unreadable (nothing to show) */);
      if (at && !this.heldAt(at)) setMeshStopped(at, true);
    }
    // WHY `off` holds only folders whose record says the person pressed Stop syncing (or Remove): nothing else may take a project off the list
    const stopped = [...off];
    for (const [id, at] of await this.#projectIds.all()) if (!INTERNAL_PROJECT_IDS.has(id) && (await this.stoppedById(id))) stopped.push(at);
    for (const folder of stopped) await this.stopHere(folder);
    await this.followMoved(this.#projectIds);
    await this.markDamaged(damaged);
    this.lookAtProjects();
    for (const folder of on) {
      if (this.heldAt(await realOrResolved(folder)) || !(await projectFolderIsHere(folder))) continue;
      // WHY: while a "stopped" record cannot be read, nothing starts that was not already syncing (a project this device syncs is still on its own list; a stopped one is not)
      if (unsure && !(await this.#projectIds.lookup(await realOrResolved(folder)))) continue;
      // WHY: a stopped project moved by hand to a listed place would be set aside and shared again at every look
      const marked = await readMeshMarkerId(folder);
      // WHY the note counts wherever the folder is now: renaming a stopped project by hand must not switch it on again. Only a person's Enable sync does (`takeUpAgain`)
      const stop = marked ? await this.readStop(marked) : null;
      if (stop?.removed) continue;
      if (stop || (marked && (await this.stoppedById(marked)))) { setMeshStopped(await realOrResolved(folder), true); continue; }
      // one project that cannot be shared must not keep the others out
      await this.shareFolder(folder).catch(async (cause) => {
        const id = await readMeshMarkerId(folder); if (id) { this.#unsynced.set(id, folder); this.#tellAttention(); }
        reportFailure({ what: 'keep a synced project in step with the other devices (the next start tries again)', cause, where: 'mesh.service' });
      });
    }
  }
  /** Projects this device stopped that the person has since switched on again (on any device): shared again from here. Its old history stays set aside, so copies that changed meanwhile are asked about, never merged by themselves. */
  private async takeUpAgain(off: string[]): Promise<void> {
    const records = path.dirname(this.stopRecord('x'));
    for (const n of await fs.promises.readdir(records).catch(() => [] as string[] /* benign: nothing was ever stopped */)) {
      const note = await fs.promises.readFile(path.join(records, n), 'utf8').then((t) => JSON.parse(t) as { id?: string; folder: string; removed?: boolean; seen?: string[] }).catch(() => null /* benign: unreadable stays stopped */);
      const id = note && !note.removed ? note.id ?? (await readMeshMarkerId(note.folder)) : null;
      if (!note || !id || off.some((f) => path.resolve(f) === path.resolve(note.folder))) continue;
      const s = await this.settingsOf(stopKey(id));
      if (liveStops(s).length > 0 || !tokensOf(s.onAgain).some((t) => !(note.seen ?? []).includes(t))) continue;
      const folder = (await readMeshMarkerId(note.folder)) === id ? note.folder : await this.markedFolder(id);
      if (!folder) continue;
      try { await this.shareFolder(folder); await this.dropStop(id, note.folder); }
      catch (cause) { reportFailure({ what: 'sync a project again after it was switched back on (the next start tries again)', cause, where: 'mesh.service' }); }
    }
  }
  /** A synced folder the person moved by hand, still on the list, goes on syncing from where it is now. */
  private async followMoved(ids: ProjectIds): Promise<void> {
    for (const [id, at] of await ids.all()) {
      // WHY the old parent must be here: a drive that is merely unplugged takes it along, and a second copy must not take the project over
      if (INTERNAL_PROJECT_IDS.has(id) || (await projectFolderIsHere(at)) || !(await projectFolderIsHere(path.dirname(at))) || (await this.readStop(id))) continue;
      const moved = await this.markedFolder(id);
      if (moved) await this.shareFolder(moved).catch((cause) => reportFailure({ what: 'keep a moved project folder in step with the other devices', cause, where: 'mesh.service' }));
    }
  }
  /** A project this device has synced (its save counter is in the app's own state) that the list no longer names is taken up again from the mark in its folder. An ordinary restart of its history: both sides' changes merge. */
  private async restoreUnlisted(ids: ProjectIds, folders: string[], stopped: string[]): Promise<void> {
    const file = projectFileName;
    const listed = new Set((await ids.all().catch(() => [] as Array<[string, string]>) /* benign: reported at start; adopting below then fails and marks them */).map(([id]) => file(id)));
    const names = (d: string): Promise<string[]> => fs.promises.readdir(path.join(this.dir, 'files', d)).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw e; });
    const stoppedIds = new Set(await names('stopped'));
    const lost = new Set((await names('seen')).filter((n) => !listed.has(n) && !stoppedIds.has(n) && !INTERNAL_PROJECT_IDS.has(n)));
    if (lost.size === 0) return;
    const chats = await this.chats().catch(() => [] /* benign: the project folders are still looked at */);
    const recorded = await Promise.all(chats.flatMap((c) => (c.project && !c.deleted ? [ids.resolve(c.project).catch(() => c.project!)] : [])));
    const off = new Set(await Promise.all(stopped.map(async (f) => this.foldKey(await realOrResolved(f)))));
    const found = new Map<string, Set<string>>();
    for (const folder of new Set([...folders, ...recorded])) {
      const real = await realOrResolved(folder); if (off.has(this.foldKey(real))) continue;
      const id = await readMeshMarkerId(real);
      if (!id || !lost.has(file(id)) || (await meshFolderIdentity(real, id)) !== 'ok') continue;
      found.set(id, (found.get(id) ?? new Set()).add(real));
    }
    for (const [id, at] of found) {
      const [folder] = at;
      try {
        // two folders carry the same mark (one was copied by hand): neither is taken on a guess
        if (at.size > 1) throw new Error('duplicate-of-shared-project');
        await ids.adopt(id, folder);
        await this.registerProject({ id: `project:${id}`, kind: 'project', root: folder }, id);
        this.o.log('files', { note: `project listed again ${id.slice(0, 8)}` });
      } catch (cause) {
        this.#unsynced.set(id, folder); this.#tellAttention();
        reportFailure({ what: 'take up a project again that was missing from the list of synced projects', cause, where: 'mesh.service', scope: id });
      }
    }
  }
  /** The id both devices give a project they synced through GitHub, or null (not one, or another folder here already has it). */
  private async githubIdFor(real: string, ids: ProjectIds): Promise<string | null> {
    if (await ids.lookup(real)) return null;   // it has its id for good
    const old = await olderGitHubHistory(real); if (!old) return null;
    const id = githubProjectId(old); const at = await ids.folderOf(id);
    if (at && path.resolve(at) !== path.resolve(real)) return null;
    // WHY: a folder copied by hand carries the original's history. The older sync named the repository after the folder, so where several synced folders
    // hold one history only the one the repository is named for is the project; a copy gets an id of its own.
    if (repositoryName(old.url) !== repoNameForSpace({ id: `project:${path.basename(real)}`, kind: 'project', root: '' })) {
      const { on, off, all = [] } = await this.o.syncedProjects?.() ?? { on: [], off: [] };
      for (const other of new Set([...on, ...off, ...all])) {
        const o = await realOrResolved(other); if (path.resolve(o) === path.resolve(real)) continue;
        const theirs = await olderGitHubHistory(o);
        if (theirs && githubProjectId(theirs) === id) return null;
      }
    }
    await ids.adopt(id, real);
    return id;
  }
  async shareFolder(folder: string, opt: { chosen?: boolean } = {}): Promise<MeshProject> {
    const ids = this.#projectIds; if (!ids) throw new Error('project files are not running (needs the replicator, project files not switched off, and a set)');
    const real = await realOrResolved(folder);
    const marked = await this.markedIdFor(real, ids);
    if (marked && 'duplicate' in marked) { this.o.log('files', { note: 'duplicate-of-shared-project' }); throw new Error('duplicate-of-shared-project'); }
    if (marked) await this.claimId(ids, marked.id, real);
    const id = marked ? marked.id : (await this.githubIdFor(real, ids)) ?? await ids.idFor(real);
    return this.registerProject({ id: `project:${id}`, kind: 'project', root: real }, id, opt);
  }
  /**
   * May this device share this folder because another device asked for the chat's project? Only the person's own project that THIS device itself worked in (design: nothing is shared on another device's
   * say-so alone). See share-guard.ts for the places that are never shared; the evidence and the other-projects list come from the chat records here.
   */
  async shareVerdict(folder: string, row: ChatRow, opts: { ownShared?: boolean } = {}): ReturnType<typeof checkShareable> {
    const ids = this.#projectIds;
    const rows = (await this.chats()).filter((r) => !r.deleted && r.project);
    // the REAL folders of the other chats this device ran itself (a folder that holds one of them is a place of many projects)
    const others: string[] = [];
    for (const r of rows) {
      if (r.chatId === row.chatId) continue;
      const rec = path.resolve(ids ? await ids.resolve(r.project!) : r.project!);
      const real = await realOrResolved(rec).catch(() => null /* benign: a chat folder that cannot be resolved is not counted as a project folder */);
      if (real && (await this.ranHere(r, rec, real))) others.push(real);
    }
    const verdict = await checkShareable({
      folder, home: this.o.homeFolder ?? null, appData: this.o.userData, shared: [...this.#sharedProjects.values()].map((h) => h.folder).filter((f) => !opts.ownShared || this.foldKey(f) !== this.foldKey(folder)), otherChatFolders: others,
      evidence: (real) => this.ranHere(row, folder, real),
      oldSyncOwns: async (real) => {
        if (await this.oldSyncClaims(real)) return true;
        // a hidden history that is not mesh's own (no mark of ours, not a folder this device shares or remembers): never taken over. A mark of ours means a history this mesh made earlier (a failed first try, a reset profile): it is adopted after the usual trust check.
        const hist = await fs.promises.lstat(path.join(real, '.youcoded', 'sync.git')).then(() => true, () => false /* benign: no history there */);
        if (!hist) return false;
        if (await hasMeshMarker(real)) return false;
        const k = this.foldKey(real);
        const mine = ids ? (await ids.all()).some(([, f]) => this.foldKey(f) === k) : false;
        return !mine && !this.heldAt(real);
      },
    });
    // WHY the folder's identity is kept: registering it checks it is still the same folder (not replaced by a link or another folder in between)
    if (verdict.ok) { const st = await fs.promises.lstat(verdict.real).catch(() => null /* benign: gone since the check; registering will refuse */); if (st) this.#verified.set(this.foldKey(verdict.real), { dev: st.dev, ino: st.ino }); }
    return verdict;
  }
  /**
   * Did THIS device itself run the chat in this folder? Two things must both be true: the chat has a part that THIS device wrote (a chat that only arrived by copying from another device has none: its parts
   * are all the other device's), and this device's own chat folder for that runtime holds a transcript folder for the working folder (the one the program makes where it runs). A row alone is never enough.
   */
  private async ranHere(row: ChatRow, recorded: string, real: string): Promise<boolean> {
    if (!row.versions.some((v) => v.mine)) return false;
    const root = (this.o.chatRoots ?? []).find((r) => r.runtime === row.runtime);
    if (!root) return false;
    for (const f of new Set([recorded, real, row.project ?? recorded])) {
      const dir = path.join(root.dir, defaultProjectFolder(row.runtime, f)!);
      if (!(await fs.promises.stat(dir).then((s) => s.isDirectory(), () => false /* benign: no transcript folder for it */))) continue;
      // WHY the folder the transcripts themselves name: two folders can share one transcript-folder name (`/a/b-c` and `/a/b/c`), and a name that came from another device's path must not vouch for a different real folder here
      const cwds = await transcriptCwds(dir);
      if (cwds.length === 0) { if (writtenByYouCoded(row.runtime)) return true; continue; }
      for (const c of cwds) if (path.resolve(c) === real || (await realOrResolved(c).catch(() => null /* benign: an unresolvable folder is not the folder */)) === real) return true;
    }
    return false;
  }
  /** The project object of a folder this device shares (to drive a round with `pump()`), or null. */
  sharedProject(folder: string): MeshProject | null { return this.heldAt(folder)?.project ?? null; }
  /** The folder on THIS device a chat's recorded folder means (the copy of a project goes to this device's own place for it, which can be another path). The recorded folder itself when nothing was copied. */
  // WHY the alias applies on every start of a chat here: after a copy to another path the chat still records the other device's path, and a start there would find no folder
  async localProjectFolder<T extends string | null>(recorded: T): Promise<T | string> {
    if (recorded && this.isNoFolder(recorded)) return ownNoFolder(this.o.userData);
    return this.#projectIds && recorded ? this.#projectIds.resolve(recorded) : recorded;
  }
  /** Is `recorded` No folder, here or as the device that wrote it named it? Never a project to ask about or copy. */
  private isNoFolder(recorded: string): boolean {
    return path.resolve(recorded) === path.join(this.o.userData, NO_FOLDER_DIR_NAME) || this.#projectRefs.of(recorded).some((r) => r.id === NO_FOLDER_PROJECT_ID);
  }
  /** Is the folder this chat's project lives in whole and on this device? (a copy still being made is NOT here) */
  // WHY removed counts as not here: a chat moved back must ask "Enable sync for this project?" instead of quietly using, or syncing, a folder the person took off this device
  async projectIsHereFor(recorded: string): Promise<boolean> {
    const local = await this.localProjectFolder(recorded);
    if (!(await projectFolderIsHere(local))) return false;
    const id = await readMeshMarkerId(local);
    return !(id && (await this.readStop(id))?.removed);
  }

  /** The projects the person's other devices keep in step that are not on this one. Turned on by the chat-copy calls, with `chatId`. */
  async otherProjects(): Promise<MeshOtherProject[]> { return (await this.#otherProjects?.list()) ?? []; }

  // ---- "copy this chat's project to this device" (engine only; the screens come later)
  /** What a copy of this chat's project would do, or why it cannot be done. Changes nothing. */
  async fetchProjectFacts(chat: string): Promise<{ ok: true; facts: FetchFacts } | { ok: false; failure: FetchFailure }> {
    const f = this.#fetcher; if (!f) return { ok: false, failure: { reason: 'off' } };
    return f.facts(chat);
  }
  /** Turn on sync for the chat's project on this device and fetch it first. Returns a job id now; progress, done and failed arrive through `onFetchEvent`. */
  async fetchProject(chat: string, answer?: 'combine' | 'apart'): Promise<{ ok: true; job: string } | { ok: false; failure: FetchFailure }> {
    const f = this.#fetcher; if (!f) return { ok: false, failure: { reason: 'off' } };
    return f.start(chat, answer);
  }
  /** This device's answers to another device's copy questions, waiting to ride out with the move answer. */
  #copyAnswers = new Map<string, string>();
  /** This device's side of a copy asked for by the device a chat is leaving: the same three calls its own screens make. */
  async #copyStep(chat: string, step: CopyStep): Promise<string> {
    let out: RemoteCopy;
    if (step === 'facts') { const r = await this.fetchProjectFacts(chat); out = r.ok ? { ok: true, facts: r.facts } : r; }
    else if (step === 'stop') { const e = this.fetchActive().find((x) => x.chat === chat); if (e) this.cancelFetch(e.job); out = { ok: true }; }
    else if (step === 'status') {
      const e = this.fetchActive().find((x) => x.chat === chat) ?? this.#fetchEnded.get(chat);
      out = e ? { ok: true, event: e } : { ok: true };
    } else { this.#fetchEnded.delete(chat); const r = await this.fetchProject(chat, step === 'start' ? undefined : step); out = r.ok ? { ok: true, job: r.job } : r; }
    return JSON.stringify(out);
  }
  /** How each chat's last copy here ended (a finished one is no longer in `fetchActive`). */
  #fetchEnded = new Map<string, FetchEvent & { chat: string | null }>();
  /** Ask `deviceHex` about, or start, a copy of this chat's project onto IT. */
  async fetchOn(deviceHex: string, chat: string, step: CopyStep): Promise<RemoteCopy> {
    const r = await this.#mover?.askCopy(deviceHex, chat, step);
    if (r && !r.ok && r.detail) { try { return JSON.parse(r.detail) as RemoteCopy; } catch { /* benign: an older app's words, not an answer */ } }
    return { ok: false, failure: { reason: r && !r.ok && r.reason === 'offline' ? 'holder-offline' : 'error' } };
  }
  cancelFetch(job: string): boolean { return this.#fetcher?.cancel(job) ?? false; }
  /** The copies going or waiting, each as its latest event; a copy waiting its turn after a restart is shown as waiting with its size. */
  fetchActive(): Array<FetchEvent & { chat: string | null }> {
    const out = [...this.#fetchLast.values()];
    for (const q of this.#fetcher?.queued() ?? []) if (!this.#fetchLast.has(q.job)) out.push({ type: 'progress', job: q.job, chat: q.chat, phase: 'waiting', bytesDone: 0, bytesTotal: q.bytes, holderName: null });
    return out;
  }
  onFetchEvent(cb: (e: FetchEvent & { chat: string | null }) => void): () => void { this.#fetchListeners.add(cb); return () => { this.#fetchListeners.delete(cb); }; }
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
  private announceControl(ask = false): void { if (this.#ctl) this.bg('tell the other devices which chats have control entries (repeated on the timer)', this.#ctl.announce(undefined, ask));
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
    await ctl.summary(c.chatId, { title: sum.title ?? title, ...(await this.projectOfDir(sum.cwd)), projectName: sum.cwd, lastLineAt: sum.lastAppendMs ?? this.now(), lines: sum.lines, replyEndLines: await this.finishedThrough(c.chatId, ver, sum.lines), model: sum.model });
  }
  /** The network changed (wifi joined or left): look at the interfaces again. A later settings/engine hook calls this. */
  async refreshNetwork(): Promise<void> { await this.#direct?.refreshInterfaces(); }
  /** TEST CONTROL (rig): where the direct listener is, and a way to introduce two devices (a real run uses discovery). Null/no-op when the direct path is off. */
  directPort(): number | null { return this.#direct ? this.#direct.port : null; }
  /** A paired device whose same-wifi handshake was refused only because the two clocks differ by more than the 2-minute window (null = none). */
  directClockSkew(): { peer: string; seconds: number } | null { return this.#direct?.clockSkew() ?? null; }
  /** `behind`: dial as when the device there announced itself under the secret from before the last removal. */
  directDial(host: string, port: number, behind = false): void {
    const current = this.#core?.currentLabel();
    this.#direct?.dial(host, port, behind ? [...this.#book.secrets()].find(([label]) => label !== current)?.[1] : undefined);
  }
  directCut(): void { this.#direct?.dropAll(); }
  /** The relay's holding switch for this set (a settings screen will call this later; no screen does today). Resolves 'ok' or the relay's reason; throws when the relay is not connected. */
  async setRelayHolding(on: boolean): Promise<string> {
    const set = this.#relay ? (v: boolean) => (this.#relay as RelayClient).setHolding(v) : this.#base?.setHolding ? (v: boolean) => (this.#base as Carrier).setHolding!(v) : null;
    if (!set) throw new Error('no relay');
    // WHY recorded: this is the owner's own switch ("fallback off"), and it always wins over the super-host automation (holding-policy.ts rule 1); it survives a restart.
    this.#fallbackOff = !on;
    await writeFileDurable(path.join(this.dir, 'relay-fallback.json'), Buffer.from(JSON.stringify({ off: !on })));
    // Off: applied now. On: with a super-host in the set the automation decides (the relay may stay off while the keeper is reachable); without one the relay is simply on again.
    if (on && this.keepers().filter((h) => h !== toHex(this.id.deviceId)).length > 0) { this.reviewHolding(); return 'ok'; }
    return set(on);
  }
  // ---------------------------------------------------------------- the two switches on the Devices screen
  /** "Enable cloud caching?": the set's value, else what this device's own switch says (on). */
  async cloudCaching(): Promise<boolean> { const v = (await this.settingsOf(SET_PREFS_KEY)).cloudCaching; return typeof v === 'boolean' ? v : !this.#fallbackOff; }
  /** WHY written to the records log first: the switch is one for every device, and it must hold even when the relay is not connected right now. */
  async setCloudCaching(on: boolean): Promise<void> { await this.setSetting(SET_PREFS_KEY, 'cloudCaching', on); await this.applyCloudCaching(); }
  /** Make this device's relay-holding behaviour and the relay itself match the set's switch. Does nothing until someone has used the switch. */
  private async applyCloudCaching(): Promise<void> {
    const on = (await this.settingsOf(SET_PREFS_KEY)).cloudCaching;
    if (typeof on !== 'boolean' || this.#stopped) return;
    if (this.#fallbackOff === on) { this.#fallbackOff = !on; await writeFileDurable(path.join(this.dir, 'relay-fallback.json'), Buffer.from(JSON.stringify({ off: !on }))); }
    const relay = this.#relay as RelayClient | null;
    const base = this.#base;
    if (relay ? relay.state !== 'ready' : !base?.connected) return; // the half-minute check applies it once connected
    if ((relay ? relay.holding : base?.holding?.()) === on) return;
    // WHY with a super-host the automation decides when to turn it back ON (holding-policy.ts): the relay stays off while the keeper is reachable
    if (on && this.keepers().some((h) => h !== toHex(this.id.deviceId))) { this.reviewHolding(); return; }
    if (relay) await relay.setHolding(on); else await base?.setHolding?.(on);
  }
  /** What this computer stores now for chats that only "Keep specialists’ work from old chats" keeps. Reads many files: never wait for it on a screen. */
  async oldChatsBytes(): Promise<number> {
    return oldChatsBytes(path.join(this.dir, 'side'), (await this.chats()).map((r) => ({ chat: r.chatId, lastMs: r.lastMessageMs ?? null })), this.#clock.now());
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
  /** This device's own name: what the set lists it as, else what it would pair as. */
  /** Members a newer YouCoded added in a way this one cannot use (crypto/roster.ts `unusable`). */
  newerDevices(): Set<string> {
    return (this.roster.verified as import('./crypto/roster').RosterVerifier | null)?.newer() ?? new Set();
  }
  unusableDevices(): Set<string> {
    return (this.roster.verified as import('./crypto/roster').RosterVerifier | null)?.unusable() ?? new Set();
  }
  selfName(): string { return this.roster.verified ? (this.roster.activeDevices().find((d) => d.deviceId.equals(this.id.deviceId))?.name ?? this.o.deviceName) : this.o.deviceName; }

  // ---------------------------------------------------------------- host changes (design 5.4, 2.1, 2.6, 2.7): engine actions, no screen yet
  private get hostChange(): HostChange { if (!this.#hostChange) throw new Error('the control log is not running'); return this.#hostChange; }
  /** Delete one version of a chat everywhere. The version is ALWAYS named by its stableId (chats()[i].logicalVersions[].stableId), the one being looked at. */
  deleteChat(chat: string, stableId: string): Promise<string> { return this.hostChange.deleteChat(chat, stableId); }
  /** Bring a deleted version back. */
  restoreChat(chat: string, stableId: string): Promise<string[]> { return this.hostChange.restoreChat(chat, stableId); }
  /** The real pieces the one-time switch-over (switchover/) works with: the import's way into the store (the same derived version ids as the chat feed, so a feed started later finds one version),
   *  the Mesh's own list of this device's chats, and `onChatImported`, which says "I hold this chat" with a claim carrying its combine head (the same call the chat feed
   *  makes). Needs the replicator and a set. Nothing here runs by itself. */
  switchoverPieces(): { sink: ImportSink; mineByChat: ReturnType<typeof mineByChatFromReplicator>; onChatImported: (c: { chatId: string; path: string; head: { lines: number; hash: string } }) => Promise<void>; settleClaims: () => Promise<void>; feedView: NonNullable<ImportOptions['feedView']> } {
    const rep = this.rep; const store = this.#repStore as import('./store').ChatStore; const setId = this.#k.setId as Buffer;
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
  private eraseSoon(chat: string): void {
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
  /** The replicator and its store, for the read below and for test-verbs.ts (test mode only). */
  repParts(): { rep: import('./replicator').Replicator; store: import('./store').ChatStore; setId: Buffer } {
    return { rep: this.rep, store: this.#repStore as import('./store').ChatStore, setId: this.#k.setId as Buffer };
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
      dir: path.join(this.dir, 'side'), roots, self: toHex(this.id.deviceId), link, clock: this.#clock, log: this.o.log,
      isMember: (h) => this.isMember(h), online: (h) => this.#onNow()?.includes(h) ?? true,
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

  // ---------------------------------------------------------------- incoming frames
  /** Devices told where this one listens, and when. */
  readonly #toldWhere = new Map<string, number>();
  /** Tell each device that is on the relay and not connected over the same wifi where to reach this one (direct/where.ts): once when it comes on, again if the connection is lost or this device's addresses change. */
  private tellWhere(): void {
    const direct = this.#direct; const base = this.#base;
    if (!direct || this.o.direct?.tell === false || !base?.connected) { this.#toldWhere.clear(); return; }
    const on = new Set(base.peersOn?.() ?? []);
    for (const peer of this.#toldWhere.keys()) if (!on.has(peer)) this.#toldWhere.delete(peer);
    for (const peer of on) {
      const last = this.#toldWhere.get(peer);
      if (direct.hasPeer(peer) || (last !== undefined && this.now() - last < TELL_AGAIN_MS) || !this.isMember(peer)) continue;
      this.sendWhere(peer, true);
    }
  }
  private sendWhere(peer: string, ask: boolean): void {
    const w = this.#direct?.whereFor(peer, ask);
    if (w && this.#link?.sendLive({ group: GROUP_ROSTER, kind: KIND_WHERE, body: whereBody(w), to: Buffer.from(peer, 'hex') })) this.#toldWhere.set(peer, this.now());
  }
  private onWhere(from: Buffer, body: unknown): void {
    const w = parseWhere(body); const direct = this.#direct;
    if (!w || !direct) return;
    const peer = toHex(from);
    if (w.ask) this.sendWhere(peer, false);   // (answered BEFORE calling: the other side must be told before it can call at the same moment)
    direct.reach(peer, w);
  }
  /** When each device last sent us a piece of something big (a copy's piece), or any answer about a copy (the fetch client writes here too). Real time: it measures the link. */
  readonly #heardAt = new Map<string, number>();
  private heardFrom(device: string, within: number): boolean { const at = this.#heardAt.get(device); return at !== undefined && Date.now() - at < within; }
  #askedWaitingAt = -Infinity;
  /** WHY: a frozen or sleeping computer stays on the relay's list until somebody asks and the relay finds it silent (70 s without a ping). */
  private askAgainWhileWaiting(): void {
    const now = this.now();
    if (now - this.#askedWaitingAt < ASK_WHILE_WAITING_MS || !this.#base?.connected) return;
    this.#askedWaitingAt = now;
    this.bg('look again at who is on while waiting for another computer (the next wait asks again)', this.devicesOnline());
  }
  /** Is that device on, without asking: the relay's list, a same-wifi link, or data it is sending. The one rule `devicesOnline` answers by. */
  isOn(device: string): boolean {
    const c = this.#pathCarrier ?? this.#base;   // (with no connection of our own its list is old news)
    return (!!c?.connected && !!this.#onNow()?.includes(device)) || !!this.#direct?.peerIds().includes(device) || this.heardFrom(device, HEARD_MS);
  }
  private async onFrame(f: LinkFrame): Promise<void> {
    if (carriesData(f.body) && this.roster.signKeyFor(f.header.from)) this.#heardAt.set(toHex(f.header.from), Date.now());
    if (f.header.kind === KIND_WHERE) { if (!this.roster.signKeyFor(f.header.from)) throw new FrameReject('signer-removed'); this.onWhere(f.header.from, f.body); return; }
    // the replicator's own kinds (all start with `rep.`) belong to it; with no replicator running they are ignored like any unknown kind
    if (f.header.kind.startsWith('rep.')) { if (!this.roster.signKeyFor(f.header.from)) throw new FrameReject('signer-removed'); return this.#rep?.onFrame(f); }
    // watching frames (live lane, group `live`): the host router and the watcher's proxies; with watching not running they are ignored like any unknown kind
    // "run it there" frames (move-chat.ts): own group, own kinds; ignored when watching is not running like any unknown kind
    if (f.group === GROUP_NEW_CHAT && isNewChatKind(f.header.kind)) { if (!this.roster.signKeyFor(f.header.from)) throw new FrameReject('signer-removed'); await this.#newChats?.onFrame(f); return; }
    if (f.group === GROUP_MOVE && isMoveKind(f.header.kind)) { if (!this.roster.signKeyFor(f.header.from)) throw new FrameReject('signer-removed'); await this.#mover?.onFrame(f); return; }
    if (f.group === GROUP_WATCH) { if (!this.roster.signKeyFor(f.header.from)) throw new FrameReject('signer-removed'); await this.#watching?.onFrame(f); return; }
    // project-files frames (`files.*`): the carrier of the project this device holds; ignored when project files are not running
    if (MeshFilesTransport.handles(f.header.kind)) { if (!this.roster.signKeyFor(f.header.from)) throw new FrameReject('signer-removed'); await this.#files?.handleFrame(f); return; }
    // "copy this chat's project" frames (`fetch.*`, live): the answering side and the asking side; ignored when project files are not running
    if (f.group === GROUP_FETCH && FETCH_KINDS.has(f.header.kind)) { if (!this.roster.signKeyFor(f.header.from)) throw new FrameReject('signer-removed'); await this.#fetchHolder?.onFrame(f); this.#fetchClient?.onFrame(f); this.#side?.onFrame(f); return; }
    // control-log frames (`ctl.`) belong to the control log; with it not running they are ignored like any unknown kind
    if (CONTROL_KINDS.has(f.header.kind)) { if (!this.roster.signKeyFor(f.header.from)) throw new FrameReject('signer-removed'); await this.#ctl?.onFrame(f); await this.#records?.onFrame(f); return; }
    // A verified frame from a device proves it exists and holds the set secret: a pairing it came out of is complete.
    this.confirmJoin(toHex(f.header.from));
    const core = this.#core;
    if (!core || f.group !== GROUP_ROSTER) {
      if (!this.roster.signKeyFor(f.header.from)) throw new FrameReject('signer-removed');
      if (f.header.kind === KIND_NOTE && f.group === GROUP_TEST_NOTE && this.o.testMode) {
        this.inbox.push({ from: toHex(f.header.from), counter: f.header.counter, text: parseNoteBody(f.body) });
      }
      return; // any other kind is ignored: this layer does not know it
    }
    const r = await core.onMessage(f.header.kind, f.body, f.header.from, this.now());
    this.mirrorCounts();
    // WHY the secrets are saved BEFORE this handler returns: the link saves its read position right after, and a secret received in this
    // frame that was not yet on disk would be lost by a kill in between (nobody would send it again).
    await this.persistBook();
    this.emit(r.out);
    if (r.wait) throw new FrameWait('roster-entry');
    if (r.reject) throw new FrameReject(r.reject);
    if (r.changed) this.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(false));
  }
  private mirrorCounts(): void {
    if (!this.#core) return;
    for (const [k, n] of Object.entries(this.#core.counts)) this.#rosterRejected.set(k, n);
  }

  // ---------------------------------------------------------------- operations
  /** First device: make the set (genesis entry, generation-1 secret). The relay creates the room when this device first connects. */
  async createSet(): Promise<void> {
    if (this.inSet()) throw new Error('already in a set');
    const genesis = makeGenesisEntry(this.id, this.o.deviceName, this.o.platform, this.now());
    await this.roster.append(genesis);
    const setId = setIdFor(this.id.signKey);
    const secret = newSetSecret();
    const stmt = signStatement(this.id, { set: setId, removed: [], members: [this.id.deviceId], secret });
    this.#k = await this.keys.update((k) => { k.setId = setId; k.secrets = new Map([[stmt.label, secret]]); k.stmts = new Map([[stmt.label, encodeStatement(stmt)]]); });
    await this.activate();
  }

  private makeHost(): PairingHost {
    return new PairingHost({
      identity: this.id, setId: this.#k.setId as Buffer, secrets: () => this.#book.secrets(), stmts: () => new Map([...this.#book.held].filter(([, h]) => h.stmt).map(([l, h]) => [l, encodeStatement(h.stmt as never)])), roster: this.roster, now: this.o.now,
      hostCounts: () => this.#holdings,
      // WHY (crossing joins): once BOTH people said yes, this set records "taking a join in" in its roster just before the joiner is added; refused when this set is itself sending devices out
      // The relay must know the newcomer's public key before the newcomer can sign in: a statement signed by THIS device. Runs BEFORE the
      // add is written to our log (pair-flow.ts), so a refusal leaves nothing to undo.
      admitAtRelay: async (_signKeyHex, entry) => {
        if (!this.#relay) return;
        const dev = toHex(deviceIdFor((entry.body as { signKey: Uint8Array }).signKey));
        // The pairing is recorded as UNCONFIRMED before the relay hears of it: a kill from here on is recovered at the next start
        // (finish the add, then roll it back by a removal if the new device never shows up).
        await this.#sync.addJoin({ dev, entry: Buffer.from(encodeEntry(entry)).toString('base64'), at: this.now() });
        let r: string;
        try { r = await this.putAtRelay(entry); } catch { r = 'network'; }
        if (r !== 'ok') {
          await this.#sync.removeJoin(dev); // the relay did not take it: there is nothing to confirm or roll back
          throw new Error('relay refused the new device');
        }
        await this.#sync.noteAccepted(toHex(entry.id));
      },
      // WHY not awaited: the welcome must not wait for the other devices' copy of the roster; the frame is queued and retried by the link.
      afterAdded: (entry) => { void this.publishRoster([entry]).catch((cause) => reportFailure({ what: 'send the updated device list to the other devices (it is offered again with the next change)', cause, where: 'mesh.roster' })); },
    });
  }

  /** The `seen` list a relay statement carries: this entry's signer's own introduction plus the latest of its entries the relay accepted.
   *  WHY not the entry's own `seen` (review finding 1): that names the newest heads, which can be an entry the relay never heard of (a
   *  rename), and the relay's ancestry walk then could not reach the signer's introduction, so every later add and remove was refused. */
  private relaySeen(entry: SignedEntry): Buffer[] {
    const out: Buffer[] = [];
    const intro = this.roster.introductionOf(entry.device);
    if (intro && !intro.id.equals(entry.id)) out.push(intro.id);
    const acked = this.#sync.acked;
    if (acked && !out.some((x) => toHex(x) === acked) && acked !== toHex(entry.id)) out.push(Buffer.from(acked, 'hex'));
    // A creator's very first statement names its own genesis entry (which is the entry itself when the genesis is what is being told).
    if (out.length === 0) out.push(intro?.id ?? (entry.seen[0] as Buffer));
    return out;
  }

  /** Tell the relay about a roster entry THIS device signed (an `add`, a `remove` or a `rename`). Resolves 'ok' or the relay's reason;
   *  throws when the relay cannot be reached. WHY a statement (finding 8): the relay verifies a signature by a current member and the entry's
   *  stated ancestry. It sees the new device's public key and the entry's id, never its name (a rename carries no name at all). */
  private async putAtRelay(entry: SignedEntry): Promise<string> {
    if (!this.#relay || !this.#k.setId) return 'ok';
    const body = entry.body as { signKey?: Uint8Array; target?: Uint8Array };
    const kind = entry.kind === 'add' || entry.kind === 'remove' || entry.kind === 'rename' ? entry.kind : null;
    if (!kind) return 'ok'; // other kinds (none are written yet) are the decide layer's, not the relay's
    const target = kind === 'add' ? deviceIdFor(body.signKey as Uint8Array) : kind === 'remove' ? Buffer.from(body.target as Uint8Array) : this.id.deviceId;
    const targetKey = kind === 'add' ? Buffer.from(body.signKey as Uint8Array) : null;
    const seen = this.relaySeen(entry);
    const { sig } = signRosterStatement(this.id, { kind, room: this.#k.setId, target, targetKey, entry: entry.id, seen, at: entry.at });
    const r = await this.#relay.rosterPut({
      kind, signer: toHex(this.id.deviceId), target: toHex(target), ...(targetKey ? { targetKey: toHex(targetKey) } : {}),
      entry: toHex(entry.id), seen: seen.map((x) => toHex(x)), at: entry.at, sig: sig.toString('hex'),
    });
    return r === 'duplicate' ? 'ok' : r; // the relay already holds this exact entry
  }

  // ---------------------------------------------------------------- the relay queue (finding 1)
  /** Work off the entries the relay still owes an answer on, in log order. Safe to call any time; calls overlap into one run. */
  private async drainRelay(): Promise<void> {
    // WHY: a roster change is queued for the relay BEFORE its entry is written (crash order). A drain that ran in between found an id with no entry, took it for
    // "never reached the log" and dropped it, so the removal was never told to the relay (seen under load). The writer calls drain itself right after the write.
    if (this.#queueingEntry > 0) return;
    if (this.#draining) { this.#drainAgain = true; return; }
    this.#draining = true;
    try {
      for (;;) {
        const id = this.#sync.pending[0];
        if (!id) break;
        if (this.#queueingEntry > 0) break; // a run already in progress must stop too: the id at the head may be one whose entry is still being written (the writer drains right after)
        if (!this.#relay || this.#relay.state !== 'ready' || this.#stopped) break;
        const entry = this.roster.entryById(Buffer.from(id, 'hex'));
        if (!entry) { await this.#sync.settle(id, false); this.settled(id, 'refused'); continue; } // never reached the log: nothing to tell
        let r: string;
        try { r = await this.putAtRelay(entry); } catch { r = 'network'; }
        // WHY: nothing is saved after stop(). If the relay took the entry just now, the next start offers it again and the relay answers 'duplicate', which counts as accepted.
        if (this.#stopped) break;
        if (r === 'ok' || (entry.kind === 'add' && ADD_PATIENCE.has(r)) || (entry.kind === 'remove' && r === 'not-found')) {
          // 'not-found' on a removal: the relay already has that device as gone: the outcome we wanted.
          await this.#sync.settle(id, true);
          this.settled(id, 'ok');
          continue;
        }
        if (r === 'network' || TRANSIENT.has(r)) { this.scheduleRelayRetry(); break; }
        // A refusal that will not change (a banned device, a signer the relay does not know): counted and shown, never retried forever.
        this.#refusals.set(r, (this.#refusals.get(r) ?? 0) + 1);
        this.o.log('relay-roster-refused', { reason: r, kind: entry.kind });
        await this.#sync.settle(id, false);
        this.settled(id, 'refused');
      }
    } finally {
      this.#draining = false;
      if (this.#drainAgain) { this.#drainAgain = false; this.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay()); }
    }
  }
  private scheduleRelayRetry(): void {
    if (this.#retryTimer || this.#stopped) return;
    const delay = Math.min(30_000, (this.o.relayRetryMs ?? 2000) * 2 ** Math.min(this.#retryAttempt++, 5));
    this.#retryTimer = setTimeout(() => { this.#retryTimer = null; this.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay()); }, delay);
    this.#retryTimer.unref?.();
  }
  private settled(id: string, r: 'ok' | 'refused'): void {
    this.#settled.set(id, r);
    for (const w of this.#waiters.get(id) ?? []) w(r);
    this.#waiters.delete(id);
  }
  /** Resolves when the relay accepted (or finally refused) this entry, or 'pending' after `ms`. */
  private waitForRelay(id: string, ms: number): Promise<'ok' | 'refused' | 'pending'> {
    const done = this.#settled.get(id);
    if (done) return Promise.resolve(done);
    if (!this.#sync.pending.includes(id)) return Promise.resolve('ok');
    return new Promise((resolve) => {
      const t = setTimeout(() => { resolve('pending'); }, ms);
      t.unref?.();
      const list = this.#waiters.get(id) ?? [];
      list.push((r) => { clearTimeout(t); resolve(r); });
      this.#waiters.set(id, list);
    });
  }

  // ---------------------------------------------------------------- pairings that have to be confirmed
  // WHY NO TIMER (review N8): the host used to remove a new device it had not seen online within 15 minutes. If the host's own link was down
  // at that moment, or it restarted, a perfectly good device was removed. Now nothing is ever removed automatically: a device that has not
  // finished joining stays listed as "pending" (status().unconfirmedJoins / pendingDevices) until it signs its first entry; if the pairing
  // really failed, the leftover is removed by hand. A device that never existed holds sealed copies of the secret nobody can open.
  /** Ask the relay who is connected now; every unconfirmed pairing whose device is among them is confirmed. */
  private async confirmOnline(): Promise<boolean> {
    if (!this.#relay || this.#sync.joins.length === 0) return false;
    try {
      const online = await this.#relay.presence();
      for (const d of online) this.confirmJoin(d);
      return true;
    } catch { return false; }
  }
  /** The new device was seen on the relay (or sent a verified frame): the pairing really happened. */
  private confirmJoin(dev: string): void {
    if (!this.#sync.joins.some((j) => j.dev === dev)) return;
    this.bg('save that a new device finished joining (it is confirmed again at the next reconnect)', this.#sync.removeJoin(dev));
  }

  /** After a start: finish what a previous run left half done (a pairing the relay accepted whose add may not have reached the log). */
  private async resume(): Promise<void> {
    for (const j of this.#sync.joins) {
      try {
        const entry = parseEntry(Buffer.from(j.entry, 'base64'));
        if (!this.roster.has(entry.id)) {
          await this.roster.append(entry);
          void this.publishRoster([entry]).catch((cause) => reportFailure({ what: 'send the updated device list to the other devices (it is offered again with the next change)', cause, where: 'mesh.roster' }));
        }
        if (this.roster.confirmedIds().has(j.dev)) await this.#sync.removeJoin(j.dev);
      } catch { await this.#sync.removeJoin(j.dev); }
    }
    this.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay());
  }

  /** Count what this device holds (chats and projects) for the combine-or-cancel screens of a join. Called before an invite is opened or a code is typed; a direct-carrier caller calls it itself. */
  async refreshHoldings(): Promise<void> {
    try {
      this.#holdings = this.o.holdings ? await this.o.holdings() : { chats: this.#rep ? (await this.chats()).length : 0, projects: null };
    } catch (cause) { reportFailure({ what: 'count what this device holds for the join screen (the counts are left out)', cause, where: 'mesh.service' }); this.#holdings = null; }
  }

  /** Host, DIRECT test carrier: start a typed-code invite. The code is returned to be SHOWN; it is not logged. */
  openPairing(room?: Buffer): { room: string; code: string } {
    if (!this.inSet()) throw new Error('not in a set');
    this.#host = this.makeHost();
    const o = this.#host.open(room);
    return { room: o.room.toString('hex'), code: o.code };
  }

  /**
   * Host, THROUGH THE RELAY: open a meeting point and return the typed code to show (the meeting part and the secret are
   * independent, see pair-flow.ts). The relay sees only the meeting id. Messages from each guest connection are fed to the
   * pairing host under its own connection name (`g<gen>`), so two strangers never share one exchange.
   */
  async openPairingViaRelay(): Promise<{ code: string; meeting: string }> {
    // WHY counted (review): between the relay being open and the meeting being recorded there are awaits; the idle close must not fire inside them and close the relay under an invitation that is being made
    this.#pairingStarting++;
    try { return await this.openPairingViaRelayNow(); } finally { this.#pairingStarting--; }
  }
  #pairingStarting = 0;
  private async openPairingViaRelayNow(): Promise<{ code: string; meeting: string }> {
    if (!this.inSet()) throw new Error('not in a set');
    await this.openRelay();   // a set of one has no relay connection until now
    if (!this.#relay || this.#relay.state !== 'ready') throw new Error('relay not connected');
    // WHY (crossing joins, security review finding 5): a device that is joining another set does not also take in a join; the two would each add the other and neither could ever finish
    if (this.#joiner || this.#merging) throw new JoinRefused('joining-another');
    this.closeHostMeeting();
    await this.refreshHoldings();
    const host = this.makeHost();
    // The secret is generated by the crypto library (Existing.openInvite); the meeting part is OURS and separate.
    const meetingPart = generateCode(MEETING_PART_LENGTH);
    const inv = host.open(utf8(meetingPart));
    const id = meetingIdFor(utf8(meetingPart)).toString('hex');
    const { ticket } = await this.#relay.meetOpen(id);
    const client = new MeetingClient({ url: this.o.relayUrl as string, id, role: 'host', ticket, log: this.o.log });
    const lifetime = setTimeout(() => this.closeHostMeeting(), Math.max(1000, inv.invite.expiresAt - this.now()));
    lifetime.unref?.();
    this.#host = host;
    this.#hostMeeting = { client, gen: 0, timer: lifetime };
    client.on('peer', (p: { state: string; gen: number }) => {
      if (p.state === 'on') { if (this.#hostMeeting) this.#hostMeeting.gen = p.gen; }
      else host.dropConnection(`g${p.gen}`);
    });
    client.on('message', (m: { gen: number; bytes: Buffer }) => {
      if (this.#host !== host) return;
      // Async since two sets joining ends in a message (the joining person's yes) that builds the welcome and makes the add durable. Each message is still taken in order: onMessageAsync reads it before its first await.
      void (async () => {
        try {
          const r = await host.onMessageAsync(`g${m.gen}`, m.bytes);
          for (const out of r.out) client.send(out);
          const hm = this.#hostMeeting;
          if (r.done && hm && hm.client === client) setTimeout(() => { if (this.#hostMeeting === hm) this.closeHostMeeting(); }, 1500).unref?.();
        } catch (cause) { reportFailure({ what: 'handle a pairing message from the meeting (the pairing will not complete; the person can start it again)', cause, where: 'mesh.pairing' }); }
      })();
    });
    client.on('closed', () => { if (this.#hostMeeting?.client === client) this.closeHostMeeting(); });
    await client.connect();
    return { code: newTypedCode(inv.code, meetingPart).display, meeting: id };
  }
  /** Is this a device of the set now (not removed)? */
  isMember(devHex: string): boolean { return this.roster.activeDevices().some((d) => toHex(d.deviceId) === devHex); }
  /** Devices (hex ids) that are connected right now, over the relay or the same-wifi path. Each member is noted as just heard. WHY here: the Devices screen and the 30-day offer both need "who is on", and a device that has been connected for weeks has no recent 'on' event of its own. Never throws; a relay that cannot answer within 4 seconds is treated as not answering (and the offer then waits: presenceOkSince). */
  async devicesOnline(): Promise<string[]> {
    let ok = false;
    try {
      if (this.#base?.askWhoIsOn && this.#base.connected) {
        const r = this.#base.askWhoIsOn();
        r.catch(() => undefined /* benign: a late failure after the timeout below is already handled as "not answering" */);
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([r, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('presence timeout')), 4000); timer.unref?.(); })]).finally(() => clearTimeout(timer));
        ok = true;
      }
    } catch {
      /* benign: the 30-day offer waits (presenceOkSince is cleared below). A late answer is a busy link and says nothing about who is off: the list stands as it was */
    }
    const on = new Set(this.#onNow() ?? this.#direct?.peerIds() ?? []);
    this.#presenceOkSince = ok ? (this.#presenceOkSince ?? this.now()) : null;
    on.delete(toHex(this.id.deviceId));
    if (ok) this.seen.reachedRelay(RELAY_KEEPS_MS);
    for (const d of on) if (this.isMember(d)) this.seen.note(d);
    return [...on].filter((d) => this.isMember(d));
  }
  /** Since when the relay has been answering "who is on" (ms), or null. */
  presenceOkSince(): number | null { return this.#presenceOkSince; }
  /** True when this device was off for a day or more, or its clock went back, since it last ran. */
  downtimeSuspect(): boolean { return this.#downtimeSuspect; }
  /** What this device held when pairing last counted it (null = not counted yet). */
  holdingCounts(): HoldingCounts | null { return this.#holdings; }
  /** Close this device's open invitation (the person changed their mind; also what frees a device to join another set instead). */
  closeInvite(): void { this.closeHostMeeting(); }
  private closeHostMeeting(): void {
    const hm = this.#hostMeeting;
    if (!hm) return;
    this.#hostMeeting = null;
    clearTimeout(hm.timer);
    hm.client.close();
  }
  /** Host state the screen (and the rig) reads: what the pairing host has recorded for this invite (event names only). */
  pairingState(): { events: string[] } {
    return { events: [...(this.#host?.events ?? [])] };
  }
  /** The "Add this device?" prompt. `joining` is present when the new device already has a set of its own: every device that will end up together (read from its signed roster) and what it holds. */
  pairingPrompt(): { conn: string; name: string; platform: string; fingerprint: string; sas: string; joining?: JoiningInfo } | null {
    const p = this.#host?.prompt;
    return p ? { conn: p.conn, ...p.info } : null;
  }
  /** One message from a direct carrier. The joining person's yes is what builds the welcome, so the durable steps (relay, device list) run here. */
  async hostPairingMessage(conn: string, bytes: Buffer): Promise<Buffer[]> {
    return this.#host ? (await this.#host.onMessageAsync(conn, bytes)).out : [];
  }
  async hostPairingDecide(conn: string, approved: boolean): Promise<Buffer[]> {
    if (!this.#host) return [];
    const out = await this.#host.decide(conn, approved);
    const hm = this.#hostMeeting;
    // two sets joining: this yes only sent the OFFER, the meeting must stay open for the other person's answer
    if (hm && this.#host.events[this.#host.events.length - 1] !== 'offer-sent') {
      // Through the relay: send the answer (the welcome, or a refusal) to the guest, then end the meeting a moment later so it
      // is erased at the relay as soon as it has served. A pairing that did not complete still ends the meeting.
      try { for (const m of out) hm.client.send(m); } catch { /* benign: the guest closed the meeting before the answer; the pairing is over either way */ }
      setTimeout(() => { if (this.#hostMeeting === hm) this.closeHostMeeting(); }, 1500).unref?.();
    } else if (hm) {
      try { for (const m of out) hm.client.send(m); } catch { /* benign: the guest closed the meeting; the pairing is over */ }
    }
    return out;
  }

  /** Joiner: begin pairing with a typed code. Returns the first message for the pipe. A device that is already in a set (even a set of one) joins the host's set: its own set's roster goes to the host in the sealed hello (join-sets.ts). */
  joinStart(invite: { room: Buffer; code: string }): Buffer {
    if (this.inSet() && (this.#hostMeeting || this.#host?.prompt)) throw new JoinRefused('hosting-invite');
    const merge = this.inSet() ? { roster: [...this.roster.entries], counts: this.#holdings } : undefined;
    // WHY refused here: a device its own set has removed must not use someone else's pairing to look like a member of anything
    // (a relay that refuses this device while its own list still shows it is how a removed device finds out: that is a reason to refuse too, loudly)
    if (merge && (this.#removed || this.#relayRefusesMe || this.roster.isRemoved(this.id.deviceId))) throw new JoinRefused('removed-device');
    this.#merging = !!merge;
    this.#joiner = { j: new PairingJoiner(this.id, invite, { name: this.o.deviceName, platform: this.o.platform }, merge), identity: this.id };
    return this.#joiner.j.start();
  }
  /** Joiner: one message in, replies out. On success the pairing is made durable and the device goes live (or, joining two sets, the merge is decided and finished in the background). */
  async joinMessage(bytes: Buffer): Promise<{ out: Buffer[]; stage: string; sas?: string; done: boolean; failed?: string; offer?: MergeOffer; refusal?: { why: string; have: number; joining: number } }> {
    const jn = this.#joiner;
    if (!jn) return { out: [], stage: 'none', done: false };
    const out = jn.j.onMessage(bytes);
    const res = jn.j.result;
    this.#joinHostName = jn.j.hostName;
    if (res && res.ok) {
      if (this.#merging) {
        // TWO SETS JOINING: nothing is adopted the ordinary way. The merge is made durable (prepared) here; delivering the news to the companions and committing follow in the background.
        let handle: ReturnType<JoinFlow['adoptWelcome']>;
        try { handle = this.#join.adoptWelcome(res); await handle.prepared; }
        catch (e) {
          if (e instanceof JoinRefused) { this.#joiner = null; this.#merging = false; return { out, stage: 'failed', sas: res.sas, done: false, failed: `join-refused:${e.why}` }; }
          throw e;
        }
        this.#joiner = null; this.#merging = false;
        this.#joinState = { stage: 'merging', sas: res.sas, done: false };
        handle.done.then(() => { this.#joinState = { stage: 'done', sas: res.sas, done: true }; }, (cause) => { this.#joinState = { stage: 'failed', done: false, failed: cause instanceof JoinRefused ? `join-refused:${cause.why}` : 'merge-error' }; reportFailure({ what: 'finish joining two device sets', cause, where: 'mesh.join' }); });
        return { out, stage: 'merging', sas: res.sas, done: false };
      }
      await adoptPairing(res, this.keys, this.roster);
      this.#k = (await this.keys.load()) as MeshKeys;
      this.#joiner = null;
      await this.activate();
      return { out, stage: 'done', sas: res.sas, done: true };
    }
    return { out, stage: jn.j.stage, sas: jn.j.sas, done: false, failed: res && !res.ok ? res.why : undefined, offer: jn.j.offer, refusal: jn.j.refusal };
  }
  /** Joiner: the person gave up before it finished (the Devices screen's Cancel). Only meaningful BEFORE this person's yes was sent (the screen hides Cancel from then on); once the merge is under way (stage 'merging') it does nothing, because the other device may complete it. Safe when nothing is joining. */
  cancelJoin(): void {
    if (this.#joinState.stage === 'merging') return;
    if (!this.#joiner && !this.#joinMeeting) return;
    this.#joinMeeting?.close();
    this.#joiner = null; this.#merging = false;
    if (!this.#joinState.done) this.#joinState = { stage: 'failed', done: false, failed: 'declined-here' };
  }
  /** Joiner: what is asked once the other device's person said yes (compare the number; both device lists and what each side holds). Null before that. */
  joinPrompt(): { mine: { devices: ReturnType<typeof summarize>; counts: HoldingCounts | null }; host: MergeOffer; sas?: string } | null {
    const offer = this.#joiner?.j.offer;
    const v = this.roster.verified;
    if (!offer || this.#joiner?.j.stage !== 'await-agree') return null;
    return { mine: { devices: v ? summarize(v as RosterVerifier) : [], counts: this.#holdings }, host: offer, sas: this.#joiner.j.sas };
  }
  /** Joiner: this device's person's answer. Returns the message for the pipe (and sends it when the meeting is the relay's). No: both devices stay exactly as they were. */
  joinDecide(approve: boolean): Buffer[] {
    const jn = this.#joiner;
    if (!jn) return [];
    const out = jn.j.agree(approve);
    // WHY noted at once: from this yes on the screen says "Finishing" and offers no Cancel, because the other device may complete the join
    if (approve && out.length) this.#joinState = { ...this.#joinState, stage: 'await-welcome' };
    if (this.#joinMeeting) for (const m of out) this.#joinMeeting.send(m);
    if (!approve) { this.#joinState = { stage: 'failed', done: false, failed: 'declined-here' }; this.#joiner = null; this.#merging = false; this.#joinMeeting?.close(); }
    return out;
  }
  /**
   * Joiner, THROUGH THE RELAY: type the code, find the meeting, run the exchange. Returns once the meeting is joined; progress
   * (the matching number to show, done, failed) is read from joinStatus(). Throws MeshCryptoError('invalid-code') for a typo.
   */
  async joinWithCode(typed: string): Promise<void> {
    if (!this.o.relayUrl) throw new NoRelayConfiguredError();
    await this.openRelay();   // a set of one has no relay connection until now (a device in no set only remembers the ask)
    // WHY (crossing joins): a device that holds an open invitation for another device does not also join one (see openPairingViaRelay); the person closes one of the two
    if (this.inSet() && this.#hostMeeting) throw new JoinRefused('hosting-invite');
    const { meetingPart, secret } = parseTypedCode(typed);
    // WHY (a removed device can be paired again, design 2.4): a device that KNOWS it was removed, or that the relay turns away as a non-member, is in no set for pairing and joins the ordinary way with a new
    // identity (forgetRemovedSet). A device the relay refuses while its own list still shows it first asks again at once for the statement of its removal. A device that is connected and ACCEPTED is a member:
    // it joins the two-sets way with its identity kept. The person typing a code from a device they trust is the consent; the group still has to confirm ("Add this device?" and the matching number).
    if (this.inSet() && !this.removedHere() && this.#relayRefusesMe) await this.learnRemoval(2000);
    if (this.inSet() && (this.removedHere() || this.#relayRefusesMe || this.#groupRefuses)) await this.forgetRemovedSet();
    // a device already in a set joins the host's set (two sets joining) and keeps its identity: that identity IS its membership of its own set
    if (!this.inSet()) await this.freshIdentityForRetry();
    await this.refreshHoldings();
    this.#joinMeeting?.close();
    this.#joinState = { stage: 'connecting', done: false };
    this.#joinHostName = undefined;
    const first = this.joinStart({ room: utf8(meetingPart), code: secret });
    const client = new MeetingClient({ url: this.o.relayUrl, id: meetingIdFor(utf8(meetingPart)).toString('hex'), role: 'guest', log: this.o.log });
    this.#joinMeeting = client;
    // WHY one chain (flaky-test finding): messages used to be handled each in its own async task. The host sends its last message and then ends the meeting, so 'ended' could arrive while that last
    // message was still being worked on; the guest then wrote 'meeting-ended' (a person polling saw "Pairing did not finish") and a moment later the same message finished and said done.
    // Now messages are handled one after the other, and an end of the meeting is judged only after every message that came before it has been handled.
    let chain: Promise<void> = Promise.resolve();
    client.on('message', (m: { bytes: Buffer }) => {
      chain = chain.then(async () => {
        try {
          const r = await this.joinMessage(m.bytes);
          this.#joinState = { stage: r.stage, sas: r.sas, done: r.done, failed: r.failed, offer: r.offer, refusal: r.refusal };
          for (const out of r.out) client.send(out);
          if (r.done || r.failed || r.stage === 'merging') client.close();
        } catch (cause) {
          // WHY said out loud: this swallowed the real reason, so a failed pairing on a real run showed only "something went wrong" with nothing in the log to explain it
          reportFailure({ what: 'work out the next step of joining a device set (the join stops and can be started again)', cause, where: 'mesh.join' });
          this.#joinState = { stage: 'failed', done: false, failed: 'pairing-error' };
          client.close();
        }
      });
    });
    // The host ending the meeting before we finished means the pairing did not happen.
    const gone = (): void => { void chain.then(() => { if (!this.#joinState.done && !this.#joinState.failed && this.#joinState.stage !== 'merging') this.#joinState = { ...this.#joinState, failed: 'meeting-ended' }; }); };
    client.on('ended', gone);
    client.on('closed', gone);
    await client.connect();
    client.send(first);
  }
  /** WHY (review finding 1): a pairing that failed after the host wrote the add leaves this device's id banned in the set (a device id can
   *  never be added twice). A device that is not in a set owns nothing under its old identity, so a SECOND attempt starts with a new one. */
  private async freshIdentityForRetry(): Promise<void> {
    const marker = path.join(this.dir, 'join-attempted');
    if (await readFileIfExists(marker)) this.#k = await this.keys.update((k) => { k.identity = generateIdentity(); });
    await writeFileDurable(marker, Buffer.alloc(0));
  }
  joinStatus(): { stage: string; sas?: string; hostName?: string; done: boolean; failed?: string; offer?: MergeOffer; refusal?: { why: string; have: number; joining: number } } {
    return { ...this.#joinState, ...(this.#joinState.sas && this.#joinHostName ? { hostName: this.#joinHostName } : {}) };
  }

  private async publishRoster(entries: SignedEntry[]): Promise<void> {
    if (!this.#link) return;
    // a frame carrying a removal is wide: a removed device (and the other half of a mutual removal) must be able to read it
    const wide = entries.some((e) => e.kind === 'remove');
    await this.#link.sendDurable({ group: GROUP_ROSTER, kind: KIND_ROSTER, body: rosterBody(entries), wide, optional: !wide });
  }

  /** Test mode only: send a note to every device in the set. */
  async sendNote(text: string, to?: string): Promise<{ counter: number }> {
    if (!this.o.testMode) throw new Error('notes exist only in test mode');
    if (this.#removed || this.roster.isRemoved(this.id.deviceId)) throw new Error('removed from the set');
    if (!this.#link) throw new Error('not connected to a set');
    // line: true marks a chat line for the relay (30-day keep, may be released under pressure); roster frames are control data and are not marked.
    return this.#link.sendDurable({ group: GROUP_TEST_NOTE, kind: KIND_NOTE, body: noteBody(text), to: to ? Buffer.from(to, 'hex') : undefined, line: true });
  }

  /** Which notices this device has already shown, as keys: a bare device id = "added" (the file's original meaning, so an older file still reads right), `removed:<id>` = "removed". */
  private async readShownNotices(): Promise<string[]> {
    const file = path.join(this.dir, 'devices-shown.json');
    try { const raw = await readFileIfExists(file); if (raw) return (JSON.parse(raw.toString('utf8')) as unknown[]).filter((x): x is string => typeof x === 'string'); } catch (cause) { reportFailure({ what: 'read which devices this device has been told about (it lists them again)', cause, where: 'mesh.service' }); }
    return [];
  }
  /**
   * What happened to the set while this device was not the one doing it: "X was added by Y" and "X was removed by Y" (data only, no wording).
   * WHY each rule:
   *  - the adder/remover is the entry's SIGNER (the verifier's own fact), never a name carried inside the entry, so a paired device cannot make a notice
   *    say another device did it;
   *  - nothing the signer is THIS device (it did it and knows), and nothing about this device itself (a device added is told by the pairing screen; a
   *    device that was removed is not told here at all, it has its own treatment);
   *  - entries this device's own admission had already seen are history it joined into, not news (a new phone is not told about every device before it);
   *  - a device added and removed before this one heard of either is told only as removed;
   *  - void entries (a removal that lost a mutual removal, an add by a removed device) never happened and say nothing.
   * A notice stays listed until ackDeviceNotices names its key, so one not shown before a restart is shown after it.
   */
  async deviceNotices(): Promise<DeviceNotice[]> {
    const v = this.roster.verified;
    const self = toHex(this.id.deviceId);
    if (!v) return [];
    // WHY the removed device gets ONE notice of its own and nothing else: it is told who removed it, once, from the signed removal (never from the relay's say-so, which names nobody).
    // Until it holds that removal entry it cannot name anyone, so it says nothing rather than guess; a device that removed ITSELF knows and says nothing.
    // a removal this device holds only as a CHECKED STATEMENT from the relay's refusal (it never received the entry itself): the signer is named from the statement, exactly as from an entry
    if (this.#removedBy && !this.roster.isRemoved(this.id.deviceId)) {
      const key = `removed:${self}`;
      if (this.#removedBy === self || (await this.readShownNotices()).includes(key)) return [];
      return [{ key, kind: 'removed-here', device: self, name: v.devices.get(self)?.name ?? self.slice(0, 8), by: this.#removedBy, byName: v.devices.get(this.#removedBy)?.name ?? '' }];
    }
    if (this.roster.isRemoved(this.id.deviceId)) {
      const entry = this.roster.entries.find((e) => this.roster.removalIdsOf(self).includes(toHex(e.id)));
      const signer = entry ? v.facts.get(toHex(entry.id))?.signer : undefined;
      const key = `removed:${self}`;
      if (!entry || !signer || signer === self || (await this.readShownNotices()).includes(key)) return [];
      return [{ key, kind: 'removed-here', device: self, name: v.devices.get(self)?.name ?? self.slice(0, 8), by: signer, byName: v.devices.get(signer)?.name ?? '' }];
    }
    if (this.#removed) return [];
    const mine = this.roster.entries.find((e) => e.kind === 'add' && !v.facts.get(toHex(e.id))?.void && toHex(deviceIdFor((e.body as { signKey?: Uint8Array }).signKey ?? new Uint8Array(32))) === self);
    if (!mine) return [];
    const shown = new Set(await this.readShownNotices());
    const gone = this.roster.removedIds();
    const out: DeviceNotice[] = [];
    for (const e of this.roster.entries) {
      const f = v.facts.get(toHex(e.id));
      if (!f || f.void || (e.kind !== 'add' && e.kind !== 'remove') || f.signer === self || v.happenedBefore(e.id, mine.id)) continue;
      let device: string; let key: string;
      if (e.kind === 'add') {
        const signKey = (e.body as { signKey?: Uint8Array }).signKey;
        if (!signKey) continue;
        device = toHex(deviceIdFor(signKey));
        if (device === f.signer || device === self || gone.has(device)) continue;
        key = device;
      } else {
        const target = (e.body as { target?: Uint8Array }).target;
        if (!target) continue;
        device = toHex(Buffer.from(target));
        if (device === self || device === f.signer) continue;
        key = `removed:${device}`;
      }
      if (shown.has(key) || out.some((o) => o.key === key)) continue;
      out.push({ key, kind: e.kind === 'add' ? 'added' : 'removed', device, name: v.devices.get(device)?.name ?? device.slice(0, 8), by: f.signer, byName: v.devices.get(f.signer)?.name ?? f.signer.slice(0, 8) });
    }
    return this.asFollowed(out, shown, v);
  }
  /** WHY one notice instead of several "added" ones for a device that FOLLOWED a join (nobody touched it): DECISIONS round 3 Q-14, a window with the names. */
  private async asFollowed(out: DeviceNotice[], shown: ReadonlySet<string>, v: { devices: ReadonlyMap<string, { name: string }> }): Promise<DeviceNotice[]> {
    const self = toHex(this.id.deviceId);
    const followed = await this.#join.joined();
    const flag = followed ? `followed:${followed.toSet}` : '';
    if (!followed || shown.has(flag)) return out;
    const names = this.roster.activeDevices().filter((d) => toHex(d.deviceId) !== self).map((d) => d.name);
    if (names.length === 0) return out;
    const alsoAck = out.filter((o) => o.kind === 'added').map((o) => o.key);
    return [...out.filter((o) => o.kind !== 'added'), { key: flag, kind: 'followed', device: self, name: '', names, alsoAck, by: followed.by, byName: v.devices.get(followed.by)?.name ?? '' }];
  }
  /**
   * A removed device is handed, by the relay's refusal, the signed add and remove statements up to its own removal (removal-chain.ts). It is NEVER taken on the relay's word: the chain must check out with
   * signatures alone against the keys this device's own roster already trusts. A forged, cut-down, reordered or over-long chain fails and changes nothing (the relay's refusal then stays what it was: a named
   * "refused while listed"). Nothing newer than the removal is read, so this learns nothing else.
   */
  private async takeRemovalStatement(st: unknown): Promise<void> {
    // WHY: while the device is leaving the set (forgetRemovedSet), a statement from the relay must write nothing. It would save removal.json for the identity being thrown away; if that save landed after
    // the cleanup had removed the note, the fresh identity would start up believing it was removed. (Also what made the number of file operations of a leave differ from run to run.)
    if (this.#switching) { this.o.log('removal-statement-ignored-leaving'); return; }
    if (this.#removed || !this.#k.setId) return;
    // WHY: a statement that arrives while the relay is ACCEPTING this device contradicts itself (it is a member there): it is not believed, and nothing is marked
    if (this.#relay?.state === 'ready') { this.o.log('removal-statement-ignored-relay-accepts-this-device'); return; }
    try {
      const trusted = new Map<string, Buffer>();
      for (const d of this.roster.activeDevices()) trusted.set(toHex(d.deviceId), d.signKey);
      const verdict = checkRemovalChain({ room: this.#k.setId, self: this.id.deviceId, trusted, chain: (st as { chain?: unknown } | null)?.chain });
      if (!verdict.ok) { this.#removalRefused = verdict.why; this.o.log('removal-statement-not-believed', { why: verdict.why }); return; }
      this.#removalRefused = null;
      this.#removedBy = verdict.by;
      this.#removedBelieved = true;
      this.#removed = true;
      this.roleOffNow('removed');
      this.#relayRefusesMe = false; // it is known now, not a refusal it keeps retrying
      // WHY the link stays up where there is a same-wifi path: this removal is only what the relay handed over and can be false, and the other devices on this network know better. A device that really was
      // removed gets nothing there: the others refuse it, and they hold a newer secret.
      if (!this.#direct) await this.#link?.stop();
      await writeFileDurable(path.join(this.dir, 'removal.json'), Buffer.from(JSON.stringify({ by: verdict.by })), 0o600);
      // WHY: the device may have started leaving while that save was in flight; the cleanup of the leave may already have passed this file, so take it away again (it belongs to the identity being dropped)
      if (this.#switching) await fs.promises.rm(path.join(this.dir, 'removal.json'), { force: true });
      this.o.log('removed-statement-verified');
      this.o.onRosterChange?.(); // WHY: tell the open windows (see the relay 'removed' event above)
    } catch (cause) { reportFailure({ what: 'check the statement that this device was removed (it is not believed)', cause, where: 'mesh.service' }); }
  }
  /** The device was refused by the relay while its own list shows it: connect again at once and wait a moment for the statement of its removal (used when a person tries to join another set). */
  private async learnRemoval(ms: number): Promise<void> {
    this.#relay?.retryNow();
    const t0 = Date.now();
    while (!this.#removed && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50));
  }
  /**
   * WHY a believed removal heals: the chain is checked with signatures, but a hostile relay can leave out a statement (a member removed while this device was away) and so present a removal that never happened. A
   * believed removal therefore never destroys anything and never sticks: it shows the notice and marks the device removed, the relay is asked again slowly, and the moment it accepts this device as a member
   * again the mark, the note on disk and the notice are dropped and the device carries on. Only the person's own Join leaves the set (forgetRemovedSet).
   */
  private async healRemoval(): Promise<void> {
    if (!this.#removedBelieved) return;
    this.#removed = false; this.#removedBy = null; this.#removedBelieved = false; this.#removalRefused = null;
    await fs.promises.rm(path.join(this.dir, 'removal.json'), { force: true });
    this.o.log('removal-withdrawn');
    await this.restartLive(); // the link was stopped when the removal was believed
    // WHY a second line: the first comes before the link is rebuilt; this one says the device is whole again (a caller or a test that wants to use the link waits for it)
    this.o.log('removal-healed');
  }
  /**
   * A device whose person Joins while it KNOWS it was removed (a checked statement, a removal in its own log), or while the relay turns it away as a non-member (removed with nothing to check, never listed, or a
   * group erased or retired), is "not in any set" for pairing: its old keys are dropped, it gets a NEW identity (the old key stays removed for ever and can never come back), the old device list is put away,
   * and it joins the ordinary way, as a new member that a device of the group confirms ("Add this device?" and the matching number). What it holds stays: the chat store, the copy of each chat and the chat
   * files are not touched. WHY dropping the secret is safe even if the relay lied: a wrongly believed removal costs a re-pair, never data, and the old secret must not be reused. ONE commit point: the key file (new
   * identity, no set); everything after it is cleanup that runs again after a kill (start()). Only the PUBLIC parts of the old identity and the old device list are kept (under sets/<old id>/).
   */
  async forgetRemovedSet(): Promise<void> {
    if (!this.#k.setId || !(this.removedHere() || this.#relayRefusesMe || this.#groupRefuses)) throw new Error('this device was not removed or turned away');
    this.#switching = true; this.#stopped = true;
    this.roleOffNow('left-set');
    await this.shutdownLive();
    const old = toHex(this.#k.setId);
    const arch = path.join(this.dir, 'sets', old);
    await ensureDir(arch);
    await writeFileDurable(path.join(arch, 'old-identity.json'), Buffer.from(JSON.stringify({ deviceId: toHex(this.id.deviceId), signKey: toHex(this.id.signKey), agreeKey: toHex(this.id.agreeKey) })), 0o600);
    this.#k = await this.keys.update((k) => { k.identity = generateIdentity(); k.setId = null; k.secrets = new Map(); k.stmts = new Map(); });
    await this.finishForget(old);
    this.#removedBy = null; this.#removedBelieved = false; this.#groupRefuses = false;
    await this.restartLive();
    this.o.log('left-removed-set', { was: old.slice(0, 8) });
  }
  /** After the commit of forgetRemovedSet (and at start): put the old device list away, drop what only meant something in the old set. Safe to run again. */
  private async finishForget(oldHex: string | null): Promise<void> {
    const live = path.join(this.dir, 'roster.log');
    if (await readFileIfExists(live)) {
      const r = new RosterStore(this.dir, this.o.now);
      await r.load();
      const id = oldHex ?? (r.size > 0 ? toHex(setIdFor(asMap(r.entries[0].body, 'add').signKey as Buffer)) : 'unknown');
      const arch = path.join(this.dir, 'sets', id);
      await ensureDir(arch);
      await fs.promises.rename(live, path.join(arch, 'roster.log'));
      await syncDir(this.dir);
    }
    for (const f of ['link-state.bin', 'relay-sync.json', 'removal.json', 'reissue-removals.json', 'moves.json']) await fs.promises.rm(path.join(this.dir, f), { force: true });
    // WHY the version-id base is forgotten: chats copied from now on take their ids from the set this device joins next, which can be another set
    await fs.promises.rm(path.join(this.dir, 'feed', 'base-set-id'), { force: true });
  }
  /** True when this device has been removed from its set: the signed roster says so, or the relay no longer lists it. The Devices screen then shows the not-paired view. */
  removedHere(): boolean { return this.#removed || this.roster.isRemoved(this.id.deviceId); }
  /** The device has shown these notices to its person (keys from deviceNotices): they are not listed again. One at a time and written whole-file-atomically, so a kill leaves the old list or the new one. */
  ackDeviceNotices(keys: string[]): Promise<void> {
    const p = this.#ackChain.then(async () => {
      const shown = await this.readShownNotices();
      await writeFileDurable(path.join(this.dir, 'devices-shown.json'), Buffer.from(JSON.stringify([...new Set([...shown, ...keys])])), 0o600);
    });
    this.#ackChain = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed write from blocking the next */
    return p;
  }
  #ackChain: Promise<void> = Promise.resolve();

  /** When this device last heard ANY other device of its set, if that is longer ago than the relay keeps things (null otherwise, or when there is none). WHY: a device that was away that long
   *  may find that its set moved and the note saying so is gone; its person then has to be told to pair it again, instead of it sitting there silently (data only; the words are the screen's). */
  private othersSilentSince(): number | null {
    const others = this.inSet() ? this.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((d) => d !== toHex(this.id.deviceId)) : [];
    const last = Math.max(0, ...others.map((d) => this.seen.get(d) ?? this.seen.firstSeen(d)));
    return others.length > 0 && last > 0 && this.now() - last > RELAY_KEEPS_MS ? last : null;
  }
  /** True when this device itself was away longer than the relay keeps things and has heard nobody since. */
  disconnectedTooLong(): boolean { return this.seen.longGap && this.othersSilentSince() !== null; }
  /** Who moved this device into the set it is in, or null (data for the "devices joined" notice). */
  joinedBy(): ReturnType<JoinFlow['joined']> { return this.#join.joined(); }

  /** Run roster operations one at a time (two removals at once would race on the generation number and on the log heads). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.#opChain.then(fn, fn);
    this.#opChain = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed operation from blocking the chain */
    return p;
  }

  /**
   * Remove a device. See the header for the five steps. Answers 'done' when the removal bundle is out, the new generation adopted AND the
   * relay has cut the device off; 'pending' when any of that is still outstanding after `removeWaitMs` (it keeps going in the background and
   * after a restart; `status().removalsPending` lists it). Throws only for what can never work (not in a set, unknown device).
   *
   * POLICY (product owner's decision, not changed here): ANY member may remove ANY other member, the set's first device and itself included.
   * The design says all devices are equal; the cost is that one compromised device can remove the others. tests pin this on purpose.
   */
  removeDevice(targetHex: string): Promise<RemovalOutcome> {
    return this.serial(() => this.removeDeviceNow(targetHex));
  }
  private async removeDeviceNow(targetHex: string): Promise<RemovalOutcome> {
    if (!this.#link || !this.#k.setId || !this.#core) throw new Error('not in a set');
    if (!/^[0-9a-f]{32}$/.test(targetHex)) throw new Error('bad device id');
    const target = Buffer.from(targetHex, 'hex');
    if (!this.roster.activeDevices().some((d) => d.deviceId.equals(target))) throw new Error('not an active device');
    const entry = makeRemoveEntry(this.id, target, seenForNextEntry(this.roster.entries, this.id.deviceId), this.now());
    // Queue for the relay BEFORE the log write (a kill between the two leaves an id with no entry, which the queue drops), then write.
    const id = toHex(entry.id);
    this.#queueingEntry++;
    try { await this.#sync.enqueue(id); await this.roster.append(entry); } finally { this.#queueingEntry--; }
    this.#settled.delete(id);
    this.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay());
    // The new shared secret is made by whoever's turn it is (device-core.ts), not necessarily this device: nothing here waits on a bundle
    // being sent, so a removal can no longer block later operations (review N12).
    void this.publishRoster([entry]).catch((cause) => reportFailure({ what: 'send the updated device list to the other devices (it is offered again with the next change)', cause, where: 'mesh.roster' }));
    await this.afterChange(true);
    const wait = this.o.removeWaitMs ?? 10_000;
    const relay = await this.waitForRelay(id, wait);
    const t0 = Date.now();
    while (this.#core.currentLabel() === null && Date.now() - t0 < wait) await new Promise((r) => setTimeout(r, 15));
    return relay === 'ok' && this.#core.currentLabel() !== null ? 'done' : 'pending';
  }

  /** Operator action: read every group again from the start (a damaged or poisoned read position). Already-applied frames stay refused as replays. */
  async resetReadPosition(): Promise<void> {
    await this.#link?.resetReadPosition();
  }

  /** Rig only: take this device off the relay (or back on) without stopping the process. */
  setOffline(offline: boolean): void {
    this.#offline = offline;
    if (offline) this.#relay?.stop();
    else this.#relay?.start();
  }

  /** Targets of removals recorded here that the relay has not accepted yet, or whose new shared secret is not held yet. */
  private removalsPending(): string[] {
    const out = new Set<string>();
    for (const id of this.#sync.pending) {
      const e = this.roster.entryById(Buffer.from(id, 'hex'));
      if (e?.kind === 'remove') out.add(toHex(Buffer.from((e.body as { target: Uint8Array }).target)));
    }
    return [...out];
  }

  /** Is a relay server set up at all in this build? Without one no pairing can ever work, and a screen should say that instead of blaming the other device. */
  hasRelayServer(): boolean { return !!this.o.relayUrl; }

  status(): MeshStatus {
    const removed = this.roster.removedIds();
    return {
      deviceId: toHex(this.id.deviceId),
      inSet: this.inSet(),
      keystore: this.keys.kind,
      relay: this.#relay?.state ?? 'none',
      rosterCount: this.roster.size,
      rosterIds: this.roster.entries.map((e) => toHex(e.id).slice(0, 12)),
      activeDevices: this.roster.activeDevices().map((d) => toHex(d.deviceId)),
      removedDevices: [...removed],
      generations: [...this.#book.held.keys()].sort((a, b) => a - b),
      currentGeneration: this.#core?.currentLabel() ?? null,
      pendingDevices: this.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((d) => !this.roster.confirmedIds().has(d)),
      parkedEntries: this.#core?.parked.size ?? 0,
      inbox: this.inbox.length,
      repairedTailBytes: this.roster.repairedTailBytes,
      parkedRoster: this.#link?.waitingCount ?? 0,
      rejections: this.#link?.rejections() ?? { counts: {}, recent: [] },
      waitingFrames: this.#link?.waitingCount ?? 0,
      removalsPending: this.removalsPending(),
      relayPending: this.#sync.pending.length,
      holding: this.#relay?.holding ?? null,
      relayRefusesListedDevice: this.#relayRefusesMe,
      groupRefusesThisDevice: this.#groupRefuses,
      directPeers: this.#direct?.peerIds() ?? [],
      relayRefusals: Object.fromEntries(this.#refusals),
      flaggedDevices: [...this.roster.flagged],
      rosterRejected: Object.fromEntries(this.#rosterRejected),
      rosterHeadroom: this.roster.headroom,
      unconfirmedJoins: this.#sync.joins.map((j) => j.dev),
      rosterGaps: this.#rosterGaps,
      doorbells: this.#doorbells,
      keeper: this.#keeperOn,
      keepers: this.keepers(),
      waitingForSuperHost: this.waitingForSuperHost(),
      waitingFor: this.waitingFor(),
      fallbackOff: this.#fallbackOff,
      leftInOldSet: this.#join.leftBehind(),
      removedInviters: this.#join.removedInviters(),
      superHostStoodDown: this.#stoodDown,
      othersSilentSince: this.othersSilentSince(),
      removalNotBelieved: this.#removalRefused,
    };
  }
}

