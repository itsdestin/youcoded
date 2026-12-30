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
//  * A device's roster entries are durable in the group file (keystore.ts) the moment they are made. Nothing else has to survive a crash: the heads every device
//    repeats let any member that holds an entry another lacks send it, and entries that arrive before what they rest on are parked and asked for.
//  * A REMOVAL: the signed `remove` entry is written to the list in the same save that queues it for the relay, then published. The next shared secret is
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
import { isNewestKind } from './newest';
import path from 'path';
import { toHex } from './crypto/bytes';
import { type HoldingCounts } from './crypto/pairing';
import { type Discovery } from './direct/discovery';
import type { Knock } from './direct/knock';
import { FrameReject, Link, type Carrier, type LinkFrame } from './link';
import { type ChatRoot } from './chat-feed';
import { GROUP_NEW_CHAT, isNewChatKind } from './new-chat';
import { AutomationsPort, GROUP_AUTOMATION, isAutomationKind } from './automations-port';
import { GROUP_MOVE, isMoveKind } from './move-chat';
import { CONTROL_KINDS } from './control';
import { type BecomeHostResult, type BesideInfo } from './become-host';
import { type Fs } from './store/fsio';
import { chatGroup, realClock, type Clock } from './replicator/ctx';
import { MeshKeyStore, type SecretSealer } from './keystore';
import { RosterStore } from './roster-store';
import { ensureDir } from './fs-durable';
import type { SwitchStep } from './join-flow';
import type { MoveHostApp } from './move-bridge';
import { KIND_WHERE } from './direct/where';
import { GROUP_ROSTER, GROUP_TEST_NOTE } from './wire';
import { reportFailure } from '../report-failure';
import { MeshFilesTransport } from './files/transport';
import { setCarrierPrograms } from './files/git-run';
import { FETCH_KINDS, GROUP_FETCH } from './files/fetch-wire';
import { GROUP_WATCH } from './watch';
import { MeshProjects } from './service-projects';
import { MeshDevices } from './service-devices';
import { MeshChats } from './service-chats';
export type { RemoteCopy } from './service-chats';
export { MAX_RENAME_CHARS, NoRelayConfiguredError } from './service-devices';

type MeshLog = (event: string, fields?: Record<string, string | number | boolean>) => void;
export interface MeshServiceOptions {
  /** This device's home folder (boot-hook.ts passes it: the mesh code itself never asks the system for it, tests/mesh/home-guard.test.ts). Needed by "copy this chat's project" to place a copy; without it that is off. */
  homeFolder?: string;
  /** Moves a file to the system trash (boot-hook.ts passes Electron's `shell.trashItem`; the headless build has its own). Files other devices delete here go through it; without it they go to the project's holding place. */
  trashItem?: (absPath: string) => Promise<void>;
  /** Told before another device's change replaces a project file (MeshProject's `replaced`). */
  replacedFile?: (absPath: string) => Promise<void>;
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
  sessions?: Pick<MoveHostApp, 'hasSession' | 'replyRunning' | 'messageWaiting' | 'pauseWaiting' | 'resumeWaiting' | 'endSession' | 'dropUnsent' | 'watchedWaiting' | 'takeInWaiting' | 'needsUpdate'>;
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
  /** Take a folder off this device's project list (a project that was found somewhere else). */
  unlistProject?: (folder: string) => void;
  /** The folders inside YouCoded/Projects, synced or not: each is listed on the other devices. */
  managedProjects?: () => string[];
  /** When the person last used a folder (ms), for the project list on their other devices. */
  folderUsedAt?: (folder: string) => number | undefined;
  /** The name this device's project list shows for a folder, and the way to change it. */
  projectNickname?: { get(folder: string): string | undefined; set(folder: string, name: string): void };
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
  /** Tells this service the computer is about to sleep: what a device that is off lacks of a project is stored now (never holding the sleep up). Returns the way to stop listening. */
  sleepEvents?: (cb: () => void) => () => void;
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
  direct?: { env: NodeJS.ProcessEnv; /** TESTS ONLY: allow 127.x */ allowLoopback?: boolean; port?: number; discovery?: Discovery | null; knock?: Knock | null; bindHosts?: string[]; /** TESTS ONLY: false = never tell the others where this one listens */ tell?: boolean };
}
const DATA_BYTES = 8 * 1024;
const carriesData = (v: unknown): boolean => (typeof v === 'string' || v instanceof Uint8Array ? v.length >= DATA_BYTES : !!v && typeof v === 'object' && Object.values(v instanceof Map ? Object.fromEntries(v) : v).some(carriesData));

