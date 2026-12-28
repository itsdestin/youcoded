// devices: one part of MeshService (service.ts). It holds its own state; the others are reached through `this.mesh`.
import { meshWatcher } from './watch/app-bridge';
import path from 'path';
import { toHex, utf8 } from './crypto/bytes';
import { meetingIdFor, signRosterStatement } from './crypto/relay-auth';
import { checkRemovalChain } from './removal-chain';
import { newSetSecret } from './crypto/keys';
import { encodeStatement, signStatement } from './crypto/generation';
import { DeviceCore, GenBook, type Out } from './device-core';
import { deviceIdFor, setIdFor, type DeviceIdentity } from './crypto/identity';
import { clampAt } from './control/clock';
import { makeGenesisEntry, makeRemoveEntry, makeRenameEntry, makeSuperHostEntry, sanitizeDeviceName, parseEntry, encodeEntry, seenForNextEntry, type SignedEntry } from './crypto/roster';
import { JoinFlow } from './join-flow';
import { JoinRefused } from './join-sets';
import { summarize, type HoldingCounts, type MergeOffer, type JoiningInfo } from './crypto/pairing';
import type { RosterVerifier } from './crypto/roster';
import { relayCarrier } from './carrier-relay';
import { startDirect } from './direct';
import type { DirectOptions, Remembered } from './direct/peers';
import { PathCarrier } from './direct/path-carrier';
import { KeeperPath } from './keeper-path';
import { HoldingPolicy } from './holding-policy';
import { privateInterfaceAddresses } from './direct/discovery';
import { learnDeviceInterfaces } from './direct/interfaces';
import type { DirectCarrier } from './direct/peers';
import { FrameReject, FrameWait, Link, RelayOff, type Carrier, type LinkFrame } from './link';
import { SendBudget } from './send-budget';
import { SET_PREFS_KEY } from './control/settings';
import { type Clock } from './replicator/ctx';
import { Standing } from './standing';
import { type MeshKeys } from './keystore';
import { RelaySyncState } from './relay-sync';
import { nothingOwed } from './keystore';
import { MeetingClient } from './meeting-client';
import { generateCode } from './crypto/pairing';
import { adoptPairing, MEETING_PART_LENGTH, newTypedCode, PairingHost, PairingJoiner, parseTypedCode } from './pair-flow';
import { RelayClient } from './relay-client';
import { DeviceSeen } from './device-seen';
import fs from 'fs';
import { readFileIfExists, writeFileDurable } from './fs-durable';
import { generateIdentity } from './crypto/identity';
import { KIND_WHERE, parseWhere, whereBody } from './direct/where';
import { GROUP_ROSTER, GROUP_TEST_NOTE, KIND_HEADS, KIND_NOTE, KIND_ROSTER, noteBody, parseNoteBody, rosterBody } from './wire';
import { reportFailure } from '../report-failure';
import { loadKept, saveKept } from './kept-file';
import type { MeshService } from './service';
import { endOfService } from './service';

/** How long the relay keeps device-list frames for a device that is off (the relay's own CONTROL_FRAME_TTL_MS). */
const RELAY_KEEPS_MS = 90 * 24 * 3_600_000;
/** The longest device name a person may type (characters, before cleaning). */
export const MAX_RENAME_CHARS = 120;
export type RemovalOutcome = 'done' | 'pending';

export interface InboxItem { from: string; counter: number; text: string }
/** How long after start a waiting project says nothing while the relay has not yet said who is on. */
const SETTLE_MS = 5_000;
/** A device that sent us data this recently is on, whatever a late presence answer says. */
const HEARD_MS = 5_000;
/** While something here waits on a device, who is on is asked again at most this often: the relay only drops a silent device when somebody asks. */
const ASK_WHILE_WAITING_MS = 15_000;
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
  parkedRoster: number;
  /** Frames this device refused, by reason (never content), and the latest few with the sender's 8-character id prefix. */
  rejections: { counts: Record<string, number>; recent: Array<{ group: string; seq: number; from: string; reason: string }> };
  /** Frames waiting to be judged (their signer, secret or roster entry has not arrived). */
  waitingFrames: number;
  /** A received message keeps failing to save (link.ts). */
  stuck: boolean;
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

export class NoRelayConfiguredError extends Error { constructor() { super('no relay configured'); this.name = 'NoRelayConfiguredError'; } }

/** A lost same-wifi connection is offered this device's address again no sooner than this. */
const TELL_AGAIN_MS = 60_000;

export class MeshDevices {
  /** When each other device was last heard, and which 30-day offers were made (the Devices screen reads it; device-seen.ts). */
  readonly seen: DeviceSeen;
  /** Since when the relay has answered "who is on" without a break (null = it has not, or stopped). The 30-day offer is only judged after this has held for a while (review F3). */
  #presenceOkSince: number | null = null;
  #downtimeSuspect = false;
  #presenceTimer: ReturnType<typeof setInterval> | null = null;
  /** The group state as saved (keystore.ts); set by load(). */
  get #k(): MeshKeys { return this.mesh.keys.current as MeshKeys; }
  #relay: RelayClient | null = null;
  serverFull(): boolean { return this.#relay?.full ?? false; }
  /** The server's time now, or null when it has not told it. */
  serverTime(): number | null { const ahead = this.#relay?.serverAheadMs; return ahead === null || ahead === undefined ? null : Date.now() + ahead; }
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
  readonly #sync: RelaySyncState;
  #draining = false;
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
  /** When the others are told where this device stands (standing.ts). */
  #standing: Standing | null = null;
  #seenOn = new Set<string>();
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
  /** Who removed this device (hex device id), once it holds a checked statement of its removal (from the relay's refusal); null when unknown. */
  #removedBy: string | null = null;
  /** True while the removal is held only as a CHECKED STATEMENT from a refusal (never a removal in the device's own log): it is self-healing, see healRemoval. */
  #removedBelieved = false;
  /** The relay turned this device's sign-in down outright (not a member of that group, or the group's room was erased or retired); cleared when it is accepted. */
  #groupRefuses = false;
  /** Why a removal statement from the relay was not believed (named, for the screen): 'too-long' or 'does-not-check-out'; null when none was refused. */
  #removalRefused: 'too-long' | 'does-not-check-out' | null = null;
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
  /** Super-host phase 2: does THIS device act as the super-host right now? Starts from the `keeper` option (the saved setting) and changes at run time with makeSuperHost / stopSuperHost / a newer statement naming someone else. */
  #keeperOn = false;
  /** Keys, device list and the notes this device keeps about itself. */
  async load(): Promise<void> {
    await this.mesh.keys.loadOrCreate();
    if (!this.#k.setId) await this.forgetChatState(); // (a kill right after leaving a set)
    await this.mesh.roster.load();
    // a removal this device had already checked is remembered across restarts (the relay may be unreachable)
    if (this.#k.removed) { this.#removed = true; this.#removedBelieved = true; this.#removedBy = this.#k.removed.by; }
    await this.seen.load();
    // WHY here (review F4b): was this device itself off for a day or more, or did its clock go back? Then it cannot know how long the OTHER devices have been away, and the 30-day offer waits longer.
    const up = this.seen.ownUp;
    this.#downtimeSuspect = up !== null && (this.mesh.now() - up >= 24 * 3600_000 || this.mesh.now() < up - 3600_000);
    this.seen.prune(new Set(this.mesh.roster.activeDevices().map((d) => toHex(d.deviceId))));
    // the owner's relay-fallback switch (absent file: not switched off); a damaged file is reported and treated as "not switched off"
    const fb = await readFileIfExists(path.join(this.mesh.dir, 'relay-fallback.json'));
    if (fb) { try { this.#fallbackOff = (JSON.parse(fb.toString('utf8')) as { off?: unknown }).off === true; } catch (cause) { reportFailure({ what: 'read the relay fallback setting (treated as not switched off)', cause, where: 'mesh.service' }); } }
    const sd = await readFileIfExists(path.join(this.mesh.dir, 'stood-down.json'));
    if (sd) { try { const to = (JSON.parse(sd.toString('utf8')) as { to?: unknown }).to; this.#stoodDown = typeof to === 'string' ? to : null; } catch (cause) { reportFailure({ what: 'read why this device stopped being the super-host (it is not said)', cause, where: 'mesh.service' }); } }
  }
  stopTimers(): void {
    if (this.#presenceTimer) { clearInterval(this.#presenceTimer); this.#presenceTimer = null; }
    this.#relayIdleTimer?.cancel(); this.#relayIdleTimer = null;
    this.#presenceOkSince = null;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#planTimer?.cancel();
    this.#headsTimer?.cancel();
    this.#standing?.stop();
  }
  async stopLink(): Promise<void> {
    // WHY waited for (review): a switch of set or a new relay address starts a new link on the same folder at once; Link.stop returns when the saves already running have landed
    await this.mesh.link?.stop().catch((cause) => reportFailure({ what: 'finish saving the link state when the mesh stops', cause, where: 'mesh.service' }));
    this.#unNet?.(); this.#unNet = null;
  }
  async stop(): Promise<void> {
    await this.#direct?.stop().catch((cause) => reportFailure({ what: 'close the same-wifi connections when the mesh stops', cause, where: 'mesh.service' }));
    this.#relay?.stop();
    this.closeHostMeeting();
    this.#joinMeeting?.close();
    // WHY wait: a save already in flight must finish before stop() returns, so nothing writes into this folder after the caller moves on (a restart on the same folder, or a test removing it).
    await this.#afterChain;
    await this.mesh.keys.idle();
    await this.seen.flush().catch((cause) => reportFailure({ what: 'save when each device was last seen when the mesh stops', cause, where: 'mesh.devices' }));
  }

  reset(): void {
    this.#relay = null; this.#host = null; this.#core = null; this.#planTimer = null; this.#headsTimer = null; this.#standing = null; this.#seenOn.clear(); this.#retryTimer = null; this.#direct = null;
    this.#hostMeeting = null; this.#joinMeeting = null;
    this.#book = new GenBook(); this.#removed = false; this.#removedBy = null; this.#relayRefusesMe = false; this.#removedSeen = 0;
    this.#settled.clear(); this.#waiters.clear(); this.#draining = false; this.#drainAgain = false; this.#retryAttempt = 0; this.#rosterGaps = 0;
    this.mesh.roster.flagged.clear();
  }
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
    const changed = url !== undefined && this.mesh.o.relayUrl !== url;
    if (changed) (this.mesh.o as { relayUrl?: string }).relayUrl = url;
    // WHY a restart in flight is waited for BEFORE the stopped check (found by a 1-in-10 failure): a restart (the idle close of the previous invitation) marks the service stopped while it runs, so an ask that arrived in that moment
    // returned at once as if the relay were open, and "Add a device" then failed with "relay not connected". It now waits for the restart, then judges again whether to open (the loop below).
    if (this.#relayOpening && !this.mesh.halted) await this.#relayOpening.catch(() => undefined /* benign: the caller below starts its own attempt and reports its failure */);
    if (!this.mesh.o.relayUrl || this.mesh.stopped) return;
    this.#relayAsked = true;
    // WHY one single-flight for opening AND for the idle close (review): the idle close used to call restartLive on its own, so a second Add/Join arriving during it ran a second restart and the two tore each other down (a wait of more than 30 s could be cut).
    // Now every restart goes through #relayOpening; a caller first lets one in flight finish, then judges again whether the relay is open (at most three rounds).
    // WHY undone when a restart fails: a failed restart must not leave the ask recorded, or the next ask would think the relay is already being opened and pairing would answer not-ready until the app restarts.
    try {
      let forced = false;
      for (let n = 0; n < 3; n++) {
        if (this.#relayOpening) await this.#relayOpening;
        const need = this.inSet() && !this.mesh.halted && ((changed && !forced) || !this.#relay);
        if (!need) break;
        forced = true;
        await (this.#relayOpening ??= this.mesh.restartLive().finally(() => { this.#relayOpening = null; }));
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
    if (this.#relayIdleTimer || !this.#relayAsked || this.mesh.stopped) return;
    this.#relayIdleTimer = this.mesh.clock.setTimeout(() => {
      this.#relayIdleTimer = null;
      if (this.mesh.stopped || !this.#relayAsked) return;
      const joining = !!this.#joinMeeting && !this.#joinState.done && !this.#joinState.failed;
      // WHY looked at again right before closing (review): an opening in flight, a meeting, a joiner or a join in progress all mean somebody is using the relay now
      if (!this.isSetOfOne() || this.#hostMeeting || this.#joiner || this.#merging || joining || this.#relayOpening || this.#pairingStarting > 0 || this.#relayAsking > 0) { this.watchRelayIdle(); return; }
      this.#relayAsked = false;
      if (this.wantsRelay()) return;                   // a roster change or pairing still waits for the relay: it stays open
      if (this.#relay && !this.mesh.halted) this.mesh.bg('close the relay again for a device that is alone (it is opened again by Add a device or Join)', (this.#relayOpening ??= this.mesh.restartLive().finally(() => { this.#relayOpening = null; })));
    }, this.mesh.o.relayIdleMs ?? 30_000);
  }
  #relayOpening: Promise<void> | null = null;
  /** The relay connection exists only for a device that is not alone: more than one device, one that asked for it (see openRelay), or one with a roster change or a pairing still waiting to be finished with the relay (a kill in the middle of a pairing). */
  private wantsRelay(): boolean { return !!this.mesh.o.relayUrl && (this.#relayAsked || !this.isSetOfOne() || this.#sync.pending.length > 0 || this.#sync.joins.length > 0); }
  /** True when this device's set has only ever had this device in it. Decided from the signed roster history, never from a claim: a companion that was added and later removed still counts (it may hold the set's secret), so a set that ever had one is NOT a set of one. */
  isSetOfOne(): boolean {
    return this.inSet() && !this.#removed && this.mesh.roster.activeDevices().length + this.mesh.roster.removedIds().size === 1 && this.mesh.roster.activeDevices().every((d) => d.deviceId.equals(this.id.deviceId));
  }
  /** No other device is in this one's list: never paired, the others removed, or this one removed. */
  noOtherDevice(): boolean {
    return !this.inSet() || this.#removed || this.mesh.roster.isRemoved(this.id.deviceId) || !this.mesh.roster.activeDevices().some((d) => !d.deviceId.equals(this.id.deviceId));
  }
  inSet(): boolean {
    return !!this.#k.setId && this.#k.secrets.size > 0 && this.mesh.roster.size > 0;
  }
  get id(): DeviceIdentity {
    return this.#k.identity;
  }

  /** Everything the link runs on (relay, same-wifi path, keeper path), and the link itself, not yet started. Null: nothing to connect to. */
  async start(setId: Buffer): Promise<Link | null> {
    // WHY a regular look at who is on (review F3): "last heard" must keep up while connected, not only on someone connecting or the screen opening. Every five minutes, and it does nothing while the relay is not ready.
    if (!this.#presenceTimer) { this.#presenceTimer = setInterval(() => { if (!this.mesh.halted) this.mesh.bg('look at who is on (it is done again in five minutes)', this.mesh.devicesOnline()); }, this.mesh.o.presenceEveryMs ?? 300_000); this.#presenceTimer.unref?.(); }
    if (this.mesh.o.relayUrl && this.wantsRelay()) {
      const isGenesis = this.mesh.roster.entries[0] && this.mesh.roster.entries[0].device.equals(this.id.deviceId);
      this.#relay = new RelayClient({
        url: this.mesh.o.relayUrl, setId, identity: this.id, createSet: !!isGenesis, log: this.mesh.o.log,
        // WHY (review): the relay counts every write; the link's budget learns about the ones nobody reserved room for (pings, sign-in, the client's own fetches and stores) here
        onWrite: () => this.mesh.link?.budget.noteWrite(),
        baseDelayMs: this.mesh.o.relayBaseDelayMs,
        // WHY: the relay closing the door on a device this roster still lists is NOT proof of removal (the relay's own list may be wrong); the client then reports
        // 'refused-while-listed' and retries instead of going quiet for good. Only this device's own VERIFIED roster counts (listed and not removed).
        rosterListsMe: () => this.mesh.roster.activeDevices().some((d) => d.deviceId.equals(this.id.deviceId)) && !this.mesh.roster.isRemoved(this.id.deviceId) && !this.#removed,
        keepTryingWhenRemoved: () => this.#removedBelieved && !this.mesh.roster.isRemoved(this.id.deviceId), removedRetryMs: this.mesh.o.removedRetryMs,
      });
      // Loud and named in status(); cleared when the relay lets this device in again. NEVER sets #removed: only a removal in the roster does.
      this.#relay.on('refused-while-listed', () => { this.#relayRefusesMe = true; this.roleOffNow('relay-refuses'); this.mesh.o.log('relay-refuses-listed-device'); });
      this.#relay.on('ready', () => {
        this.#relayRefusesMe = false; this.#groupRefuses = false;
        // the relay ACCEPTS this device again: a removal it only believed from a checked statement was false (or the relay is honest again): drop it and carry on as a member
        if (this.#removedBelieved && !this.mesh.roster.isRemoved(this.id.deviceId)) this.mesh.bg('drop a removal that the relay no longer holds against this device', this.healRemoval());
      });
      this.#relay.on('group-refuses', () => { if (!this.#groupRefuses) this.mesh.o.log('group-refuses-this-device'); this.#groupRefuses = true; });
      // The relay refused this device as removed and handed it the statement that removed it: believed only if a member this device already trusts signed it.
      this.#relay.on('removal-statement', (st: unknown) => { this.mesh.bg('note that this device was removed (checked against the keys it already trusts)', this.takeRemovalStatement(st)); });
      // A removed device learns it here: nothing more is sent, and the screen (later) says so.
      // WHY the link is stopped too: its queued frames would otherwise wait forever for a connection that will never return.
      this.#relay.on('removed', () => { this.#removed = true; this.roleOffNow('removed'); if (this.mesh.link) this.mesh.bg('finish saving the link state after this device was removed', this.mesh.link.stop()); this.mesh.o.log('removed-from-set'); this.mesh.o.onRosterChange?.(); /* WHY: this device's own screens (the Settings "Devices" row, the chip, the Resume list) still said it was paired until the app was reopened */ });
      this.#relay.on('doorbell', () => { this.#doorbells++; });
      // WHY kick on "on": frames kept while the relay was off are offered again at once, not at the next slow retry.
      this.#relay.on('holding-changed', (m: { on: boolean }) => { this.mesh.o.log('relay-holding', { on: m.on }); if (m.on) this.mesh.link?.kick(); });
      this.#relay.on('version-refused', () => this.mesh.o.log('relay-version-refused'));
      // The relay is reachable (again): the queue of roster changes it still owes is worked off, and devices seen online confirm pairings.
      // WHY `presence()` and not the `devices` list in the sign-in answer: that list is the whole roster, online or not, so it proves nothing about a
      // pairing; the presence answer is who is connected right now.
      this.#relay.on('ready', () => { this.mesh.chatOwner.watchOpens?.wake(); this.mesh.chatOwner.wayChanged(true); this.mesh.projectOwner.nudgeProjectWatchers(); this.mesh.projectOwner.files?.helloAll(); this.mesh.chatOwner.repNow?.hello(); this.mesh.chatOwner.announceControl(true); this.#retryAttempt = 0; this.mesh.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay()); void this.confirmOnline(); this.mesh.bg('look at who is on (it is done again in five minutes)', this.mesh.devicesOnline()); this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true)); });
      this.#relay.on('presence-change', (p: { device: string; state: string }) => { if (this.isMember(p.device)) this.seen.note(p.device); /* WHY on 'on' AND 'off': the moment a device disconnects is the last time it was heard; WHY members only: the relay's word alone must not grow the map (review F8) */ if (p.state === 'on') { this.mesh.projectOwner.superProjects?.soon(); this.confirmJoin(p.device); this.mesh.chatOwner.watchOpens?.wake(); this.mesh.chatOwner.side?.changed(); this.mesh.projectOwner.files?.large.retry(); } if (this.isMember(p.device)) this.mesh.o.onPresenceChange?.(); /* WHY: a device coming on or going off must show on this device's open screens by itself (Devices list, chip, Resume rows) */ });
    }
    // The device-layer decisions (parked entries, which secret is current, who makes the next one) live in DeviceCore; see device-core.ts.
    this.#core = new DeviceCore({ identity: this.id, setId, roster: this.mesh.roster, book: this.#book, takeoverMs: this.mesh.o.genTakeoverMs ?? 15_000 });
    this.#core.adoptWelcome(this.#k.secrets, this.#k.stmts ?? new Map());
    this.#book.dirty = false;
    const baseCarrier = this.mesh.o.carrier ?? (this.#relay ? relayCarrier(this.#relay) : null);
    // The same-wifi direct path: one PathCarrier over the relay (or none) and the direct connections; the link sees one carrier. startDirect() returns null (and opens nothing) unless the fence allows it.
    const dopt = this.mesh.o.direct;
    await this.loadSettings();   // WHY here: the person's same-wifi choice decides whether the path starts listening at all (loaded again later with the rest; reading is harmless)
    const remembered = dopt ? await this.directAddresses() : undefined;
    if (dopt) await learnDeviceInterfaces();   // (on a phone only the app itself can say; see direct/interfaces.ts)
    this.#direct = dopt ? await startDirect({ switch: { on: true, testMode: this.mesh.o.testMode }, env: dopt.env, carrier: {
      remembered, identity: this.id, secrets: () => this.#book.secrets(), currentLabel: () => this.#core?.currentLabel() ?? null, signKeyFor: (d) => this.mesh.roster.signKeyFor(d),
      greet: (peer) => (this.#core?.news(peer) ?? []).flatMap((o) => { const frame = this.mesh.link?.sealFor({ group: GROUP_ROSTER, kind: o.kind, body: o.body, to: o.to as Buffer, wide: o.wide }); return frame ? [{ group: GROUP_ROSTER, frame }] : []; }),
      bindHosts: dopt.bindHosts ?? (() => privateInterfaceAddresses()), allowLoopback: dopt.allowLoopback, port: dopt.port, discovery: dopt.discovery,
      log: (e, f) => this.mesh.o.log(`direct-${e}`, f), startPaused: !this.directWanted(),
    } }) : null;
    this.#base = baseCarrier;
    // WHY (engine state `path`): a same-wifi link forming or dropping changes a device's row from relay to direct and back, so open screens are poked at once, the same way a relay presence change does (they ask for the state again)
    this.#direct?.onPeerChange((what) => { if (what === 'addresses') this.#toldWhere.clear(); this.noteAppeared(); this.tellWhere(); this.mesh.chatOwner.watchOpens?.wake(); this.mesh.o.onPresenceChange?.(); });
    // WHY (review N1): refreshNetwork() existed but nothing called it; after a wake the listener must move to the addresses that exist now
    this.#unNet = this.mesh.o.networkEvents ? this.mesh.o.networkEvents(() => { this.mesh.link?.revive(true); void this.refreshNetwork(); }) : null;   // (the computer woke)
    // The super-host path (keeper-path.ts) is wrapped in only when asked for (a keeper always asks); everything else is exactly as before.
    const selfHex = toHex(this.id.deviceId);
    const kpOn = (this.mesh.o.keeperPath === true || this.#keeperOn) && baseCarrier !== null;
    const keeperOpts = kpOn ? {
      path: new KeeperPath({ relay: baseCarrier as Carrier, identity: this.id, signKeyFor: (h) => this.mesh.roster.signKeyFor(Buffer.from(h, 'hex')), timer: (fn, ms) => this.mesh.clock.setTimeout(fn, ms), log: (e, f) => this.mesh.o.log(`keeper-${e}`, f) }),
      keepers: () => this.keepers().filter((h) => h !== selfHex), selfKeeper: () => this.isKeeper(selfHex), log: (e: string) => this.mesh.o.log(e),
    } : undefined;
    const carrier0 = this.#direct || keeperOpts ? (this.#pathCarrier = new PathCarrier({ relay: baseCarrier, direct: this.#direct, keeper: keeperOpts, members: () => this.mesh.roster.activeDevices().filter((d) => !d.deviceId.equals(this.id.deviceId)).map((d) => toHex(d.deviceId)) })) : baseCarrier;
    // WHY an offline stand-in for a set of one with no relay: the chat store, the control log and the feed are built on the link, which needs a carrier; this one is never connected and keeps nothing, so the link
    // keeps no durable frame (`standIn`) until a real carrier replaces it when the device pairs. Only for the set of one, only with the replicator.
    const carrier = carrier0 ?? (this.mesh.o.replicator && (this.mesh.o.setOfOne === true || (!!this.mesh.o.relayUrl && this.isSetOfOne())) ? offlineCarrier() : null);
    if (!carrier) return null; // no relay configured: identity and roster work, nothing connects
    // WHY presence is watched: the holding automation needs to know when a super-host comes or goes (holding-policy.ts). Only a device that has a keeper path cares.
    // WHY a project round when anyone comes on or goes off: a device that returned is sent what it missed (project content waits for a connected device, nothing is stored for it)
    carrier.onPresence?.(() => { this.noteAppeared(); this.mesh.projectOwner.nudgeProjectWatchers(); this.mesh.lookAtProjects(); this.mesh.o.onPresenceChange?.(); /* this device's own connection coming or going */ });
    this.#startedAt = this.mesh.now();
    this.mesh.clock.setTimeout(() => { this.mesh.lookAtProjects(); this.mesh.o.onPresenceChange?.(); /* the start-up hold is over: the screens ask again */ }, SETTLE_MS);
    carrier.onPresence?.(() => this.tellWhere());
    carrier.onPresence?.(() => this.mesh.chatOwner.wayChanged());   // (the server's word and the direct connections both come through here)
    // WHY always (phase 2): the role can be switched on later; reviewHolding() itself does nothing while this device is the super-host
    if (kpOn) carrier.onPresence?.(() => this.reviewHolding());
    // a device or keeper coming on is a reason to try every frame the relay refused (the link keeps them, one pause per destination)
    if (kpOn) carrier.onPresence?.(() => this.mesh.link?.kick());
    // An injected connection (test world) has no relay client to say "ready", so its own reconnect signal starts the same work.
    if (this.mesh.o.carrier) carrier.onConnected(() => { this.mesh.chatOwner.wayChanged(true); this.mesh.projectOwner.nudgeProjectWatchers(); this.mesh.projectOwner.files?.helloAll(); this.mesh.chatOwner.repNow?.hello(); this.mesh.chatOwner.announceControl(); this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true)); });
    return new Link({
      identity: this.id, setId, carrier, meshDir: this.mesh.dir,
      secrets: () => this.#book.secrets(),
      // WHY (review N3, N12): notes are sealed only under the secret made for exactly the removals this device knows of, and not at all
      // until one is held. Control traffic (roster entries, bundles, heads, requests) uses the FIRST secret, which every device ever paired holds,
      // so it is always readable, including by a device that has just been removed by another (mutual removals must still exchange entries).
      // Third review, finding 7: only `wide` frames (removal bundles, removal entries, the removal-proof answer to a removed device) use the first secret that
      // removed devices still hold; every other control frame uses the secret made for the removals this device knows of, which excludes them.
      sealLabel: (group, _kind, wide) => (group === GROUP_ROSTER && wide ? (this.#core?.oldestLabel() ?? null) : (this.#core?.currentLabel() ?? null)),
      signKeyFor: (d) => this.mesh.roster.knownSignKeyFor(d),
      isRemoved: (d) => this.mesh.roster.isRemoved(d),
      now: this.mesh.o.now,
      // the budget and timers follow the one clock (a test's virtual one); with the real clock this is what the link made for itself anyway
      ...(this.mesh.o.clock ? { budget: new SendBudget(() => (this.mesh.o.clock as Clock).now()), timer: (fn: () => void, ms: number) => (this.mesh.o.clock as Clock).setTimeout(fn, ms) } : {}),
      // The receiver save number lives in the sealed key file (see link.ts for why and where it falls short).
      counter: { get: () => this.#k.receiverSaves, set: async (n) => { await this.mesh.keys.update((k) => { k.receiverSaves = Math.max(k.receiverSaves, n); }); } },
      onFrame: (f) => this.mesh.onFrame(f),
      onEvent: (e, info) => {
        if (e === 'gap' && info.group === GROUP_ROSTER) { this.#rosterGaps++; this.#core?.forgetSaid(); this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true)); }
        // a device that is behind announces its heads at once (at most every 5 s), so the others answer with the proof of what it missed
        if (e === 'waiting' && info.group === GROUP_ROSTER && this.mesh.now() - this.#lastWaitingHeads >= 5_000) { this.#lastWaitingHeads = this.mesh.now(); this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true)); }
      },
      log: this.mesh.o.log,
    });
  }
  run(): void {
    if (!this.#offline) this.#relay?.start();
    // What was lost on the way is made good by telling the others where this device stands, from one place (standing.ts).
    this.#standing = new Standing({
      clock: this.mesh.clock, everyMs: this.mesh.o.headsEveryMs, alone: () => this.alone(),
      tell: (safety) => {
        const rep = this.mesh.chatOwner.repNow;
        if (safety) rep?.hello(); else rep?.summarise();   // (hello also starts every transfer over: what was stuck moves again)
        this.mesh.chatOwner.announceControl();
        this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true));
      },
    });
    this.#standing.start();
    // Work on this device that waited (a claim waiting for a copy, erasing, the device list's turns) is looked at here; nothing is sent unless something needs it.
    const armHeads = (): void => {
      this.#headsTimer = this.mesh.clock.setTimeout(() => { this.mesh.bg('apply the cloud caching switch (it is tried again within half a minute)', this.applyCloudCaching()); this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(this.#core?.storeDue(this.mesh.now()) === true)); if (!this.mesh.stopped) armHeads(); }, Math.min(this.mesh.o.headsEveryMs ?? 30_000, 30_000));
    };
    armHeads();
    // Whatever a previous run left half done is finished now (a killed backend between the steps of a pairing).
    void this.resume().catch(() => this.mesh.o.log('resume-failed'));
    this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(false));
    // The set's super-host statement follows the setting: written for a keeper the set has none for, withdrawn if it names a device that no longer acts.
    this.mesh.bg('publish whether this device is a super-host (it is checked again at the next start)', this.syncRole());
    this.reviewHolding();
  }

  // ---------------------------------------------------------------- super-host role, path and relay-holding automation (design 2.5, 5.10)
  /** Who holds the super-host role, as a hex device id, or null: the set's newest `super-host` statement (crypto/roster.ts `makeSuperHostEntry`; only a device's own
   *  statement takes the role, and a removed device never counts). A statement naming THIS device counts only while it acts as one. */
  /** Write the keys again under what protects them now (boot-hook.ts moves them when the role is turned on). */
  async resealKeys(): Promise<void> { await this.mesh.keys.update(() => undefined); }
  superHostId(): string | null {
    const to = this.mesh.roster.superHostEntry()?.to ?? null;
    return to === toHex(this.id.deviceId) && !this.#keeperOn ? null : to;
  }
  /** The name of ANOTHER device that is the super-host, or null. For asking a person before the role is moved away from it. */
  superHostElsewhere(): string | null {
    const to = this.superHostId();
    if (!to || to === toHex(this.id.deviceId)) return null;
    return this.mesh.roster.activeDevices().find((d) => toHex(d.deviceId) === to)?.name ?? null;
  }
  /** The super-host as a list: empty or ONE id (kept as a list because holding-policy, the path carrier and the keeper path were built for several). */
  keepers(): string[] { const id = this.superHostId(); return id ? [id] : []; }
  isKeeper(deviceHex: string): boolean { return this.superHostId() === deviceHex; }
  /** This device acts as the super-host right now (keeps everything, speaks the keeper path, never runs the relay holding switch). */
  holdsRole(): boolean { return this.#keeperOn; }
  /** WHY at every start: a kill between writing the statement and saving the setting, or a lost setting, must not leave the set believing in a holder that is not acting. */
  private async syncRole(): Promise<void> {
    if (this.#removed || this.mesh.stopped || !this.inSet()) return;
    const e = this.mesh.roster.superHostEntry();
    if (this.#keeperOn && !e) await this.writeRoleStatement(this.id.deviceId);
    else if (!this.#keeperOn && e?.to === toHex(this.id.deviceId)) await this.writeRoleStatement(null);
  }
  /** Write one `super-host` statement (to this device, or "none"), signed above every believable earlier one so it wins by time. */
  private writeRoleStatement(to: Buffer | null): Promise<void> {
    return this.serial(async () => {
      const nowMs = this.mesh.now();
      const at = clampAt(Math.max(nowMs, this.mesh.roster.latestRoleAt(nowMs) + 1), nowMs); // WHY clampAt: the control log's one limit on how far past this clock a time may go (control/clock.ts)
      const entry = makeSuperHostEntry(this.id, to, seenForNextEntry(this.mesh.roster.entries, this.id.deviceId), at);
      // WHY not queued for the relay: the relay only vouches for who may connect (add, remove, rename); the role is between devices
      await this.mesh.roster.append(entry);
      void this.publishRoster([entry]).catch((cause) => reportFailure({ what: 'send the super-host statement to the other devices (it is offered again with the next change)', cause, where: 'mesh.roster' }));
    });
  }
  /** Make THIS device the set's super-host. The statement moves the role from whoever held it (that device stops by itself when it sees this, even if it was off during the move).
   *  Refused by name, nothing written: `phone` (a phone never holds it), `no-secret-store`, `no-chat-store`, `not-in-set`. */
  async makeSuperHost(): Promise<{ ok: true } | { ok: false; reason: 'phone' | 'no-secret-store' | 'no-chat-store' | 'not-in-set' }> {
    if (/android|ios|iphone|ipad/i.test(this.mesh.o.platform)) return { ok: false, reason: 'phone' };
    // WHY the sealer's own word: a device whose key is not held by a real secret store must not be the one box that holds everything (the same rule superhost-key.ts applies before a windowless start; test mode is the rig's throwaway)
    // WHY 'key-file' is accepted (owner, 2026-12-19): a super-host with no OS keeper keeps its key in an owner-only file (superhost-sealer.ts); only the insecure test file is still refused
    if (this.mesh.o.sealer.kind !== 'os-secret-store' && this.mesh.o.sealer.kind !== 'key-file' && !this.mesh.o.testMode) return { ok: false, reason: 'no-secret-store' };
    if (!this.mesh.o.replicator) return { ok: false, reason: 'no-chat-store' };
    if (!this.inSet() || this.#removed || this.mesh.stopped) return { ok: false, reason: 'not-in-set' };
    const self = toHex(this.id.deviceId);
    if (!(this.superHostId() === self && this.#keeperOn)) {
      if (this.mesh.roster.superHostEntry()?.to !== self) await this.writeRoleStatement(this.id.deviceId);
      this.#keeperOn = true;
      await this.#setStoodDown(null);
      await this.mesh.o.onSuperHostChange?.(true);
      this.mesh.projectOwner.superProjects?.soon();
      this.mesh.o.log('super-host-on', {});
    } else if (await this.mesh.o.restartRefused?.()) {
      // WHY: "Try again" on a super-host that would not come back after a restart asks the computer once more
      await this.mesh.o.onSuperHostChange?.(true);
      this.mesh.projectOwner.superProjects?.soon();
    }
    this.#holdWake?.cancel(); this.#holdWake = null;
    this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true));
    return { ok: true };
  }
  /** Stop being the super-host: "none" is written, so the set has no super-host (the other devices do not pick one). Only the holder may; any other device is refused (`not-holder`). */
  async stopSuperHost(): Promise<{ ok: true } | { ok: false; reason: 'not-holder' | 'not-in-set' }> {
    if (!this.inSet() || this.#removed || this.mesh.stopped) return { ok: false, reason: 'not-in-set' };
    const self = toHex(this.id.deviceId);
    // WHY the raw statement too (review): a statement naming this device that it never acted on (role off) must still be withdrawable, or the set is stuck believing in a holder
    if (!this.#keeperOn && this.superHostId() !== self && this.mesh.roster.superHostEntry()?.to !== self) return { ok: false, reason: 'not-holder' };
    if (this.mesh.roster.superHostEntry()?.to === self) await this.writeRoleStatement(null);
    this.#keeperOn = false;
    await this.mesh.o.onSuperHostChange?.(false);
    this.mesh.o.log('super-host-off', {});
    this.reviewHolding();
    this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true));
    return { ok: true };
  }
  /** WHY (review): a removed, refused or departed device must stop acting as the super-host AT ONCE (tray, login entry, keep-awake, super-host.json), not only when a newer statement arrives (reconcileRole returns early once removed). Does not write a statement: a removed device cannot sign for the set. A later re-pair starts with the role off. */
  private roleOffNow(why: string): void {
    if (!this.#keeperOn) return;
    this.#keeperOn = false;
    this.mesh.o.log('super-host-off-' + why, {});
    this.mesh.bg('remember that this device is no longer the super-host', Promise.resolve(this.mesh.o.onSuperHostChange?.(false)));
  }
  /** A newer statement names someone else (or "none"): this device stops acting as the super-host by itself. Called at every roster change; costs nothing while nothing moved. */
  private reconcileRole(): void {
    if (!this.#keeperOn || this.mesh.stopped || this.#removed) return;
    const e = this.mesh.roster.superHostEntry();
    if (!e || e.to === toHex(this.id.deviceId)) return;
    this.#keeperOn = false;
    this.mesh.o.log('super-host-moved-away', {});
    // WHY remembered on disk: the computer that stood down may be nobody's desk (two groups joined, or it was off), so the sentence must still be there when someone looks
    if (e.to) this.mesh.bg('remember which device took over as super-host', this.#setStoodDown(e.to));
    this.mesh.bg('remember that this device is no longer the super-host', Promise.resolve(this.mesh.o.onSuperHostChange?.(false)));
  }
  async #setStoodDown(to: string | null): Promise<void> {
    if (this.#stoodDown === to) return;
    this.#stoodDown = to;
    await writeFileDurable(path.join(this.mesh.dir, 'stood-down.json'), Buffer.from(JSON.stringify({ to })));
  }
  /** Rename THIS device. Names are cleaned like every other (control and look-alike characters removed); an empty name or one over 120 characters is refused by name, nothing written. */
  async renameThisDevice(name: string): Promise<{ ok: true; name: string } | { ok: false; reason: 'empty' | 'too-long' | 'not-in-set' }> {
    if (!this.inSet() || this.#removed || this.mesh.stopped) return { ok: false, reason: 'not-in-set' };
    const typed = String(name).trim();
    if (typed.length > MAX_RENAME_CHARS) return { ok: false, reason: 'too-long' };
    const clean = sanitizeDeviceName(typed);
    if (!typed || clean === 'Unnamed device') return { ok: false, reason: 'empty' };
    const mine = this.mesh.roster.activeDevices().find((d) => d.deviceId.equals(this.id.deviceId));
    if (mine?.name === clean) return { ok: true, name: clean };
    await this.serial(async () => {
      const entry = makeRenameEntry(this.id, clean, seenForNextEntry(this.mesh.roster.entries, this.id.deviceId), this.mesh.now());
      // WHY the relay is owed it (unlike the role): the relay vouches for names too (add, remove, rename), the same path the pairing name-clash rename takes
      await this.mesh.roster.append(entry, { tellRelay: true });
      this.mesh.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay());
      void this.publishRoster([entry]).catch((cause) => reportFailure({ what: 'send the new device name to the other devices (it is offered again with the next change)', cause, where: 'mesh.roster' }));
      this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(true));
    });
    return { ok: true, name: clean };
  }
  /** The relay's holding switch under the rules in holding-policy.ts. Keepers never run it; a device with no keeper in the set does nothing. */
  private reviewHolding(): void {
    const base = this.#pathCarrier ?? this.#base;
    if (this.mesh.stopped || this.#removed || this.#keeperOn || !base?.setHolding || !base.connected) return;
    this.#holdWake?.cancel(); this.#holdWake = null;
    const g = this.mesh.o.holdingGraceMs ?? 20_000;
    const policy = (this.#holdPolicy ??= new HoldingPolicy({ onGraceMs: g, offGraceMs: g }));
    const self = toHex(this.id.deviceId);
    const keepers = this.keepers().filter((h) => h !== self);
    // WHY the relay's presence list ONLY (review F5): the holding switch is one switch for the whole set, so every device must decide from what every device sees the same way. A keeper seen only over
    // a same-wifi link does not count here, or a device on that wifi and a device away from it would flip the switch in opposite directions for ever.
    const on = new Set(base.peersOn?.() ?? []);
    const a = policy.review({ now: this.mesh.now(), haveKeepers: keepers.length > 0, keeperReachable: keepers.some((k) => on.has(k)), userOff: this.#fallbackOff, holding: base.holding?.() ?? null });
    if (a.action) this.mesh.bg('change the relay holding switch for the super-host rules (they are checked again at the next change)', base.setHolding(a.action === 'on').then(() => undefined));
    if (a.wakeInMs !== null) this.#holdWake = this.mesh.clock.setTimeout(() => { this.#holdWake = null; this.reviewHolding(); }, Math.max(10, a.wakeInMs));
  }
  /** Names of the devices frames are waiting for (the link keeps one queue per destination, so a stuck frame for Phone is shown as "Phone", never blamed on the super-host). */
  waitingFor(): string[] {
    const names = new Map(this.mesh.roster.activeDevices().map((d) => [toHex(d.deviceId), d.name]));
    return (this.mesh.link?.outboxBlocked() ?? []).map((b) => (b.to === null ? 'everyone' : (names.get(b.to) ?? b.to.slice(0, 8))));
  }
  /** True while a frame cannot leave because the relay will not hold it and no super-host is reachable (shown as "waiting for the super-host"). */
  waitingForSuperHost(): boolean { return this.#pathCarrier?.waitingForKeeper === true; }

  /** Everything that follows a change to the roster or the secrets, one at a time: save new secrets, wake waiting frames, and send what
   *  DeviceCore says to send (hello, a new secret when it is our turn, requests, heads when `announce`). */
  private afterChange(announce: boolean): Promise<void> {
    const run = async (): Promise<void> => {
      const core = this.#core;
      if (!core || this.mesh.stopped) return;
      // A companion of a set that joined another one finds out here (a `moved` entry of its own set). NOT awaited: following it restarts this service, which waits for this very step to end.
      this.mesh.bg('follow a device set that was joined to another (it is looked at again at the next change)', this.#join.maybeMove().then(() => {
        // WHY: being left behind changes no device list, so nothing else would tell this device's windows
        const left = this.#join.leftBehind() !== null;
        if (left !== this.#saidLeft) { this.#saidLeft = left; this.mesh.o.onRosterChange?.(); }
      }));
      // WHY not stopped for good (convergence): a removal this roster shows can later turn out to have no effect (its signer was itself removed
      // at the same moment, see roster.ts VOID), so a device that sees itself removed only goes QUIET (no secrets made, nothing sent of its own,
      // no notes) and still reads and answers roster traffic; it resumes by itself if the removal is voided. A removal by the RELAY is final.
      // a device the roster no longer lists loses its direct socket at once (the carrier's own 5 s re-check is only the backstop)
      this.#direct?.revalidate();
      await this.#direct?.setActive(this.directWanted());   // (the first other device opens the listener; the last one leaving closes it)
      this.tellWhere();   // (a device that has only just joined may be on already)
      // a removed device stops being a watcher at once (its frames are refused too: isMember)
      if (this.mesh.watching) for (const id of this.mesh.roster.removedIds()) this.mesh.watching.router.dropDevice(id);
      for (const id of this.mesh.roster.removedIds()) meshWatcher()?.dropCardsOf?.(id);
      // a removal can change a chat's host or what a device owes (a release on behalf of a removed owner): look at every chat again when the removed set changed
      if (this.mesh.chatOwner.ctl && this.mesh.roster.removedIds().size !== this.#removedSeen) { this.#removedSeen = this.mesh.roster.removedIds().size; for (const c of await this.mesh.chatOwner.ctl.chats()) this.mesh.bg('apply a control change (host, duties; the next change applies it again)', this.mesh.onControlChanged(c)); }
      // a claim that waits for the host's copy to arrive here (it needs the lines, not just the host's word) is looked at again at every tick
      for (const c of this.mesh.chatOwner.erasing) this.mesh.chatOwner.eraseSoon(c);   // (copies and files that arrived since, and ones left in use)
      if (this.mesh.chatOwner.hostChangeNow) for (const c of [...this.mesh.chatOwner.hostChangeNow.waitingChats(), ...this.mesh.chatOwner.hostWaiting]) this.mesh.bg('apply a control change (host, duties; the next change applies it again)', this.mesh.onControlChanged(c));
      if (this.#removed) return;
      const r = await core.tick(this.mesh.now(), announce);
      await this.persistBook();
      this.emit(r.out);
      if (this.#planTimer) { this.#planTimer.cancel(); this.#planTimer = null; }
      if (r.nextAt !== null) {
        this.#planTimer = this.mesh.clock.setTimeout(() => { this.#planTimer = null; this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(false)); }, Math.max(10, r.nextAt - this.mesh.now()));
      }
      this.mesh.link?.retryPending();
      this.mesh.link?.kick();
      this.reconcileRole(); // a newer super-host statement may name someone else: this device then stops being the super-host by itself
      this.reviewHolding(); // a super-host statement may have arrived or been withdrawn
      this.mesh.o.onRosterChange?.();
    };
    const p = this.#afterChain.then(run, run);
    this.#afterChain = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed step from blocking the chain */
    return p;
  }
  #lastWaitingHeads = 0;
  private emit(out: Out[]): void {
    // optional: a frame that needs the current secret when none is held yet is dropped, not queued (it would block the bundle that creates that secret); heads and requests repeat, live
    for (const o of out) if (o.again) this.mesh.link?.sendLive({ group: GROUP_ROSTER, kind: o.kind, body: o.body, to: o.to, wide: o.wide === true }); else void this.mesh.link?.sendDurable({ group: GROUP_ROSTER, kind: o.kind, body: o.body, to: o.to, wide: o.wide === true, optional: o.wide !== true, ...(o.kind === KIND_HEADS ? { replaces: `${KIND_HEADS}/${o.to ? toHex(o.to) : '*'}` } : {}) }).catch((cause) => { if (!(this.mesh.closedForGood && endOfService(cause))) reportFailure({ what: 'send a device-list frame (heads and requests repeat)', cause, where: 'mesh.roster' }); });
  }
  private async persistBook(): Promise<void> {
    // WHY: while a set switch commits, the key file is being replaced; the old set's secrets (same generation numbers as the new set's) must never be merged into it
    if (this.mesh.switching || !this.#book.dirty) return;
    const held = [...this.#book.held];
    await this.mesh.keys.update((k) => {
      for (const [label, h] of held) {
        k.secrets.set(label, h.secret);
        if (h.stmt) (k.stmts ??= new Map()).set(label, encodeStatement(h.stmt));
      }
    });
    // WHY only now: a second caller during the save must do its own save, or its frame is acknowledged before the secret is on disk
    if (held.length === this.#book.held.size && held.every(([label, h]) => this.#book.held.get(label) === h)) this.#book.dirty = false;
  }
  /** Where each device was last told to be (same-wifi), sealed like the keys; an entry goes when its device is removed. */
  private async directAddresses(): Promise<NonNullable<DirectOptions['remembered']>> {
    const file = path.join(this.mesh.dir, 'direct-last.sealed'); const sealer = this.mesh.o.sealer;
    let list: Array<[string, Remembered]> = []; let saving = Promise.resolve();
    try { const raw = await readFileIfExists(file); if (raw) list = JSON.parse(sealer.open(raw).toString('utf8')) as typeof list; } catch (cause) { reportFailure({ what: 'read where the other devices were last on this network (they are learned again from the server)', cause, where: 'mesh.service' }); }
    return { list, save: (next) => { saving = saving.then(() => writeFileDurable(file, sealer.seal(Buffer.from(JSON.stringify(next))), 0o600)).catch((cause) => reportFailure({ what: 'keep where the other devices are on this network', cause, where: 'mesh.service' })); } };
  }
  async loadSettings(): Promise<void> {
    const got = await loadKept(path.join(this.mesh.dir, 'mesh-settings.json'), (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v as { directEnabled?: unknown; directAskShown?: unknown } : undefined));
    if (!got) return;
    // WHY off: the choice cannot be read, and "off" must never turn into "on" by itself
    if (got === 'damaged') { this.#directChosen = false; reportFailure({ what: 'read the mesh settings file (same-wifi stays off until it is switched on)', cause: new Error('both copies are damaged'), where: 'mesh.service' }); return; }
    this.#directAsk = got.value.directAskShown === true;
    this.#directChosen = typeof got.value.directEnabled === 'boolean' ? got.value.directEnabled : null;
  }
  /** The file holds the same-wifi choice, and exists only once it was chosen. */
  private async saveSettings(): Promise<void> {
    await saveKept(path.join(this.mesh.dir, 'mesh-settings.json'), { ...(this.#directChosen === null ? {} : { directEnabled: this.#directChosen }), ...(this.#directAsk ? { directAskShown: true } : {}) });
  }
  /** The person's same-wifi choice (null = never chosen: on, per DECISIONS section 9: same wifi is used whenever it is available). */
  #directChosen: boolean | null = null;
  /** Has the person answered the network-access window once? Only asked of on Windows and macOS (the system asks about network access the first time a program listens; the app shows its own explanation first). */
  #directAsk = false;
  private directNeedsAsk(): boolean { return (this.mesh.o.platform === 'win32' || this.mesh.o.platform === 'darwin') && !this.#directAsk; }
  /** Listen and announce? WHY not with only one device in the set: there is nobody to connect to, and someone who never pairs gets no open port and no firewall question. */
  private directWanted(): boolean { return this.#directChosen !== false && !this.directNeedsAsk() && this.mesh.roster.activeDevices().length > 1; }
  /** Same-wifi setting: `enabled` is the saved choice, `available` is whether this build runs the path at all (direct/index.ts), `needsAsk` is true while Windows or macOS still waits for the person to answer the network-access window (nothing listens until then), and only once there is another device to find. */
  directSetting(): { enabled: boolean; available: boolean; needsAsk?: true } { return { enabled: this.#directChosen !== false, available: this.#direct !== null, ...(this.directNeedsAsk() && this.mesh.roster.activeDevices().length > 1 ? { needsAsk: true as const } : {}) }; }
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
  deviceName(hex: string): string | null { return this.mesh.roster.activeDevices().find((d) => toHex(d.deviceId) === hex)?.name ?? null; }
  /** Who is on right now, without asking: THE rule for calling a device off or sending it files. The relay's list alone is not it: a device can be connected over the same wifi only, or be sending us data. Undefined: cannot tell. */
  onNow(): string[] | undefined {
    const relay = (this.#pathCarrier ?? this.#base)?.peersOn?.();
    if (!relay) return undefined;
    const sending = this.mesh.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((h) => this.heardFrom(h, HEARD_MS));
    return [...new Set([...relay, ...(this.#direct?.peerIds() ?? []), ...sending])];
  }
  /** Another device came on: it is told where this one stands, and tells this one, whatever either of them missed. */
  private noteAppeared(): void {
    const self = toHex(this.id.deviceId); const on = this.onNow() ?? this.#direct?.peerIds() ?? [];
    if (on.some((d) => d !== self && !this.#seenOn.has(d))) this.standingSoon();
    this.#seenOn = new Set(on);
  }
  /** Nobody else is on (not known yet = somebody may be). */
  private alone(): boolean {
    const self = toHex(this.id.deviceId); const on = this.onNow() ?? this.#direct?.peerIds();
    return !!on && !on.some((d) => d !== self);
  }
  /** Something the others should hold changed here. */
  standingSoon(): void { this.#standing?.soon(); }
  /** Only 'known' lets another device be called off: 'starting' is the first moments while the relay has not answered, 'unknown' is after them. */
  whoIsOn(): 'known' | 'starting' | 'unknown' {
    const c = this.#base;
    if (c && (c.heard?.() ?? c.connected)) return 'known';
    return this.mesh.now() - this.#startedAt < SETTLE_MS ? 'starting' : 'unknown';
  }
  #startedAt = 0;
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
  // ---------------------------------------------------------------- the two switches on the Devices screen
  /** "Enable cloud caching?": the set's value, else what this device's own switch says (on). */
  async cloudCaching(): Promise<boolean> { const v = (await this.mesh.settingsOf(SET_PREFS_KEY)).cloudCaching; return typeof v === 'boolean' ? v : !this.#fallbackOff; }
  /** WHY written to the records log first: the switch is one for every device, and it must hold even when the relay is not connected right now. */
  async setCloudCaching(on: boolean): Promise<void> { await this.mesh.setSetting(SET_PREFS_KEY, 'cloudCaching', on); await this.applyCloudCaching(); }
  /** Make this device's relay-holding behaviour and the relay itself match the set's switch. Does nothing until someone has used the switch. */
  async applyCloudCaching(): Promise<void> {
    const on = (await this.mesh.settingsOf(SET_PREFS_KEY)).cloudCaching;
    if (typeof on !== 'boolean' || this.mesh.stopped) return;
    if (this.#fallbackOff === on) { this.#fallbackOff = !on; await writeFileDurable(path.join(this.mesh.dir, 'relay-fallback.json'), Buffer.from(JSON.stringify({ off: !on }))); }
    const relay = this.#relay as RelayClient | null;
    const base = this.#base;
    if (relay ? relay.state !== 'ready' : !base?.connected) return; // the half-minute check applies it once connected
    if ((relay ? relay.holding : base?.holding?.()) === on) return;
    // WHY with a super-host the automation decides when to turn it back ON (holding-policy.ts): the relay stays off while the keeper is reachable
    if (on && this.keepers().some((h) => h !== toHex(this.id.deviceId))) { this.reviewHolding(); return; }
    if (relay) await relay.setHolding(on); else await base?.setHolding?.(on);
  }
  /** This device's own name: what the set lists it as, else what it would pair as. */
  /** Members a newer YouCoded added in a way this one cannot use (crypto/roster.ts `unusable`). */
  newerDevices(): Set<string> {
    return (this.mesh.roster.verified as import('./crypto/roster').RosterVerifier | null)?.newer() ?? new Set();
  }
  unusableDevices(): Set<string> {
    return (this.mesh.roster.verified as import('./crypto/roster').RosterVerifier | null)?.unusable() ?? new Set();
  }
  selfName(): string { return this.mesh.roster.verified ? (this.mesh.roster.activeDevices().find((d) => d.deviceId.equals(this.id.deviceId))?.name ?? this.mesh.o.deviceName) : this.mesh.o.deviceName; }

  // ---------------------------------------------------------------- incoming frames
  /** Devices told where this one listens, and when. */
  readonly #toldWhere = new Map<string, number>();
  /** Tell each device that is on the relay and not connected over the same wifi where to reach this one (direct/where.ts): once when it comes on, again if the connection is lost or this device's addresses change. */
  private tellWhere(): void {
    const direct = this.#direct; const base = this.#base;
    if (!direct || this.mesh.o.direct?.tell === false || !base?.connected) { this.#toldWhere.clear(); return; }
    const on = new Set(base.peersOn?.() ?? []);
    for (const peer of this.#toldWhere.keys()) if (!on.has(peer)) this.#toldWhere.delete(peer);
    for (const peer of on) {
      const last = this.#toldWhere.get(peer);
      if (direct.hasPeer(peer) || (last !== undefined && this.mesh.now() - last < TELL_AGAIN_MS) || !this.isMember(peer)) continue;
      this.sendWhere(peer, true);
    }
  }
  private sendWhere(peer: string, ask: boolean): void {
    const w = this.#direct?.whereFor(peer, ask);
    if (w && this.mesh.link?.sendLive({ group: GROUP_ROSTER, kind: KIND_WHERE, body: whereBody(w), to: Buffer.from(peer, 'hex') })) this.#toldWhere.set(peer, this.mesh.now());
  }
  onWhere(from: Buffer, body: unknown): void {
    const w = parseWhere(body); const direct = this.#direct;
    if (!w || !direct) return;
    const peer = toHex(from);
    if (w.ask) this.sendWhere(peer, false);   // (answered BEFORE calling: the other side must be told before it can call at the same moment)
    direct.reach(peer, w);
  }
  /** When each device last sent us a piece of something big (a copy's piece), or any answer about a copy (the fetch client writes here too). Real time: it measures the link. */
  readonly #heardAt = new Map<string, number>();
  heardFrom(device: string, within: number): boolean { const at = this.#heardAt.get(device); return at !== undefined && Date.now() - at < within; }
  #askedWaitingAt = -Infinity;
  /** WHY: a frozen or sleeping computer stays on the relay's list until somebody asks and the relay finds it silent (70 s without a ping). */
  askAgainWhileWaiting(): void {
    const now = this.mesh.now();
    if (now - this.#askedWaitingAt < ASK_WHILE_WAITING_MS || !this.#base?.connected) return;
    this.#askedWaitingAt = now;
    this.mesh.bg('look again at who is on while waiting for another computer (the next wait asks again)', this.mesh.devicesOnline());
  }
  /** Is that device on, without asking: the relay's list, a same-wifi link, or data it is sending. The one rule `devicesOnline` answers by. */
  isOn(device: string): boolean {
    const c = this.#pathCarrier ?? this.#base;   // (with no connection of our own its list is old news)
    return (!!c?.connected && !!this.onNow()?.includes(device)) || !!this.#direct?.peerIds().includes(device) || this.heardFrom(device, HEARD_MS);
  }
  /** Which ways lead to that device right now: the direct connection and the server, each there or not. */
  wayTo(device: string): string { return `${!!this.#direct?.peerIds().includes(device)}:${!!this.#base?.connected && !!this.#base.peersOn?.().includes(device)}`; }
  /** The frames no other part of the Mesh claims: the device set's own, and the test note. */
  async onFrame(f: LinkFrame): Promise<void> {
    // A verified frame from a device proves it exists and holds the set secret: a pairing it came out of is complete.
    this.confirmJoin(toHex(f.header.from));
    const core = this.#core;
    if (!core || f.group !== GROUP_ROSTER) {
      this.mesh.requireMember(f);
      if (f.header.kind === KIND_NOTE && f.group === GROUP_TEST_NOTE && this.mesh.o.testMode) {
        this.inbox.push({ from: toHex(f.header.from), counter: f.header.counter, text: parseNoteBody(f.body) });
      }
      return; // any other kind is ignored: this layer does not know it
    }
    const r = await core.onMessage(f.header.kind, f.body, f.header.from, this.mesh.now());
    this.mirrorCounts();
    // WHY the secrets are saved BEFORE this handler returns: the link saves its read position right after, and a secret received in this
    // frame that was not yet on disk would be lost by a kill in between (nobody would send it again).
    await this.persistBook();
    this.emit(r.out);
    if (r.wait) throw new FrameWait('roster-entry');
    if (r.reject) throw new FrameReject(r.reject);
    if (r.changed) this.mesh.bg('work through a device-set change (it runs again at the next change or timer tick)', this.afterChange(false));
  }
  private mirrorCounts(): void {
    if (!this.#core) return;
    for (const [k, n] of Object.entries(this.#core.counts)) this.#rosterRejected.set(k, n);
  }

  // ---------------------------------------------------------------- operations
  /** Did this device make the set it is in (rather than join it)? False when that cannot be told. */
  isFirstDeviceOfSet(): boolean { const first = this.mesh.roster.entries[0]; return this.inSet() && !!first && first.device.equals(this.id.deviceId); }
  /** First device: make the set (genesis entry, generation-1 secret). The relay creates the room when this device first connects. */
  async createSet(): Promise<void> {
    if (this.inSet()) throw new Error('already in a set');
    const genesis = makeGenesisEntry(this.id, this.mesh.o.deviceName, this.mesh.o.platform, this.mesh.now());
    const setId = setIdFor(this.id.signKey);
    const secret = newSetSecret();
    const stmt = signStatement(this.id, { set: setId, removed: [], members: [this.id.deviceId], secret });
    await this.mesh.roster.switchTo([genesis], (k) => { k.setId = setId; k.secrets = new Map([[stmt.label, secret]]); k.stmts = new Map([[stmt.label, encodeStatement(stmt)]]); });
    await this.mesh.activate();
  }

  private makeHost(): PairingHost {
    return new PairingHost({
      identity: this.id, setId: this.#k.setId as Buffer, secrets: () => this.#book.secrets(), stmts: () => new Map([...this.#book.held].filter(([, h]) => h.stmt).map(([l, h]) => [l, encodeStatement(h.stmt as never)])), roster: this.mesh.roster, now: this.mesh.o.now,
      hostCounts: () => this.#holdings,
      // WHY (crossing joins): once BOTH people said yes, this set records "taking a join in" in its roster just before the joiner is added; refused when this set is itself sending devices out
      // The relay must know the newcomer's public key before the newcomer can sign in: a statement signed by THIS device. Runs BEFORE the
      // add is written to our log (pair-flow.ts), so a refusal leaves nothing to undo.
      admitAtRelay: async (_signKeyHex, entry) => {
        if (!this.#relay) return;
        const dev = toHex(deviceIdFor((entry.body as { signKey: Uint8Array }).signKey));
        // The pairing is recorded as UNCONFIRMED before the relay hears of it: a kill from here on is recovered at the next start
        // (finish the add, then roll it back by a removal if the new device never shows up).
        await this.#sync.addJoin({ dev, entry: Buffer.from(encodeEntry(entry)).toString('base64'), at: this.mesh.now() });
        let r: string;
        try { r = await this.putAtRelay(entry); } catch (e) { r = 'network'; console.log('DIAG put threw', (e as Error).message); }
        console.log('DIAG relay add', r, 'host knows dev:', this.mesh.roster.entries.some((x) => x.kind === 'add' && toHex(deviceIdFor((x.body as { signKey: Uint8Array }).signKey)) === dev), 'dev', dev.slice(0, 8));
        if (r !== 'ok') {
          await this.#sync.removeJoin(dev); // the relay did not take it: there is nothing to confirm or roll back
          throw new Error(`relay refused the new device: ${r} dev=${dev.slice(0, 8)} listKnows=${this.mesh.roster.entries.filter((x) => (x.kind === 'add' && toHex(deviceIdFor((x.body as { signKey: Uint8Array }).signKey)) === dev)).length} removed=${this.mesh.roster.isRemoved(Buffer.from(dev, 'hex'))} entries=${this.mesh.roster.entries.length}`);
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
    const intro = this.mesh.roster.introductionOf(entry.device);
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
    if (this.#draining) { this.#drainAgain = true; return; }
    this.#draining = true;
    try {
      for (;;) {
        // WHY a removal goes first: a lost or stolen device must not wait behind a rename or a new device the relay will not take just now.
        const kindOf = (x: string): string | undefined => this.mesh.roster.entryById(Buffer.from(x, 'hex'))?.kind;
        const id = this.#sync.pending.find((x) => kindOf(x) === 'remove') ?? this.#sync.pending[0];
        if (!id) break;
        if (!this.#relay || this.#relay.state !== 'ready' || this.mesh.stopped) break;
        const entry = this.mesh.roster.entryById(Buffer.from(id, 'hex'));
        if (!entry) { await this.#sync.settle(id, false); this.settled(id, 'refused'); continue; } // no such entry: nothing to tell
        let r: string;
        try { r = await this.putAtRelay(entry); } catch { r = 'network'; }
        // WHY: nothing is saved after stop(). If the relay took the entry just now, the next start offers it again and the relay answers 'duplicate', which counts as accepted.
        if (this.mesh.stopped) break;
        if (r === 'ok' || (entry.kind === 'add' && ADD_PATIENCE.has(r)) || (entry.kind === 'remove' && r === 'not-found')) {
          // 'not-found' on a removal: the relay already has that device as gone: the outcome we wanted.
          await this.#sync.settle(id, true);
          this.settled(id, 'ok');
          if (entry.kind === 'remove') await this.afterRelayRemoval(entry);
          continue;
        }
        if (r === 'network' || TRANSIENT.has(r)) { this.scheduleRelayRetry(); break; }
        // A refusal that will not change (a banned device, a signer the relay does not know): counted and shown, never retried forever.
        this.#refusals.set(r, (this.#refusals.get(r) ?? 0) + 1);
        this.mesh.o.log('relay-roster-refused', { reason: r, kind: entry.kind });
        await this.#sync.settle(id, false);
        this.settled(id, 'refused');
      }
    } finally {
      this.#draining = false;
      if (this.#drainAgain) { this.#drainAgain = false; this.mesh.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay()); }
    }
  }
  /** The server has the removal: an add of that device still waiting must not follow it there, and what waits to carry the removal can go now. */
  private async afterRelayRemoval(removal: SignedEntry): Promise<void> {
    const gone = toHex(Buffer.from((removal.body as { target: Uint8Array }).target));
    for (const id of [...this.#sync.pending]) {
      const e = this.mesh.roster.entryById(Buffer.from(id, 'hex'));
      if (e?.kind === 'add' && toHex(deviceIdFor((e.body as { signKey: Uint8Array }).signKey)) === gone) { await this.#sync.settle(id, false); this.settled(id, 'refused'); }
    }
    this.mesh.link?.kick();
  }
  private scheduleRelayRetry(): void {
    if (this.#retryTimer || this.mesh.stopped) return;
    const delay = Math.min(30_000, (this.mesh.o.relayRetryMs ?? 2000) * 2 ** Math.min(this.#retryAttempt++, 5));
    this.#retryTimer = setTimeout(() => { this.#retryTimer = null; this.mesh.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay()); }, delay);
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
    this.mesh.bg('save that a new device finished joining (it is confirmed again at the next reconnect)', this.#sync.removeJoin(dev));
  }

  /** After a start: finish what a previous run left half done (a pairing the relay accepted whose add may not have reached the log). */
  private async resume(): Promise<void> {
    for (const j of this.#sync.joins) {
      try {
        const entry = parseEntry(Buffer.from(j.entry, 'base64'));
        if (!this.mesh.roster.has(entry.id)) {
          await this.mesh.roster.append(entry);
          void this.publishRoster([entry]).catch((cause) => reportFailure({ what: 'send the updated device list to the other devices (it is offered again with the next change)', cause, where: 'mesh.roster' }));
        }
        if (this.mesh.roster.confirmedIds().has(j.dev)) await this.#sync.removeJoin(j.dev);
      } catch { await this.#sync.removeJoin(j.dev); }
    }
    this.mesh.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay());
  }

  /** Count what this device holds (chats and projects) for the combine-or-cancel screens of a join. Called before an invite is opened or a code is typed; a direct-carrier caller calls it itself. */
  async refreshHoldings(): Promise<void> {
    try {
      // (Home is on every device's list without anyone having made it a project)
      const listed = this.mesh.o.listedFolders?.().filter((f) => path.resolve(f) !== path.resolve(this.mesh.o.homeFolder ?? ''));
      const mine = listed && (await Promise.all(listed.map((f) => fs.promises.access(f).then(() => [f], () => [] as string[] /* benign: the folder is gone, so it is not counted */)))).flat();
      this.#holdings = this.mesh.o.holdings ? await this.mesh.o.holdings() : { chats: this.mesh.chatOwner.repNow ? (await this.mesh.chats()).length : 0, projects: mine?.length ?? null };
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
    const client = new MeetingClient({ url: this.mesh.o.relayUrl as string, id, role: 'host', ticket, log: this.mesh.o.log });
    const lifetime = setTimeout(() => this.closeHostMeeting(), Math.max(1000, inv.invite.expiresAt - this.mesh.now()));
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
    // (closed by the other end or the relay: our own closing clears #hostMeeting first)
    client.on('closed', () => {
      const hm = this.#hostMeeting;
      if (hm?.client !== client) return;
      host.dropConnection(`g${hm.gen}`);
      this.closeHostMeeting();
    });
    await client.connect();
    return { code: newTypedCode(inv.code, meetingPart).display, meeting: id };
  }
  /** Is this a device of the set now (not removed)? */
  isMember(devHex: string): boolean { return this.mesh.roster.activeDevices().some((d) => toHex(d.deviceId) === devHex); }
  /** Devices (hex ids) that are connected right now, over the relay or the same-wifi path. Each member is noted as just heard. WHY here: the Devices screen and the 30-day offer both need "who is on", and a device that has been connected for weeks has no recent 'on' event of its own. Never throws; a relay that cannot answer within 4 seconds is treated as not answering (and the offer then waits: presenceOkSince). */
  async devicesOnline(fresh = false): Promise<string[]> {
    let ok = false;
    try {
      if (this.#base?.askWhoIsOn && this.#base.connected) {
        const r = this.#base.askWhoIsOn(fresh);
        r.catch(() => undefined /* benign: a late failure after the timeout below is already handled as "not answering" */);
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([r, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('presence timeout')), 4000); timer.unref?.(); })]).finally(() => clearTimeout(timer));
        ok = true;
      }
    } catch {
      /* benign: the 30-day offer waits (presenceOkSince is cleared below). A late answer is a busy link and says nothing about who is off: the list stands as it was */
    }
    const on = new Set(this.onNow() ?? this.#direct?.peerIds() ?? []);
    this.#presenceOkSince = ok ? (this.#presenceOkSince ?? this.mesh.now()) : null;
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
    const merge = this.inSet() ? { roster: [...this.mesh.roster.entries], counts: this.#holdings } : undefined;
    // WHY refused here: a device its own set has removed must not use someone else's pairing to look like a member of anything
    // (a relay that refuses this device while its own list still shows it is how a removed device finds out: that is a reason to refuse too, loudly)
    if (merge && (this.#removed || this.#relayRefusesMe || this.mesh.roster.isRemoved(this.id.deviceId))) throw new JoinRefused('removed-device');
    this.#merging = !!merge;
    this.#joiner = { j: new PairingJoiner(this.id, invite, { name: this.mesh.o.deviceName, platform: this.mesh.o.platform }, merge), identity: this.id };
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
        // TWO SETS JOINING: nothing is adopted the ordinary way. The note saved here is the decision; following it (as every device does) happens in the background.
        try { await this.#join.join(res); }
        catch (e) {
          if (e instanceof JoinRefused) { this.#joiner = null; this.#merging = false; return { out, stage: 'failed', sas: res.sas, done: false, failed: `join-refused:${e.why}` }; }
          throw e;
        }
        this.#joiner = null; this.#merging = false;
        this.#joinState = { stage: 'merging', sas: res.sas, done: false };
        this.mesh.bg('finish joining two device sets (it is tried again at the next change)', this.#join.maybeMove());
        return { out, stage: 'merging', sas: res.sas, done: false };
      }
      await adoptPairing(res, this.mesh.roster);
      this.#joiner = null;
      await this.mesh.activate();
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
    const v = this.mesh.roster.verified;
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
    if (!this.mesh.o.relayUrl) throw new NoRelayConfiguredError();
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
    const client = new MeetingClient({ url: this.mesh.o.relayUrl, id: meetingIdFor(utf8(meetingPart)).toString('hex'), role: 'guest', log: this.mesh.o.log });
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
    const gone = (): void => { void chain.then(() => {
      if (this.#joinMeeting !== client || this.#joinState.done || this.#joinState.failed || this.#joinState.stage === 'merging') return;
      this.#joinState = { ...this.#joinState, failed: 'meeting-ended' };
      this.#joiner = null; this.#merging = false;
    }); };
    client.on('ended', gone);
    client.on('closed', gone);
    await client.connect();
    client.send(first);
  }
  /** WHY (review finding 1): a pairing that failed after the host wrote the add leaves this device's id banned in the set (a device id can
   *  never be added twice). A device that is not in a set owns nothing under its old identity, so a SECOND attempt starts with a new one. */
  private async freshIdentityForRetry(): Promise<void> {
    await this.mesh.keys.update((k) => { if (k.tried) k.identity = generateIdentity(); k.tried = true; });
  }
  joinStatus(): { stage: string; sas?: string; hostName?: string; done: boolean; failed?: string; offer?: MergeOffer; refusal?: { why: string; have: number; joining: number } } {
    return { ...this.#joinState, ...(this.#joinState.sas && this.#joinHostName ? { hostName: this.#joinHostName } : {}) };
  }

  private async publishRoster(entries: SignedEntry[]): Promise<void> {
    if (!this.mesh.link) return;
    // a frame carrying a removal is wide: a removed device (and the other half of a mutual removal) must be able to read it
    const wide = entries.some((e) => e.kind === 'remove');
    await this.mesh.link.sendDurable({ group: GROUP_ROSTER, kind: KIND_ROSTER, body: rosterBody(entries), wide, optional: !wide });
  }

  /** Test mode only: send a note to every device in the set. */
  async sendNote(text: string, to?: string): Promise<{ counter: number }> {
    if (!this.mesh.o.testMode) throw new Error('notes exist only in test mode');
    if (this.#removed || this.mesh.roster.isRemoved(this.id.deviceId)) throw new Error('removed from the set');
    if (!this.mesh.link) throw new Error('not connected to a set');
    // line: true marks a chat line for the relay (30-day keep, may be released under pressure); roster frames are control data and are not marked.
    return this.mesh.link.sendDurable({ group: GROUP_TEST_NOTE, kind: KIND_NOTE, body: noteBody(text), to: to ? Buffer.from(to, 'hex') : undefined, line: true });
  }

  /** Which notices this device has already shown, as keys: a bare device id = "added" (the file's original meaning, so an older file still reads right), `removed:<id>` = "removed". */
  private async readShownNotices(): Promise<string[]> {
    const file = path.join(this.mesh.dir, 'devices-shown.json');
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
    const v = this.mesh.roster.verified;
    const self = toHex(this.id.deviceId);
    if (!v) return [];
    // WHY the removed device gets ONE notice of its own and nothing else: it is told who removed it, once, from the signed removal (never from the relay's say-so, which names nobody).
    // Until it holds that removal entry it cannot name anyone, so it says nothing rather than guess; a device that removed ITSELF knows and says nothing.
    // a removal this device holds only as a CHECKED STATEMENT from the relay's refusal (it never received the entry itself): the signer is named from the statement, exactly as from an entry
    if (this.#removedBy && !this.mesh.roster.isRemoved(this.id.deviceId)) {
      const key = `removed:${self}`;
      if (this.#removedBy === self || (await this.readShownNotices()).includes(key)) return [];
      return [{ key, kind: 'removed-here', device: self, name: v.devices.get(self)?.name ?? self.slice(0, 8), by: this.#removedBy, byName: v.devices.get(this.#removedBy)?.name ?? '' }];
    }
    if (this.mesh.roster.isRemoved(this.id.deviceId)) {
      const entry = this.mesh.roster.entries.find((e) => this.mesh.roster.removalIdsOf(self).includes(toHex(e.id)));
      const signer = entry ? v.facts.get(toHex(entry.id))?.signer : undefined;
      const key = `removed:${self}`;
      if (!entry || !signer || signer === self || (await this.readShownNotices()).includes(key)) return [];
      return [{ key, kind: 'removed-here', device: self, name: v.devices.get(self)?.name ?? self.slice(0, 8), by: signer, byName: v.devices.get(signer)?.name ?? '' }];
    }
    if (this.#removed) return [];
    const mine = this.mesh.roster.entries.find((e) => e.kind === 'add' && !v.facts.get(toHex(e.id))?.void && toHex(deviceIdFor((e.body as { signKey?: Uint8Array }).signKey ?? new Uint8Array(32))) === self);
    if (!mine) return [];
    const shown = new Set(await this.readShownNotices());
    const gone = this.mesh.roster.removedIds();
    const out: DeviceNotice[] = [];
    for (const e of this.mesh.roster.entries) {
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
    const names = this.mesh.roster.activeDevices().filter((d) => toHex(d.deviceId) !== self).map((d) => d.name);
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
    // WHY: while the device is leaving the set (forgetRemovedSet), a statement from the relay must mark nothing
    if (this.mesh.switching) { this.mesh.o.log('removal-statement-ignored-leaving'); return; }
    if (this.#removed || !this.#k.setId) return;
    // WHY: a statement that arrives while the relay is ACCEPTING this device contradicts itself (it is a member there): it is not believed, and nothing is marked
    if (this.#relay?.state === 'ready') { this.mesh.o.log('removal-statement-ignored-relay-accepts-this-device'); return; }
    try {
      const trusted = new Map<string, Buffer>();
      for (const d of this.mesh.roster.activeDevices()) trusted.set(toHex(d.deviceId), d.signKey);
      const verdict = checkRemovalChain({ room: this.#k.setId, self: this.id.deviceId, trusted, chain: (st as { chain?: unknown } | null)?.chain });
      if (!verdict.ok) { this.#removalRefused = verdict.why; this.mesh.o.log('removal-statement-not-believed', { why: verdict.why }); return; }
      this.#removalRefused = null;
      this.#removedBy = verdict.by;
      this.#removedBelieved = true;
      this.#removed = true;
      this.roleOffNow('removed');
      this.#relayRefusesMe = false; // it is known now, not a refusal it keeps retrying
      // WHY the link stays up where there is a same-wifi path: this removal is only what the relay handed over and can be false, and the other devices on this network know better. A device that really was
      // removed gets nothing there: the others refuse it, and they hold a newer secret.
      if (!this.#direct) await this.mesh.link?.stop();
      // WHY the set is checked inside the save: a leave queued meanwhile must not be followed by a mark that belongs to the identity it dropped
      const room = this.#k.setId;
      await this.mesh.keys.update((k) => { if (room && k.setId?.equals(room)) k.removed = { by: verdict.by }; });
      this.mesh.o.log('removed-statement-verified');
      this.mesh.o.onRosterChange?.(); // WHY: tell the open windows (see the relay 'removed' event above)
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
   * again the saved mark and the notice are dropped and the device carries on. Only the person's own Join leaves the set (forgetRemovedSet).
   */
  private async healRemoval(): Promise<void> {
    if (!this.#removedBelieved) return;
    this.#removed = false; this.#removedBy = null; this.#removedBelieved = false; this.#removalRefused = null;
    await this.mesh.keys.update((k) => { k.removed = null; });
    this.mesh.o.log('removal-withdrawn');
    await this.mesh.restartLive(); // the link was stopped when the removal was believed
    // WHY a second line: the first comes before the link is rebuilt; this one says the device is whole again (a caller or a test that wants to use the link waits for it)
    this.mesh.o.log('removal-healed');
  }
  /**
   * A device whose person Joins while it KNOWS it was removed (a checked statement, a removal in its own log), or while the relay turns it away as a non-member (removed with nothing to check, never listed, or a
   * group erased or retired), is "not in any set" for pairing: its old keys are dropped, it gets a NEW identity (the old key stays removed for ever and can never come back), the old device list is put away,
   * and it joins the ordinary way, as a new member that a device of the group confirms ("Add this device?" and the matching number). What it holds stays: the chat store, the copy of each chat and the chat
   * files are not touched. WHY dropping the secret is safe even if the relay lied: a wrongly believed removal costs a re-pair, never data, and the old secret must not be reused. ONE save (new identity, no set,
   * empty list, nothing owed).
   */
  async forgetRemovedSet(): Promise<void> {
    if (!this.#k.setId || !(this.removedHere() || this.#relayRefusesMe || this.#groupRefuses)) throw new Error('this device was not removed or turned away');
    this.mesh.switching = true; this.mesh.stopped = true;
    this.roleOffNow('left-set');
    await this.mesh.shutdownLive();
    const old = toHex(this.#k.setId);
    await this.mesh.roster.switchTo([], (k) => {
      k.past.push(old);
      k.identity = generateIdentity(); k.setId = null; k.secrets = new Map(); k.stmts = new Map();
      k.relay = nothingOwed(); k.removed = null; k.joined = null; k.tried = false; k.receiverSaves = 0;
    });
    await this.forgetChatState();
    this.#removedBy = null; this.#removedBelieved = false; this.#groupRefuses = false;
    await this.mesh.restartLive();
    this.mesh.o.log('left-removed-set', { was: old.slice(0, 8) });
  }
  /** What the chat side keeps that only means something inside a set; run again at every start in no set. */
  private async forgetChatState(): Promise<void> {
    await fs.promises.rm(path.join(this.mesh.dir, 'moves.json'), { force: true });
    // WHY the version-id base is forgotten: chats copied from now on take their ids from the set this device joins next, which can be another set
    await fs.promises.rm(path.join(this.mesh.dir, 'feed', 'base-set-id'), { force: true });
  }
  /** True when this device has been removed from its set: the signed roster says so, or the relay no longer lists it. The Devices screen then shows the not-paired view. */
  removedHere(): boolean { return this.#removed || this.mesh.roster.isRemoved(this.id.deviceId); }
  /** The device has shown these notices to its person (keys from deviceNotices): they are not listed again. One at a time and written whole-file-atomically, so a kill leaves the old list or the new one. */
  ackDeviceNotices(keys: string[]): Promise<void> {
    const p = this.#ackChain.then(async () => {
      const shown = await this.readShownNotices();
      await writeFileDurable(path.join(this.mesh.dir, 'devices-shown.json'), Buffer.from(JSON.stringify([...new Set([...shown, ...keys])])), 0o600);
    });
    this.#ackChain = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed write from blocking the next */
    return p;
  }
  #ackChain: Promise<void> = Promise.resolve();

  /** When this device last heard ANY other device of its set, if that is longer ago than the relay keeps things (null otherwise, or when there is none). WHY: a device that was away that long
   *  may find that its set moved and the note saying so is gone; its person then has to be told to pair it again, instead of it sitting there silently (data only; the words are the screen's). */
  private othersSilentSince(): number | null {
    const others = this.inSet() ? this.mesh.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((d) => d !== toHex(this.id.deviceId)) : [];
    const last = Math.max(0, ...others.map((d) => this.seen.get(d) ?? this.seen.firstSeen(d)));
    return others.length > 0 && last > 0 && this.mesh.now() - last > RELAY_KEEPS_MS ? last : null;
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
    if (!this.mesh.link || !this.#k.setId || !this.#core) throw new Error('not in a set');
    if (!/^[0-9a-f]{32}$/.test(targetHex)) throw new Error('bad device id');
    const target = Buffer.from(targetHex, 'hex');
    if (!this.mesh.roster.activeDevices().some((d) => d.deviceId.equals(target))) throw new Error('not an active device');
    const entry = makeRemoveEntry(this.id, target, seenForNextEntry(this.mesh.roster.entries, this.id.deviceId), this.mesh.now());
    const id = toHex(entry.id);
    await this.mesh.roster.append(entry, { tellRelay: true });
    this.#settled.delete(id);
    this.mesh.bg('tell the relay about a device-list change (it is tried again at the next change or reconnect)', this.drainRelay());
    // The new shared secret is made by whoever's turn it is (device-core.ts), not necessarily this device: nothing here waits on a bundle
    // being sent, so a removal can no longer block later operations (review N12).
    void this.publishRoster([entry]).catch((cause) => reportFailure({ what: 'send the updated device list to the other devices (it is offered again with the next change)', cause, where: 'mesh.roster' }));
    await this.afterChange(true);
    const wait = this.mesh.o.removeWaitMs ?? 10_000;
    const relay = await this.waitForRelay(id, wait);
    const t0 = Date.now();
    while (this.#core.currentLabel() === null && Date.now() - t0 < wait) await new Promise((r) => setTimeout(r, 15));
    return relay === 'ok' && this.#core.currentLabel() !== null ? 'done' : 'pending';
  }

  /** Operator action: read every group again from the start (a damaged or poisoned read position). Already-applied frames stay refused as replays. */
  async resetReadPosition(): Promise<void> {
    await this.mesh.link?.resetReadPosition();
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
      const e = this.mesh.roster.entryById(Buffer.from(id, 'hex'));
      if (e?.kind === 'remove') out.add(toHex(Buffer.from((e.body as { target: Uint8Array }).target)));
    }
    return [...out];
  }

  /** Is a relay server set up at all in this build? Without one no pairing can ever work, and a screen should say that instead of blaming the other device. */
  hasRelayServer(): boolean { return !!this.mesh.o.relayUrl; }

  status(): MeshStatus {
    const removed = this.mesh.roster.removedIds();
    return {
      deviceId: toHex(this.id.deviceId),
      inSet: this.inSet(),
      keystore: this.mesh.keys.kind,
      relay: this.#relay?.state ?? 'none',
      rosterCount: this.mesh.roster.size,
      rosterIds: this.mesh.roster.entries.map((e) => toHex(e.id).slice(0, 12)),
      activeDevices: this.mesh.roster.activeDevices().map((d) => toHex(d.deviceId)),
      removedDevices: [...removed],
      generations: [...this.#book.held.keys()].sort((a, b) => a - b),
      currentGeneration: this.#core?.currentLabel() ?? null,
      pendingDevices: this.mesh.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((d) => !this.mesh.roster.confirmedIds().has(d)),
      parkedEntries: this.#core?.parked.size ?? 0,
      inbox: this.inbox.length,
      stuck: this.mesh.link?.stuck === true,
      parkedRoster: this.mesh.link?.waitingCount ?? 0,
      rejections: this.mesh.link?.rejections() ?? { counts: {}, recent: [] },
      waitingFrames: this.mesh.link?.waitingCount ?? 0,
      removalsPending: this.removalsPending(),
      relayPending: this.#sync.pending.length,
      holding: this.#relay?.holding ?? null,
      relayRefusesListedDevice: this.#relayRefusesMe,
      groupRefusesThisDevice: this.#groupRefuses,
      directPeers: this.#direct?.peerIds() ?? [],
      relayRefusals: Object.fromEntries(this.#refusals),
      flaggedDevices: [...this.mesh.roster.flagged],
      rosterRejected: Object.fromEntries(this.#rosterRejected),
      rosterHeadroom: this.mesh.roster.headroom,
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
  get heardAt() { return this.#heardAt; }
  get direct() { return this.#direct; }
  get k() { return this.#k; }
  get pathCarrier() { return this.#pathCarrier; }
  get base() { return this.#base; }

  constructor(readonly mesh: MeshService) {
    this.#keeperOn = this.mesh.o.keeper === true;
    this.seen = new DeviceSeen(this.mesh.dir, () => this.mesh.now());
    this.#sync = new RelaySyncState(this.mesh.keys);
    this.#join = new JoinFlow({
      dir: this.mesh.dir, keys: this.mesh.keys, roster: this.mesh.roster,
      identity: () => this.#k.identity,
      now: () => this.mesh.now(), log: (e, f) => this.mesh.o.log(e, f),
      persist: () => this.persistBook(),
      // WHY not optional and not wide: the news must reach the companions (a frame that is dropped when no secret is usable yet would lose it) and a removed device must not read it
      publish: async (entries) => {
        const l = this.mesh.link; if (!l) throw new Error('not connected');
        // (device-list frames are kept by the relay even with its holding switched off, and never take the super-host path: path-carrier.ts)
        await l.sendDurable({ group: GROUP_ROSTER, kind: KIND_ROSTER, body: rosterBody(entries), wide: false, optional: false });
      },
      caughtUp: async () => (await this.mesh.link?.caughtUp(GROUP_ROSTER)) === true,
      quiesce: async () => { this.mesh.holdReaders(); this.mesh.switching = true; this.mesh.stopped = true; await this.mesh.shutdownLive(); },
      restartLive: () => this.mesh.restartLive(),
      switched: () => { if (this.#joinState.stage === 'merging') this.#joinState = { stage: 'done', sas: this.#joinState.sas, done: true }; },
      refused: (why) => { if (this.#joinState.stage === 'merging') this.#joinState = { stage: 'failed', done: false, failed: `join-refused:${why}` }; },
      crash: this.mesh.o.joinCrash,
    });
  }
}