/** A pairing was asked for while no relay address is set (a typed error, so callers never match on its words). */
/** The failures a service that is finishing for good is expected to see (a store or link that was closed under it): not the others, which stay reported. */
export const endOfService = (cause: unknown): boolean => /\b(closed|stopped|not connected)\b/i.test(cause instanceof Error ? cause.message : String(cause ?? ''));

const NOT_SENT_AFTER_MS = 10_000;

export class MeshService {
  readonly dir: string;
  readonly keys: MeshKeyStore;
  readonly roster: RosterStore;
  link: Link | null = null;
  readonly clock: Clock;
  stopped = false;
  /** Set ONLY by stop() (never by a live restart, a quiesce or a set switch, which also set #stopped for a moment): this service is finished for good. */
  closedForGood = false;
  /** A set switch is committing: nothing may write the old set's secrets into the group file any more. */
  switching = false;
  /** stop() was called: nothing scheduled earlier may run any more. */
  halted = false;
  readonly o: MeshServiceOptions;
  readonly projectOwner: MeshProjects;
  readonly deviceOwner: MeshDevices;
  readonly chatOwner: MeshChats;
  /** What the automations engine asks of the Mesh. */
  readonly automations = new AutomationsPort(this);
  constructor(opts: MeshServiceOptions) {
    // WHY one clock: a test that moves time by hand must move every timer of this service together (a day offline is one jump); with no clock given everything is as it was.
    this.clock = opts.clock ?? realClock;
    this.o = opts.clock && !opts.now ? { ...opts, now: () => (opts.clock as Clock).now() } : opts;
    const o = this.o;
    this.dir = path.join(o.userData, 'mesh');
    this.keys = new MeshKeyStore(this.dir, o.sealer);
    this.roster = new RosterStore(this.keys, o.now);
    this.projectOwner = new MeshProjects(this);
    this.deviceOwner = new MeshDevices(this);
    this.chatOwner = new MeshChats(this);
  }
  async start(): Promise<void> {
    // WHY here and undone in stop(): the git runner is shared by the whole process, so only a device that said "no programs" turns it off, and only while this service lives
    if (this.o.canRunPrograms === false) { setCarrierPrograms(false); this.#setPrograms = true; }
    // WHY before anything is created: a keeper without the chat store would pass for a keeper in the roster of an owner who trusts it to hold every chat while the laptop sleeps. Loud and named, nothing written.
    // WHY only the chat store is asked for (phase 2): the app now turns the role on from a screen, in a normal build too; testMode used to be required only because no other way to be a keeper existed
    if (this.o.keeper && !this.o.replicator) { this.o.log('keeper-refused', { reason: 'no-chat-store' }); throw new Error('keeper-needs-chat-store'); }
    await ensureDir(this.dir);
    await this.deviceOwner.load();
    // WHY inside the existing fences: a set of one makes keys, a roster entry and (through activate) the chat store; none of that may exist for a user who has not switched the mesh on AND the replicator, so the
    // option is honoured only with test mode and the replicator flag, exactly like the store itself
    if (!this.inSet() && this.o.setOfOne === true && this.o.replicator) await this.createSet();
    if (this.inSet()) await this.activate();
    this.o.log('started', { inSet: this.inSet(), keystore: this.keys.kind });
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
    await this.chatOwner.stop();
    await this.projectOwner.stop();
    await this.chatOwner.closeStore();
    await this.deviceOwner.stopLink();
    this.projectOwner.stopFiles();
    await this.deviceOwner.stop();
    this.projectOwner.release();
  }
  /** WHY: a background step that fails (a full disk during a save) is reported, never left as an unhandled rejection, which Node can treat as a crash. Nothing is lost: each such step runs again by itself. */
  bg(what: string, p: Promise<unknown>): void {
    // WHY nothing is reported once this service has stopped (live run 10: about 70 "closed" lines at every start): work that was still running when the service was stopped (the trial start of the switch-over stops its first copy within a moment) finds its store closed; that is the expected end of that work, and the next start does it again from what is saved
    void p.catch((cause) => { if (this.closedForGood && endOfService(cause)) return; reportFailure({ what, cause, where: 'mesh.service' }); });
  }
  /** The log the control and host steps get: a step that fails because this service has stopped is an expected end, not a failure line. */
  quietWhenStopped = (e: string, f?: Record<string, string | number | boolean>): void => { if (this.closedForGood && (e === 'host-duty-failed' || e === 'control-step-failed') && endOfService(f?.reason)) return; this.o.log(e, f); };

  /**
   * A set switch finished on disk (join-sets.ts): forget every part of the old set and go live on the new one. The folders of the chat store, the replicator and the chat
   * feed are NOT touched: they hold the user's chats and are the same on both sides of the switch.
   */
  /** Set while the store is put away to be opened again; readers wait for it. */
  restarting: Promise<void> | null = null;
  #reopened: (() => void) | null = null;
  holdReaders(): void { this.restarting ??= new Promise<void>((done) => { this.#reopened = done; }); }
  private releaseReaders(): void { this.#reopened?.(); this.#reopened = null; this.restarting = null; }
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
    this.chatOwner.reset();
    this.projectOwner.reset();
    this.switching = false;
    this.stopped = false;
    // (a device that left a set it was removed from is in no set now: nothing to start)
    if (!this.inSet()) return;
    await this.activate();
    // a stop that came while the live parts were starting: stop them again, so nothing is left running
    if (this.halted) { this.stopped = true; await this.shutdownLive(); return; }
    this.o.log('switched-set', { setId: toHex(this.deviceOwner.k.setId as Buffer).slice(0, 8) });
  }
  /** What quitting looks at before it goes (quit-sync.ts). */
  quitPort(): import('./quit-sync').QuitSyncPort {
    const carrier = (): Carrier | null => this.deviceOwner.pathCarrier ?? this.deviceOwner.base;
    return { dir: this.dir, oneDevice: () => !this.inSet() || this.isSetOfOne(), poke: () => { this.projectOwner.flushFiles(); return this.chatFeedPoke(); }, waiting: () => (this.link?.unsentLines() ?? 0) + this.projectOwner.filesUnsent(), filesLeft: () => this.projectOwner.filesUnsent() > 0, connected: () => carrier()?.connected === true,
      nobodyToReach: async () => (!this.o.relayUrl || !(await this.cloudCaching())) && this.keepers().length === 0 && !carrier()?.peersOn?.().length };
  }
  /** Are this chat's newest lines still only on this computer? WHY not at once: a line just written is always on its way for a moment. */
  chatNotSent(chatId: string): boolean {
    const setId = this.deviceOwner.k.setId as Buffer | undefined;
    return !!setId && !!this.link?.unsentFor(chatGroup(setId, chatId), NOT_SENT_AFTER_MS);
  }
  /** How many durable frames the link holds in memory waiting for a connection (a set of one keeps none). */
  outboxFrames(): number { return this.link?.outboxSize() ?? 0; }
  /** Messages and holds this device sent in the relay's current window (file pieces share it). */
  sendWindow(): { messages: number; holds: number } { return this.link?.budget.used() ?? { messages: 0, holds: 0 }; }
  now(): number {
    return (this.o.now ?? Date.now)();
  }

  // ---------------------------------------------------------------- going live
  /** Set by the app once the Mesh has started: going live can also fail later (a set switch, the server connection reopening), and then the whole Mesh goes down as when it fails at app start. */
  onLiveFailed: ((cause: unknown) => void) | null = null;
  async activate(): Promise<void> {
    try { await this.goLive(); } catch (e) { this.onLiveFailed?.(e); throw e; }
  }
  private async goLive(): Promise<void> {
    if (this.link || this.stopped) return;
    const setId = this.deviceOwner.k.setId as Buffer;
    const link = await this.deviceOwner.start(setId);
    if (!link) return;
    this.link = link;
    await this.link.start(this.o.testMode ? [GROUP_ROSTER, GROUP_TEST_NOTE] : [GROUP_ROSTER]);
    if (this.o.replicator) await this.chatOwner.start(setId, this.link);
    this.deviceOwner.run();
  }
  async onFrame(f: LinkFrame): Promise<void> {
    if (carriesData(f.body) && this.roster.signKeyFor(f.header.from)) this.deviceOwner.heardAt.set(toHex(f.header.from), Date.now());
    if (f.header.kind === KIND_WHERE) { this.requireMember(f); this.deviceOwner.onWhere(f.header.from, f.body); return; }
    // the replicator's own kinds (all start with `rep.`) belong to it; with no replicator running they are ignored like any unknown kind
    if (f.header.kind.startsWith('rep.')) { this.requireMember(f); return this.chatOwner.repNow?.onFrame(f); }
    // watching frames (live lane, group `live`): the host router and the watcher's proxies; with watching not running they are ignored like any unknown kind
    // "run it there" frames (move-chat.ts): own group, own kinds; ignored when watching is not running like any unknown kind
    if (f.group === GROUP_NEW_CHAT && isNewChatKind(f.header.kind)) { this.requireMember(f); await this.chatOwner.newChats?.onFrame(f); return; }
    if (f.group === GROUP_AUTOMATION && isAutomationKind(f.header.kind)) { this.requireMember(f); await this.automations.onFrame(f); return; }
    if (f.group === GROUP_MOVE && isMoveKind(f.header.kind)) { this.requireMember(f); await this.chatOwner.mover?.onFrame(f); return; }
    if (f.group === GROUP_WATCH) { this.requireMember(f); await this.chatOwner.watching?.onFrame(f); return; }
    // project-files frames (`files.*`): the carrier of the project this device holds; ignored when project files are not running
    if (MeshFilesTransport.handles(f.header.kind)) {
      this.requireMember(f);
      // (a stored change read before project files start waits for them)
      if (!this.projectOwner.files && f.seq && this.o.files) throw new Error('project files are not running yet');
      await this.projectOwner.files?.handleFrame(f); return;
    }
    // "copy this chat's project" frames (`fetch.*`, live): the answering side and the asking side; ignored when project files are not running
    if (f.group === GROUP_FETCH && FETCH_KINDS.has(f.header.kind)) { this.requireMember(f); await this.projectOwner.onFrameFetch(f); this.chatOwner.side?.onFrame(f); return; }
    if (isNewestKind(f.header.kind)) { this.requireMember(f); await this.chatOwner.newest?.onFrame(f); return; }
    // control-log frames (`ctl.`) belong to the control log; with it not running they are ignored like any unknown kind
    if (CONTROL_KINDS.has(f.header.kind)) { this.requireMember(f); await this.chatOwner.ctl?.onFrame(f); await this.chatOwner.records?.onFrame(f); return; }
    await this.deviceOwner.onFrame(f);
  }
  /** Frames from a device this set has removed are refused. */
  requireMember(f: LinkFrame): void { if (!this.roster.signKeyFor(f.header.from)) throw new FrameReject('signer-removed'); }

  // ---------------------------------------------------------------- projects: what the app and the tests reach on the service
  superHostWaitingProjects(...a: Parameters<MeshProjects['superHostWaitingProjects']>) { return this.projectOwner.superHostWaitingProjects(...a); }
  superHostStatus(...a: Parameters<MeshProjects['superHostStatus']>) { return this.projectOwner.superHostStatus(...a); }
  newerFilesElsewhere(...a: Parameters<MeshProjects['newerFilesElsewhere']>) { return this.projectOwner.newerFilesElsewhere(...a); }
  filesOffReason(...a: Parameters<MeshProjects['filesOffReason']>) { return this.projectOwner.filesOffReason(...a); }
  largeFiles(...a: Parameters<MeshProjects['largeFiles']>) { return this.projectOwner.largeFiles(...a); }
  missingAt(...a: Parameters<MeshProjects['missingAt']>) { return this.projectOwner.missingAt(...a); }
  largeFile(...a: Parameters<MeshProjects['largeFile']>) { return this.projectOwner.largeFile(...a); }
  projectShared(...a: Parameters<MeshProjects['projectShared']>) { return this.projectOwner.projectShared(...a); }
  projectNeedsSync(...a: Parameters<MeshProjects['projectNeedsSync']>) { return this.projectOwner.projectNeedsSync(...a); }
  recheckAbsent(...a: Parameters<MeshProjects['recheckAbsent']>) { return this.projectOwner.recheckAbsent(...a); }
  syncPersonalPages(...a: Parameters<MeshProjects['syncPersonalPages']>) { return this.projectOwner.syncPersonalPages(...a); }
  syncPersonalFiles(...a: Parameters<MeshProjects['syncPersonalFiles']>) { return this.projectOwner.syncPersonalFiles(...a); }
  syncSpecialists(...a: Parameters<MeshProjects['syncSpecialists']>) { return this.projectOwner.syncSpecialists(...a); }
  syncThemes(...a: Parameters<MeshProjects['syncThemes']>) { return this.projectOwner.syncThemes(...a); }
  registerProject(...a: Parameters<MeshProjects['registerProject']>) { return this.projectOwner.registerProject(...a); }
  resetupProject(...a: Parameters<MeshProjects['resetupProject']>) { return this.projectOwner.resetupProject(...a); }
  renameForWindows(...a: Parameters<MeshProjects['renameForWindows']>) { return this.projectOwner.renameForWindows(...a); }
  locateProject(...a: Parameters<MeshProjects['locateProject']>) { return this.projectOwner.locateProject(...a); }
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
  notSyncingProjects() { return this.projectOwner.notSyncingProjects(); }
  stillMissingProjects() { return this.projectOwner.stillMissingProjects(); }
  waitingProjects(...a: Parameters<MeshProjects['waitingProjects']>) { return this.projectOwner.waitingProjects(...a); }
  retryProject(...a: Parameters<MeshProjects['retryProject']>) { return this.projectOwner.retryProject(...a); }
  isWatching(...a: Parameters<MeshProjects['isWatching']>) { return this.projectOwner.isWatching(...a); }
  reconcileSyncedProjects(...a: Parameters<MeshProjects['reconcileSyncedProjects']>) { return this.projectOwner.reconcileSyncedProjects(...a); }
  stopFolder(...a: Parameters<MeshProjects['stopFolder']>) { return this.projectOwner.stopFolder(...a); }
  stopsSeen(...a: Parameters<MeshProjects['stopsSeen']>) { return this.projectOwner.stopsSeen(...a); }
  switchOnAgain(...a: Parameters<MeshProjects['switchOnAgain']>) { return this.projectOwner.switchOnAgain(...a); }
  stoppedProjectAt(...a: Parameters<MeshProjects['stoppedProjectAt']>) { return this.projectOwner.stoppedProjectAt(...a); }
  syncAgain(...a: Parameters<MeshProjects['syncAgain']>) { return this.projectOwner.syncAgain(...a); }
  renameProject(...a: Parameters<MeshProjects['renameProject']>) { return this.projectOwner.renameProject(...a); }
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
  serverFull() { return this.deviceOwner.serverFull(); }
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
  // WHY a round in every project: whether a change is held for a device that is off, so "Synced" or "Waiting", follows this switch
  async setCloudCaching(...a: Parameters<MeshDevices['setCloudCaching']>) { const r = await this.deviceOwner.setCloudCaching(...a); this.projectOwner.nudgeProjectWatchers(); return r; }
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

  // ---------------------------------------------------------------- chats: what the app and the tests reach on the service
  noRoomFor(...a: Parameters<MeshChats['noRoomFor']>) { return this.chatOwner.noRoomFor(...a); }
  chatNeedsUpdate(...a: Parameters<MeshChats['chatNeedsUpdate']>) { return this.chatOwner.chatNeedsUpdate(...a); }
  needsUpdate(...a: Parameters<MeshChats['needsUpdate']>) { return this.chatOwner.needsUpdate(...a); }
  onControlChanged(...a: Parameters<MeshChats['onControlChanged']>) { return this.chatOwner.onControlChanged(...a); }
  userClosedChat(...a: Parameters<MeshChats['userClosedChat']>) { return this.chatOwner.userClosedChat(...a); }
  get presses() { return this.chatOwner.presses; }
  placeForPress(...a: Parameters<MeshChats['placeForPress']>) { return this.chatOwner.placeForPress(...a); }
  hostStatus(...a: Parameters<MeshChats['hostStatus']>) { return this.chatOwner.hostStatus(...a); }
  mustContinue(...a: Parameters<MeshChats['mustContinue']>) { return this.chatOwner.mustContinue(...a); }
  runsElsewhere(...a: Parameters<MeshChats['runsElsewhere']>) { return this.chatOwner.runsElsewhere(...a); }
  sessionAppeared(...a: Parameters<MeshChats['sessionAppeared']>) { return this.chatOwner.sessionAppeared(...a); }
  shownHere(...a: Parameters<MeshChats['shownHere']>) { return this.chatOwner.shownHere(...a); }
  tabClosed(...a: Parameters<MeshChats['tabClosed']>) { return this.chatOwner.tabClosed(...a); }
  takeOver(...a: Parameters<MeshChats['takeOver']>) { return this.chatOwner.takeOver(...a); }
  moveInProgress(...a: Parameters<MeshChats['moveInProgress']>) { return this.chatOwner.moveInProgress(...a); }
  carriedModeFor(...a: Parameters<MeshChats['carriedModeFor']>) { return this.chatOwner.carriedModeFor(...a); }
  get newChats() { return this.chatOwner.newChats; }
  openLater(...a: Parameters<MeshChats['openLater']>) { return this.chatOwner.openLater(...a); }
  nothingSaid(...a: Parameters<MeshChats['nothingSaid']>) { return this.chatOwner.nothingSaid(...a); }
  noteStartFailed(...a: Parameters<MeshChats['noteStartFailed']>) { return this.chatOwner.noteStartFailed(...a); }
  clearStartFailed(...a: Parameters<MeshChats['clearStartFailed']>) { return this.chatOwner.clearStartFailed(...a); }
  startFailedOf(...a: Parameters<MeshChats['startFailedOf']>) { return this.chatOwner.startFailedOf(...a); }
  filesInPlace(...a: Parameters<MeshChats['filesInPlace']>) { return this.chatOwner.filesInPlace(...a); }
  talkOnlyPreflight(...a: Parameters<MeshChats['talkOnlyPreflight']>) { return this.chatOwner.talkOnlyPreflight(...a); }
  windowStartPlan(...a: Parameters<MeshChats['windowStartPlan']>) { return this.chatOwner.windowStartPlan(...a); }
  moveNote(chat: string) { return this.chatOwner.moveNote(chat); }
  moveMarks(chat: string) { return this.chatOwner.moveMarks(chat); }
  pickedModel(...a: Parameters<MeshChats['pickedModel']>) { return this.chatOwner.pickedModel(...a); }
  bindingHere(...a: Parameters<MeshChats['bindingHere']>) { return this.chatOwner.bindingHere(...a); }
  claudeModelMissing(...a: Parameters<MeshChats['claudeModelMissing']>) { return this.chatOwner.claudeModelMissing(...a); }
  chooseModel(...a: Parameters<MeshChats['chooseModel']>) { return this.chatOwner.chooseModel(...a); }
  isOpenClosed(...a: Parameters<MeshChats['isOpenClosed']>) { return this.chatOwner.isOpenClosed(...a); }
  startChatHere(...a: Parameters<MeshChats['startChatHere']>) { return this.chatOwner.startChatHere(...a); }
  attachmentCopy(...a: Parameters<MeshChats['attachmentCopy']>) { return this.chatOwner.attachmentCopy(...a); }
  attachmentDir(...a: Parameters<MeshChats['attachmentDir']>) { return this.chatOwner.attachmentDir(...a); }
  fetchAttached(...a: Parameters<MeshChats['fetchAttached']>) { return this.chatOwner.fetchAttached(...a); }
  attachedElsewhere(...a: Parameters<MeshChats['attachedElsewhere']>) { return this.chatOwner.attachedElsewhere(...a); }
  keepAttachments(...a: Parameters<MeshChats['keepAttachments']>) { return this.chatOwner.keepAttachments(...a); }
  restoreBeforeStart(...a: Parameters<MeshChats['restoreBeforeStart']>) { return this.chatOwner.restoreBeforeStart(...a); }
  catchUpBeforeStart(...a: Parameters<MeshChats['catchUpBeforeStart']>) { return this.chatOwner.catchUpBeforeStart(...a); }
  finalTranscriptOf(...a: Parameters<MeshChats['finalTranscriptOf']>) { return this.chatOwner.finalTranscriptOf(...a); }
  sendHeld(...a: Parameters<MeshChats['sendHeld']>) { return this.chatOwner.sendHeld(...a); }
  moveChatTo(...a: Parameters<MeshChats['moveChatTo']>) { return this.chatOwner.moveChatTo(...a); }
  cancelMove(...a: Parameters<MeshChats['cancelMove']>) { return this.chatOwner.cancelMove(...a); }
  handedOver(...a: Parameters<MeshChats['handedOver']>) { return this.chatOwner.handedOver(...a); }
  projectAnswered(...a: Parameters<MeshChats['projectAnswered']>) { return this.chatOwner.projectAnswered(...a); }
  noteProjectAnswered(...a: Parameters<MeshChats['noteProjectAnswered']>) { return this.chatOwner.noteProjectAnswered(...a); }
  fetchOn(...a: Parameters<MeshChats['fetchOn']>) { return this.chatOwner.fetchOn(...a); }
  watchChat(...a: Parameters<MeshChats['watchChat']>) { return this.chatOwner.watchChat(...a); }
  hasChatFile(...a: Parameters<MeshChats['hasChatFile']>) { return this.chatOwner.hasChatFile(...a); }
  holdsChatFile(...a: Parameters<MeshChats['holdsChatFile']>) { return this.chatOwner.holdsChatFile(...a); }
  adoptSessionFile(...a: Parameters<MeshChats['adoptSessionFile']>) { return this.chatOwner.adoptSessionFile(...a); }
  chatKeyFor(...a: Parameters<MeshChats['chatKeyFor']>) { return this.chatOwner.chatKeyFor(...a); }
  localIdsOf(...a: Parameters<MeshChats['localIdsOf']>) { return this.chatOwner.localIdsOf(...a); }
  leftoverSessionsOf(...a: Parameters<MeshChats['leftoverSessionsOf']>) { return this.chatOwner.leftoverSessionsOf(...a); }
  hideableLeftoversOf(...a: Parameters<MeshChats['hideableLeftoversOf']>) { return this.chatOwner.hideableLeftoversOf(...a); }
  unreadableLeftoversOf(...a: Parameters<MeshChats['unreadableLeftoversOf']>) { return this.chatOwner.unreadableLeftoversOf(...a); }
  placedSessionOf(...a: Parameters<MeshChats['placedSessionOf']>) { return this.chatOwner.placedSessionOf(...a); }
  chatOfVersion(...a: Parameters<MeshChats['chatOfVersion']>) { return this.chatOwner.chatOfVersion(...a); }
  oldChatsBytes(...a: Parameters<MeshChats['oldChatsBytes']>) { return this.chatOwner.oldChatsBytes(...a); }
  keepsOldChatsInFull(...a: Parameters<MeshChats['keepsOldChatsInFull']>) { return this.chatOwner.keepsOldChatsInFull(...a); }
  setKeepOldChats(...a: Parameters<MeshChats['setKeepOldChats']>) { return this.chatOwner.setKeepOldChats(...a); }
  get hostChange() { return this.chatOwner.hostChange; }
  deleteChat(...a: Parameters<MeshChats['deleteChat']>) { return this.chatOwner.deleteChat(...a); }
  restoreChat(...a: Parameters<MeshChats['restoreChat']>) { return this.chatOwner.restoreChat(...a); }
  switchoverPieces(...a: Parameters<MeshChats['switchoverPieces']>) { return this.chatOwner.switchoverPieces(...a); }
  flagChat(...a: Parameters<MeshChats['flagChat']>) { return this.chatOwner.flagChat(...a); }
  flagTimesOf(...a: Parameters<MeshChats['flagTimesOf']>) { return this.chatOwner.flagTimesOf(...a); }
  settingsOf(...a: Parameters<MeshChats['settingsOf']>) { return this.chatOwner.settingsOf(...a); }
  isFirstDeviceOfSet(): boolean { return this.deviceOwner.isFirstDeviceOfSet(); }
  settingTimesOf(...a: Parameters<MeshChats['settingTimesOf']>) { return this.chatOwner.settingTimesOf(...a); }
  flagsOf(...a: Parameters<MeshChats['flagsOf']>) { return this.chatOwner.flagsOf(...a); }
  setSetting(...a: Parameters<MeshChats['setSetting']>) { return this.chatOwner.setSetting(...a); }
  recordSettings(...a: Parameters<MeshChats['recordSettings']>) { return this.chatOwner.recordSettings(...a); }
  putNewest(...a: Parameters<MeshChats['putNewest']>) { return this.chatOwner.putNewest(...a); }
  allNewest(...a: Parameters<MeshChats['allNewest']>) { return this.chatOwner.allNewest(...a); }
  chatSettings(...a: Parameters<MeshChats['chatSettings']>) { return this.chatOwner.chatSettings(...a); }
  onLogStart(...a: Parameters<MeshChats['onLogStart']>) { return this.chatOwner.onLogStart(...a); }
  onRecordChange(...a: Parameters<MeshChats['onRecordChange']>) { return this.chatOwner.onRecordChange(...a); }
  resumeVersion(...a: Parameters<MeshChats['resumeVersion']>) { return this.chatOwner.resumeVersion(...a); }
  deleteVersion(...a: Parameters<MeshChats['deleteVersion']>) { return this.chatOwner.deleteVersion(...a); }
  sessionClosed(...a: Parameters<MeshChats['sessionClosed']>) { return this.chatOwner.sessionClosed(...a); }
  renameChat(...a: Parameters<MeshChats['renameChat']>) { return this.chatOwner.renameChat(...a); }
  nameOfChat(...a: Parameters<MeshChats['nameOfChat']>) { return this.chatOwner.nameOfChat(...a); }
  knowsChat(...a: Parameters<MeshChats['knowsChat']>) { return this.chatOwner.knowsChat(...a); }
  titleGenerated(...a: Parameters<MeshChats['titleGenerated']>) { return this.chatOwner.titleGenerated(...a); }
  chatsReady(...a: Parameters<MeshChats['chatsReady']>) { return this.chatOwner.chatsReady(...a); }
  chats(...a: Parameters<MeshChats['chats']>) { return this.chatOwner.chats(...a); }
  chatList(...a: Parameters<MeshChats['chatList']>) { return this.chatOwner.chatList(...a); }
  preferChat(...a: Parameters<MeshChats['preferChat']>) { return this.chatOwner.preferChat(...a); }
  chatLines(...a: Parameters<MeshChats['chatLines']>) { return this.chatOwner.chatLines(...a); }
  chatFeedStatus(...a: Parameters<MeshChats['chatFeedStatus']>) { return this.chatOwner.chatFeedStatus(...a); }
  chatFeedPoke(...a: Parameters<MeshChats['chatFeedPoke']>) { return this.chatOwner.chatFeedPoke(...a); }
  repParts(...a: Parameters<MeshChats['repParts']>) { return this.chatOwner.repParts(...a); }
  repHeads(...a: Parameters<MeshChats['repHeads']>) { return this.chatOwner.repHeads(...a); }
  fetchSideFiles(...a: Parameters<MeshChats['fetchSideFiles']>) { return this.chatOwner.fetchSideFiles(...a); }
  sideSweep(...a: Parameters<MeshChats['sideSweep']>) { return this.chatOwner.sideSweep(...a); }
  get watching() { return this.chatOwner.watching; }
}

