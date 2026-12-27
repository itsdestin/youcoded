// Link layer (design 5.2, seam S3): "send a sealed frame to the device set / receive verified frames", over a
// Carrier. The relay client is the first carrier (carrier-relay.ts); tests/mesh/carrier-memory.ts is the test one.
//
// SENDING (durable lane). sendDurable() seals one frame and hands it to the carrier; its promise resolves only when
// the carrier says it STORED the frame. Frames are kept in order and retried until acknowledged. A frame is sealed
// at the moment it is first tried and the SAME bytes are retried afterwards: the relay numbers frames per sender
// session and refuses a number it has seen, so re-sealing a retry would burn counters out of order. A retry the relay
// calls "duplicate" counts as acknowledged (it already holds those exact bytes).
//   Not durable across a crash: the outbox is in memory. The replicator (a later part) keeps its own durable queue.
//   ONE QUEUE PER DESTINATION AND GROUP (review F2): frames to one device in one group keep their order; a destination the relay refuses (its holding switch is off) waits with a pause that grows
//   to 15 s and does not hold up frames for any other device or group. The relay's hold number is handed out per attempt, not taken from the frame counter (see #holdCounter).
//
// WHAT HEALS A FRAME LOST FROM THE OUTBOX. Because the outbox is memory only, a kill of the sender while a frame waits (or a relay or keeper that said "stored" and lost it) must be repaired by the kind's own
// mechanism, which needs some device that still holds the content to be online together with the device that lacks it. Every durable kind and what repairs it (KIND_HEALS below pins the list: a frame kind
// without an entry fails tests/mesh/link-kinds.test.ts):
//   roster / removal        device-list entries and the new-secret bundle: ALWAYS held by the relay (owner's decision), and every device repeats its roster heads (30 s and at connect), asks for what is missing, and any holder answers
//   heads / need            roster heads and requests: stored when what they say is new, repeated live on the 30 s timer
//   rep.lines               chat lines: replicator heads -> want, served by any device that holds the lines (the writer re-reads its own chat file as the last source)
//   ctl.entries             chat control entries (title, host, delete): ctl.sum (live, repeated) -> ctl.have -> the missing entries
//   files.bundle-chunk      project-file bundles, LIVE pieces between devices that are on (for one that is off, one bundle and one files.tip are also stored: files/keep.ts): paced and resumed by the receiver's files.bundle-have; a quiet transfer is offered again after 20 s or at the receiver's next hello; a
//                           restart re-sends from scratch
//   note                    test mode stand-in; nothing heals it (never sent in a real run)
//   LIVE ONLY (no outbox, repeated by their senders, nothing to heal): fetch.* (files/fetch.ts), rep.sum rep.heads rep.intro rep.want rep.ack rep.nak, ctl.sum ctl.have, files.tip files.want files.bundle-chunk files.bundle-have files.large-get files.large-piece
//
// RECEIVING. Every frame, whatever way it came (fetched from the relay, handed over on the same wifi or by the super-host,
// live, or kept here earlier), goes through take(): FrameReceiver.open authenticates, decrypts and verifies it, then the
// handler gets it. It ends in one of three ways: APPLIED (or nothing to apply: a repeat, this device's own, another
// device's); SET ASIDE as bad content (counted with only its error code; what the store refuses is also kept in a file);
// or AGAIN, not saved yet and tried again, never acknowledged unless this device itself keeps it.
//
// RECEIVER STATE AND THE SAVE COUNTER (frames.ts contract). After a batch, the link writes the receiver's replay
// state (exportState) and the group cursors to link-state.bin (durable), THEN records the state's save number in the
// sealed group file (group.bin), THEN tells the carrier "received". Why two files: if ONLY link-state.bin is restored
// from an older backup, its save number is lower than the one in group.bin and importState refuses it (stale-state),
// and the link says so ('rolled-back') and re-reads from the start; handlers must be idempotent. The counter is NOT
// protected when BOTH files roll back together (a whole-profile restore): nothing inside the profile can detect that;
// only a store outside the profile can (OS keychain entry, Android Keystore-side preference). That is the seam
// `CounterStore` below; today it is implemented by group.bin.
//
// ONE FRAME CAN NEVER FREEZE A GROUP (review finding 2). A frame that cannot be judged yet (unknown signer or generation, or a handler that says "not yet": FrameWait)
// is kept, bounded PER SENDER (one sender can only ever push out its own, N4) and expiring, in link-state.bin, and the read position moves past it, so one that never becomes
// judgeable costs one slot for a day and blocks nothing. A handler that fails blocks only its own group and is retried; if it keeps failing, `stuck` says so.
//
// THE READ POSITION IS NOT THE RELAY'S TO SET (review finding 7). The relay supplies sequence numbers and the `gap` marker, and a
// hostile one can lie. The COMMITTED position (saved, acknowledged to the relay) only moves past a frame this device actually
// verified or parked; a rejected or repeated frame moves a session-only soft position, so junk can be skipped without being able to
// poison the saved number. A frame further than MAX_POSITION_JUMP ahead is still read (an honest relay can have released a long run, N9) but neither it nor a gap that far can move the SAVED position, and junk that far ahead cannot move even the session position. Reconnecting forgets
// the soft position. resetReadPosition() is the operator's way back to the start (replay protection keeps duplicates out).
//
// LIVE LANE (sendLive, the replicator's heads / want / ack / nak). Sealed exactly like a durable frame (same keys, same signature, same replay
// table) but handed to the carrier's `pass`: never stored, never queued, never retried, no read position. WHY: heads and wants are only
// useful NOW, and non-line groups have a small per-writer quota at the relay, so they must never ride `hold`. A live frame that cannot be sent
// (offline, no usable secret) is dropped and sendLive says false; the caller re-asks on its next timer. A live frame that cannot be judged
// (unknown signer, unknown generation) is dropped and counted, never parked: waiting frames are for durable data. The receiving handler
// must be idempotent: the replay table is saved on a short delay, so a crash can let one recent live frame be accepted twice.
//
// LOGGING: event names, group names, close codes, counts. Never frame bytes, keys or bodies.
import path from 'path';
import { createHash } from 'crypto';
import { StoreError } from './store/errors';
import { GROUP_ROSTER } from './wire';
import { asArray, asBytes, asMap, asText, asUint, decode, encode, onlyKeys, type CborValue } from './crypto/cbor';
import { MeshCryptoError } from './crypto/errors';
import { FrameReceiver, FrameSender, peekHeader, type OpenedFrame } from './crypto/frames';
import type { DeviceIdentity } from './crypto/identity';
import { ensureDir, readFileIfExists, writeFileDurable } from './fs-durable';
import { reportFailure } from '../report-failure';
import { FETCH_PAGE_BYTES, MAX_FRAME_BYTES } from '../../shared/mesh-protocol';
import { SendBudget } from './send-budget';
import { BulkPace, type PaceTicket } from './bulk-pace';

/** What the link needs from a path to the other devices. */
export interface Carrier {
  readonly connected: boolean;
  /** True for the offline stand-in of a set of one (service.ts): nobody can receive anything, so durable frames are not kept in memory. Whatever a new device needs is given to it by the heal protocols once it is paired. */
  readonly standIn?: boolean;
  /** Store a sealed frame durably. `n` is the sender's strictly rising number (counter + 1). */
  /** `line` marks a chat line (the relay keeps those 30 days and may release them under pressure); omitted means control data
   *  (roster, removal bundles), which the relay holds until every device acknowledged it (review finding 5). */
  hold(group: string, session: string, n: number, frame: Uint8Array, line?: boolean, /** present: the files class; told the server's number */ files?: (seq: number) => void): Promise<'stored' | 'duplicate'>;
  /** Remove this device's own stored messages of a group numbered below `before`. Absent: this carrier stores nothing that can be removed. */
  dropKept?(group: string, before: number): Promise<void>;
  fetchAfter(group: string, seq: number, /** frame bytes wanted at most */ max?: number): Promise<{ frames: Array<{ seq: number; bytes: Buffer; writer?: string | null }>; more: boolean; gap?: { through: number }; /** how far the other end has heard this device received */ had?: number; /** the relay's allowance is used up: nothing was read, ask again later */ busy?: boolean }>;
  /** "I have handled everything in `group` through `seq`." Best effort. */
  received(group: string, seq: number): Promise<void>;
  /** Live doorbell to the other devices: "there is something new in `group`". Never stored. */
  ring(group: string): void;
  onRing(cb: (group: string) => void): void;
  onConnected(cb: () => void): void;
  /** OPTIONAL: not connected yet, but an attempt is under way (not refused, not waiting to retry). Omitted: no. */
  connecting?(): boolean;
  /** Drop a connection a sleep has killed and dial again now, instead of waiting out a back-off. `woke`: the system said the computer just woke. */
  revive?(woke?: boolean): void;
  /** LIVE lane (never stored, never numbered, no acknowledgement): hand a sealed frame to the other devices that are connected right now.
   *  `to` is 'all' or one device's 32-hex id. Returns false when it could not be handed over (offline): the caller must never treat a pass as delivered. */
  pass(group: string, to: string, frame: Uint8Array): boolean;
  onPass(cb: (group: string, fromDevice: string, frame: Buffer) => void): void;
  /** OPTIONAL, for a path that hands frames over itself instead of keeping them for later (the same-wifi direct path, direct/peers.ts). The link gives the carrier
   *  a function; the carrier calls it with each frame a peer offers and sends its acknowledgement back only when it resolves true (the frame is on disk here). */
  /** OPTIONAL: does what the link sends right now count against the RELAY's per-connection limits? A carrier that sends only over the same-wifi direct path says false, so the
   *  link's relay pacing (about 50 holds per 10 s) does not slow a path the relay never sees. Omitted: yes (the relay). */
  metered?(): boolean;
  /** OPTIONAL: is this one device reachable over the same-wifi direct path right now? Omitted: no. */
  directPeer?(deviceHex: string): boolean;
  /** OPTIONAL: hand a frame to ONE device over the direct path only (never the relay). False when there is no live direct link to it or it was not taken: the caller then uses the normal, relay-counted way. */
  passDirect?(group: string, to: string, frame: Uint8Array): boolean;
  setAcceptor?(accept: (group: string, wire: Buffer, writerHex: string) => Promise<boolean>): void;
  /** OPTIONAL (super-host path): hex ids of the OTHER devices connected to the relay right now, and a signal that the answer changed. Omitted: unknown (no keeper path). */
  peersOn?(): string[];
  /** Ask the relay who is on now. The answer goes into `peersOn`'s list (and marks it heard) even when it comes late. */
  askWhoIsOn?(fresh?: boolean): Promise<string[]>;
  onPresence?(cb: () => void): void;
  /** Has `peersOn` been answered on this connection? Omitted: the same as `connected`. */
  heard?(): boolean;
  /** OPTIONAL: the relay's per-set holding switch (the app's own switch for it), and the last answer the relay gave (null = not known yet). */
  setHolding?(on: boolean): Promise<string>;
  holding?(): boolean | null;
}

/** Where the receiver save number lives (see the header). group.bin implements it today. */
interface CounterStore {
  get(): number;
  set(n: number): Promise<void>;
}

/** What a handler is given: the verified facts of one frame. */
export interface LinkFrame {
  group: string;
  seq: number;
  header: { kind: string; from: Buffer; counter: number };
  body: CborValue;
}
/** A handler throws this to say "I cannot act on this frame yet" (its roster entry or predecessor has not arrived): it is kept and
 *  retried after retryPending(), and expires. */
export class FrameWait extends Error {
  constructor(readonly why: string) { super(`frame waits: ${why}`); this.name = 'FrameWait'; }
}
/** A handler throws this to refuse a verified frame for good (bad content from a member): counted, never retried. */
export class FrameReject extends Error {
  constructor(readonly why: string) { super(`frame rejected: ${why}`); this.name = 'FrameReject'; }
}
export interface Rejection { group: string; seq: number; from: string; reason: string }

/** A relay answer may move the read position at most this far in one step; further is a hostile or broken relay. */
const MAX_POSITION_JUMP = 100_000;
/** Waiting frames kept (count, bytes) and for how long. */
const MAX_WAITING = 64;
const MAX_WAITING_BYTES = 8 * 1024 * 1024;
/** WHY per sender (review N4): frames that cannot be judged yet are parked BEFORE anything is authenticated, so anyone could fill a shared
 *  list. Each claimed sender now has its own allowance and overflow only ever pushes out that sender's OWN oldest frame. */
const MAX_WAITING_PER_SENDER = 16;
const MAX_WAITING_BYTES_PER_SENDER = 1024 * 1024;
const WAIT_EXPIRY_MS = 24 * 3_600_000;
/** How long a message that cannot be opened yet may keep a group from counting as read to the end. Its key normally arrives within seconds. */
export const CAUGHT_UP_GRACE_MS = 5 * 60_000;
const RECENT_REJECTIONS = 50;

export interface LinkOptions {
  /** TEST SEAM: intervals of replay memory per sender session (default: the receiver's own). */
  maxRangesPerSession?: number;
  identity: DeviceIdentity;
  setId: Buffer;
  carrier: Carrier;
  /** Directory for link-state.bin (the mesh folder). */
  meshDir: string;
  secrets: () => Map<number, Buffer>;
  /** Which generation label a new frame of this kind is sealed under; null = none is usable yet (nothing is sealed, the frame waits).
   *  Omitted: the highest label held. WHY (review N3, N12): the service names the secret made for exactly the removals it knows. */
  sealLabel?: (group: string, kind: string, wide?: boolean) => number | null;
  signKeyFor: (deviceId: Buffer) => Buffer | undefined;
  counter: CounterStore;
  onFrame: (f: LinkFrame) => void | Promise<void>;
  /** Is this device known AND removed? Only used to NAME a rejection ("signer-removed"); it never accepts anything. */
  isRemoved?: (deviceId: Buffer) => boolean;
  now?: () => number;
  /** The send budget of this relay connection, shared with the replicator (review 8): every message the link sends is counted in it and its bulk work waits for it. Omitted: the link makes its own. */
  budget?: SendBudget;
  /** A timer on the clock the budget uses (a test's virtual clock); omitted: a real one. */
  timer?: (fn: () => void, ms: number) => { cancel(): void };
  log?: (event: string, fields?: Record<string, string | number>) => void;
  onEvent?: (event: 'rolled-back' | 'gap' | 'rejected' | 'waiting', info: { group: string }) => void;
}

/** A frame kept to be tried again: the sealed bytes, and who wrote it (the relay's stamp, or the verified sender once opened). */
interface Waiting { group: string; seq: number; since: number; wire: Buffer; writer: string | null }
/** What became of one received frame. `held`: this device has it, or needs nothing more of it, so it may count as read. */
interface Taken { is: 'applied' | 'aside' | 'again'; held: boolean }
const APPLIED: Taken = { is: 'applied', held: true };
/** Refused and proven genuine; JUNK is what could not be proven, which must never move the saved position. */
const ASIDE: Taken = { is: 'aside', held: true };
const JUNK: Taken = { is: 'aside', held: false };
/** Kept here to be tried again / not kept: whoever holds it offers it again. */
const PARKED: Taken = { is: 'again', held: true };
const AGAIN: Taken = { is: 'again', held: false };
/** The longest wait before a frame the relay refused (switched off) is offered again; it starts at 1 s and doubles. */
const RELAY_OFF_RETRY_MS = 15_000;
/** One queue per destination and group: frames of one key keep their order; a key that cannot go does not hold the others up. */
const outKey = (o: Outgoing): string => `${o.to ? o.to.toString('hex') : '*'}|${o.group}`;
class NoSecretYet extends Error {}
/** The relay's per-set holding switch is OFF: the relay did not store the frame. NOT an error: the frame stays in the outbox and is offered again later (and at once when the relay says holding is back on). */
export class RelayOff extends Error { constructor() { super('relay-off'); this.name = 'RelayOff'; } }
/** The server takes nothing new right now (an allowance or the day's limit is used up). As with RelayOff the frame stays, only its own queue waits, and
 *  devices that can reach each other directly still do: what one key is refused must not hold back another's, above all a device removal. */
export class RateRefused extends RelayOff { constructor() { super(); this.message = 'rate'; this.name = 'RateRefused'; } }
/** The relay will NEVER take this frame (it is over the relay's size limit): retrying the same bytes cannot help. */
export class FrameRefused extends Error { constructor(why: string) { super(`hold refused: ${why}`); this.name = 'FrameRefused'; } }
/** The relay REFUSED to keep this frame for a reason a retry may cure later (the group or the writer is over its storage share, the set is full) or never will (a bad header).
 *  WHY its own class: this used to be an anonymous error that stopped the WHOLE send queue and retried for ever, so one over-full group (a big file) silently froze the chat feed behind it too (third live run). It now blocks only its own destination+group and is given up on, loudly, after QUOTA_MAX_TRIES. */
export class HoldRefused extends Error { constructor(readonly why: string) { super(`hold refused: ${why}`); this.name = 'HoldRefused'; } }
/** How many times a key's refusal is offered again (1 s, 2 s, 4 s ... capped) before every frame waiting on that key is given up on. About 30 s of trying; a quota that has not cleared by then will not on its own. */
const QUOTA_MAX_TRIES = 6;
/** Stored messages wait in three lanes that take turns, so none can hold another up for ever: what someone is waiting for now (device lists, a line just typed), chat names, and copying what is old. */
export type Lane = 'live' | 'names' | 'history';
const TURNS: readonly Lane[] = ['live', 'names', 'live', 'history'];
const laneOf = (kind: string): Lane => (kind.startsWith('ctl.') ? 'names' : kind.startsWith('files.') ? 'history' : 'live');
interface Outgoing { /** when it was asked to be sent */ since?: number; group: string; kind: string; body: CborValue; replaces?: string; lane: Lane; to?: Buffer; line?: boolean; /** a stored project change: the server's files class; told its number there */ files?: (seq: number) => void; wide?: boolean; optional?: boolean; /** the relay hold number of the CURRENT attempt, kept across ambiguous failures (so a retry is a recognised repeat) and dropped when the relay refused outright (so the retry takes a fresh, higher one) */ holdN?: number; resolve: (r: { counter: number }) => void; reject: (e: Error) => void; sealed?: { wire: Buffer; counter: number } }

const WAITABLE = new Set(['unknown-signer', 'unknown-generation']);
// Normal traffic, not an attack: repeats, and frames addressed to another device.
// WHY 'out-of-window' is NOT here (standards review F-4): it is how a GENUINE frame looks once the replay memory had to close its oldest gaps, so it must be
// counted and named like any refusal, never ignored as a repeat.
const QUIET = new Set(['replay', 'in-flight', 'not-addressed-to-me']);
const STATE_VERSION = 1;


const RING_GAP_MS = 500;
/** The pace for what goes to or comes from the relay itself, beside the ones per device. */
const RELAY = 'relay';
const SMALL_PAGES = 4;
const SMALL_REPLY_BYTES = 16 * 1024;
export class Link {
  readonly #o: LinkOptions;
  readonly budget: SendBudget;
  readonly #sender: FrameSender;
  readonly #receiver: FrameReceiver;
  /** COMMITTED read positions (saved, acknowledged). */
  readonly #cursors = new Map<string, number>();
  /** Session-only position, never behind the committed one (see the header). */
  readonly #soft = new Map<string, number>();
  #waiting: Waiting[] = [];
  readonly #rejectCounts = new Map<string, number>();
  readonly #recent: Rejection[] = [];
  readonly #syncing = new Map<string, Promise<void>>();
  readonly #again = new Set<string>();
  /** Groups whose next frame could not be applied: the pause before the retry doubles, and one retry at a time is armed. */
  readonly #stuck = new Map<string, { tries: number; armed: boolean }>();
  #outbox: Outgoing[] = [];
  /** Keys (destination|group) the relay refused outright, with the time they may be tried again and how many times they were refused. */
  readonly #blocked = new Map<string, { until: number; tries: number; quotaTries?: number }>();
  /** The next relay hold number. WHY not the frame counter + 1 (F2): frames of different keys may now succeed out of order, and the relay refuses a number at or below the last it took
   *  from a session as "duplicate", which the link reads as stored. Numbers are handed out at the moment of a hold attempt, so they rise in the order holds are made. */
  #holdCounter = 0;
  /** Keys already reported as given up (one report each, cleared by the next frame of that key that goes through). */
  readonly #gaveUp = new Set<string>();
  /** When flush() next runs by itself; one for every reason to try again. */
  #wakeAt = Infinity;
  #flushing = false;
  #turn = 0;
  #retryTries = 0;       // consecutive carrier failures (grows the wait, reset by any success)
  #stopped = false;
  constructor(o: LinkOptions) {
    this.#o = o;
    this.budget = o.budget ?? new SendBudget(o.now ?? Date.now);
    // A fresh random session on EVERY process start, never saved (frames.ts nonce contract).
    this.#sender = new FrameSender({ identity: o.identity, setId: o.setId, padding: 'buckets' });
    this.#receiver = new FrameReceiver({
      setId: o.setId,
      selfDeviceId: o.identity.deviceId,
      secretFor: (g) => this.#o.secrets().get(g),
      signKeyFor: (id) => this.#o.signKeyFor(id),
      maxRangesPerSession: o.maxRangesPerSession,
    });
  }
  private log(event: string, f?: Record<string, string | number>): void {
    this.#o.log?.(event, f);
  }
  get sessionHex(): string {
    return this.#sender.session.toString('hex');
  }

  /** Load saved receiver state and cursors, then start listening. Call once. */
  async start(groups: string[]): Promise<void> {
    await this.loadState();
    for (const g of groups) if (!this.#cursors.has(g)) this.#cursors.set(g, 0);
    this.#o.carrier.onRing((g) => { if (this.#cursors.has(g)) this.rung(g); });
    this.#o.carrier.onPass((g, _from, wire) => { void this.handleLive(g, wire); });
    this.#o.carrier.setAcceptor?.((g, wire, writer) => this.receiveOffered(g, wire, writer));
    // WHY the soft position is forgotten on every (re)connect: a lying relay must not leave a position behind that an honest one then inherits.
    this.#o.carrier.onConnected(() => { this.#soft.clear(); this.#readNow.clear(); for (const k of [...this.#blocked.keys()]) if (k.endsWith(`|${GROUP_ROSTER}`)) this.#blocked.delete(k); void this.flush(); void this.syncAll(); });
    if (this.#o.carrier.connected) { void this.flush(); void this.syncAll(); }
  }
  /** Resolves when every save that was started has finished (call it after stop() before another link starts on the same folder). */
  /** Stops the link at once (nothing new is sent, saved or accepted from this call on) and returns when the saves that were already running have landed.
   *  WHY it waits (review): a switch of set or a new relay address starts a new link on the same folder right away; a save of this one that landed after that would put the state file or the counter of the old link over the new one's. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#liveSave) { clearTimeout(this.#liveSave); this.#liveSave = null; }
    for (const o of this.#outbox) o.reject(new Error('stopped'));
    this.#outbox = [];
    await this.#persistChain;
  }
  readonly #news = new Set<string>();
  /** `news`: its fetches do not wait behind other traffic (SendBudget.tryNews). */
  follow(group: string, news = false): void {
    if (news) this.#news.add(group);
    if (!this.#cursors.has(group)) this.#cursors.set(group, 0);
  }
  /** Stop reading `group`: its read position, session position, waiting frames and half-handled frames are forgotten and the change is saved.
   *  WHY: the replicator follows one group per chat and must be able to let go (a retired or evicted chat); without this the list only grows.
   *  Replay protection stays (it is per sender, not per group), so following again later never re-applies a frame. */
  async unfollow(group: string): Promise<void> {
    const had = this.#cursors.delete(group);
    this.#soft.delete(group);
    this.#again.delete(group);
    const before = this.#waiting.length;
    this.#waiting = this.#waiting.filter((w) => w.group !== group);
    this.#stuck.delete(group);
    if (had || before !== this.#waiting.length) { this.#dirty = true; if (!this.#stopped) await this.persist(); }
  }
  /** Is `group` followed (read after its cursor)? */
  isFollowing(group: string): boolean { return this.#cursors.has(group); }

  // ---------------------------------------------------------------- sending
  sendDurable(a: { group: string; kind: string; body: CborValue; to?: Buffer; line?: boolean; wide?: boolean; optional?: boolean; /** a frame that says everything an earlier unsent one with this name said */ replaces?: string; lane?: Lane; files?: (seq: number) => void }): Promise<{ counter: number }> {
    // WHY (review): a set of one has nobody to deliver to; keeping every frame here grew the outbox for as long as the app ran, and every one was then rejected when a device was added
    if (this.#o.carrier.standIn) return Promise.resolve({ counter: 0 });
    return new Promise((resolve, reject) => {
      const o: Outgoing = { ...a, lane: a.lane ?? laneOf(a.kind), since: this.now(), resolve, reject };
      // WHY in the old one's place: repeated announcements otherwise pile up behind the send limit, and every other message waits behind all of them
      const i = a.replaces ? this.#outbox.findIndex((x) => x.replaces === a.replaces && !x.sealed) : -1;
      if (i < 0) this.#outbox.push(o);
      else { const [old] = this.#outbox.splice(i, 1, o); old.resolve({ counter: 0 }); }
      void this.flush();
    });
  }
  /** Store a project change for devices that are off (files/keep.ts). Resolves with the server's number for it (null: none); rejects when the server will not take it. */
  async keep(a: { group: string; kind: string; body: CborValue }): Promise<number | null> {
    let seq: number | null = null;
    await this.sendDurable({ ...a, lane: 'history', files: (s) => { seq = s; } });
    return seq;
  }
  /** Remove this device's own stored messages of a group numbered below `before`. */
  async dropKept(group: string, before: number): Promise<void> {
    if (!this.#o.carrier.dropKept) return;
    this.budget.spend();
    await this.#o.carrier.dropKept(group, before);
  }
  /** 0 when a bulk message would be taken now; else the milliseconds until room (the sender of pieces comes back then). */
  /** 0 when a progress answer would be taken now; else the milliseconds until room (the shared limit for them is on the budget). */
  ackInMs(): number { return this.budget.ackRetryInMs() <= 20 ? 0 : this.budget.ackRetryInMs(); }
  // WHY a device argument: bulk pieces to a device on a direct link never touch the relay, so there is always room for them
  roomInMs(to?: string): number { if (to && this.#o.carrier.directPeer?.(to)) return 0; return this.budget.hasBulkRoom() ? 0 : this.budget.bulkRetryInMs(); }
  /** How much of a file may be under way to or from that device (bulk-pace.ts): shared by every transfer on this link, so two copies together queue no more than one. */
  pace(way: 'in' | 'out', deviceHex: string): BulkPace {
    const k = `${way}:${deviceHex}`; let p = this.#paces.get(k);
    if (!p) { p = new BulkPace(this.#o.now); this.#paces.set(k, p); }
    return p;
  }
  readonly #paces = new Map<string, BulkPace>();
  /** Is this device on a live same-wifi link right now? (the copy lane asks it to widen its window) */
  directTo(deviceHex: string): boolean { return this.#o.carrier.directPeer?.(deviceHex) === true; }
  /** Seal and hand ONE frame to the live lane. Resolves true when the carrier took it, false when it could not (offline, no usable secret,
   *  sealing refused): nothing is queued and nothing is retried, so a caller that needs the message to arrive asks again later. */
  /** Yielding frames with a `keep` key that found no room: the newest per key is sent when there is room. */
  readonly #kept = new Map<string, Parameters<Link['sendLive']>[0]>();
  private keepForLater(key: string, a: Parameters<Link['sendLive']>[0]): void {
    const armed = this.#kept.size > 0;
    this.#kept.set(key, a);
    if (!armed) this.later(() => { const all = [...this.#kept.values()]; this.#kept.clear(); for (const k of all) this.sendLive(k); }, this.budget.retryInMs());
  }
  private seal(a: { group: string; kind: string; body: CborValue; to?: Buffer | null; wide?: boolean }): Buffer {
    const gen = this.currentGen(a);
    return this.#sender.seal({ secret: this.#o.secrets().get(gen) as Buffer, gen, group: a.group, kind: a.kind, body: a.body, to: a.to ?? null });
  }
  /** A sealed live frame for a path that writes it itself (the same-wifi greeting, direct/peers.ts). Null when no secret is usable yet. */
  sealFor(a: { group: string; kind: string; body: CborValue; to: Buffer; wide?: boolean }): Buffer | null {
    try { return this.seal(a); }
    catch (e) { this.log('seal-for-dropped', { reason: e instanceof MeshCryptoError ? e.code : 'no-secret' }); return null; }
  }
  sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer; wide?: boolean; /** a progress answer: under the connection's shared limit for them (refused when used up) */ ack?: boolean; /** bulk data (a piece of a project's files): refused, not forced, when this device's share of the relay's message allowance is used up; see roomInMs */ bulk?: boolean; /** something its sender repeats by itself: left out when this device's share is used up */ /** with `yields`: see keepForLater */ keep?: string; yields?: boolean }): boolean {
    if (this.#stopped || !this.#o.carrier.connected) return false;
    // WHY asked before sealing: a message that has to wait is sealed again when its turn comes, and sealing thousands of waiting ones at every look froze the app for a quarter of a second at a time
    if (a.yields && !this.budget.hasMessageRoom() && !(a.to && this.#o.carrier.directPeer?.(a.to.toString('hex')))) { if (a.keep) this.keepForLater(a.keep, a); return false; }
    try {
      const wire = this.seal(a);
      // WHY refused here, loudly: the relay drops a live message over its 1 MiB frame limit without a word, so a piece that big would simply never arrive and its sender would wait for ever (third live run, question 6).
      if (wire.length > MAX_FRAME_BYTES) { this.log('send-live-too-big', { kind: a.kind, bytes: wire.length }); reportFailure({ what: `send a ${a.kind} message (it is ${wire.length} bytes, over the relay's limit of ${MAX_FRAME_BYTES})`, where: 'mesh.link' }); return false; }
      // WHY bulk pieces ask first (live run 7: the relay closed the connection with 4008, "too many messages", during a full send): answers and acks are never refused, but a stream of 240 KiB pieces would use up the relay's whole allowance (300 messages in 10 s) and get the connection cut
      // WHY a frame for one device on the direct path skips the relay's allowance (live run 9: a 200 MB copy over a 6 ms link crawled at the relay's pace): the relay never sees these frames. Decided for THIS frame at the moment it is handed over: if the direct link is gone, passDirect is false and the frame goes the counted way below, so a switch to the relay is immediate.
      if (a.to && this.#o.carrier.passDirect?.(a.group, a.to.toString('hex'), wire) === true) return true;
      if (a.ack) { if (!this.budget.tryAck()) return false; } else if (a.bulk) { if (!this.budget.tryBulk()) return false; } else if (a.yields) { if (!this.budget.tryMessage()) { if (a.keep) this.keepForLater(a.keep, a); return false; } } else this.budget.spend();   // (an answer is never refused, but it uses up room: the relay counts every message)
      return this.#o.carrier.pass(a.group, a.to ? a.to.toString('hex') : 'all', wire);
    } catch (e) {
      // not retryable and not worth a crash: no usable secret yet, or the body could not be sealed. Said by name, never with the body.
      this.log('send-live-dropped', { reason: e instanceof MeshCryptoError ? e.code : e instanceof NoSecretYet ? 'no-secret' : 'error', err: String((e as Error)?.message ?? e).slice(0, 80) });
      return false;
    }
  }
  /** A frame HANDED OVER by a peer on a path with no mailbox (the same-wifi direct path, the super-host). There is no sequence number to move. True means "this exact frame
   *  and its replay record are on disk, or were already", so the sender may forget it; false means "offer it again, or leave it to the relay". */
  async receiveOffered(group: string, wire: Buffer, writerHex: string): Promise<boolean> {
    // WHY false for a group this device does not follow (security review F11, a loss path): saying "stored" made the path chooser leave the relay out. A later follow() reads it from there.
    if (this.#stopped || !this.#cursors.has(group)) return false;
    // WHY not "stored" for another device's frame: it is not ours to keep
    try { const to = peekHeader(wire).to; if (to && !to.equals(this.#o.identity.deviceId)) return false; } catch { /* benign: bytes that are not a frame are refused by take() */ }
    const t = await this.take(group, wire, { seq: 0, since: this.now(), writer: writerHex, keep: 'new' });
    if (t.is === 'again' && !t.held) this.failedToSave(group);
    // WHY stopped counts as no: a stopped link saves nothing, so its sender must keep the frame
    if (!t.held || this.#stopped) return false;
    await this.persist();
    if (t.is === 'applied') this.#stuck.delete(group);
    // (a frame refused for good is not held up for ever: the same bytes offered again are a repeat and answered true)
    return t.is !== 'aside';
  }
  /** A live frame: never stored or queued, so nothing is kept to try again; its sender repeats it. */
  private async handleLive(group: string, wire: Buffer): Promise<void> {
    if (this.#stopped) return;
    const t = await this.take(group, wire, { seq: 0, since: this.now(), writer: null, keep: 'no' });
    if (t !== JUNK) this.scheduleLiveSave();
  }
  #liveSave: ReturnType<typeof setTimeout> | null = null;
  /** The replay table changed (opening a frame records it) but no durable batch is going to save it: save it soon, once for many frames. */
  private scheduleLiveSave(): void {
    if (this.#liveSave || this.#stopped) return;
    this.#liveSave = setTimeout(() => {
      this.#liveSave = null;
      if (!this.#stopped) this.persist().catch((cause) => reportFailure({ what: 'save the link state after live frames (the next durable batch saves it)', cause, where: 'mesh.link' }));
    }, 1000);
    this.#liveSave.unref?.();
  }
  /** Call when a generation arrived or the roster changed: frames that were waiting for a usable secret are sealed and sent. */
  kick(): void {
    this.#blocked.clear(); // anything that changed (holding on, a device or keeper came on, a new secret) is a reason to try every waiting key now
    void this.flush();
  }
  private currentGen(head: { group: string; kind: string; wide?: boolean }): number {
    if (this.#o.sealLabel) {
      const l = this.#o.sealLabel(head.group, head.kind, head.wide === true);
      if (l === null) throw new NoSecretYet();
      if (!this.#o.secrets().has(l)) throw new NoSecretYet();
      return l;
    }
    let g = -1;
    for (const k of this.#o.secrets().keys()) g = Math.max(g, k);
    if (g < 0) throw new MeshCryptoError('unknown-generation', 'no set secret');
    return g;
  }
  /** A timer on the budget's clock. */
  private later(fn: () => void, ms: number): void {
    if (this.#o.timer) { this.#o.timer(fn, ms); return; }
    const t = setTimeout(fn, ms); t.unref?.();
  }
  private pause(ms: number): Promise<void> { return new Promise((resolve) => this.later(resolve, ms)); }
  /** Wait until one more message fits under this device's share (bulk reads wait; nothing is dropped). */
  private roomForMessage(group?: string): Promise<void> | undefined {
    // WHY a chat this device already has lines of goes past a used-up share, like the chat log: the new line is somebody typing, and behind a first copy's reads it waited many seconds
    const news = group !== undefined && (this.#news.has(group) || (group.startsWith('chat.') && this.position(group) > 0));
    const room = (): boolean => (news ? this.budget.tryNews() : this.budget.tryMessage());
    if (room()) return undefined;                                         // (room now: no extra turn of the event loop)
    return (async () => { do { if (this.#stopped) return; await this.pause(this.budget.retryInMs()); } while (!room()); })();
  }
  /** Send the outbox. ONE QUEUE PER DESTINATION AND GROUP (review F2): frames of one key go in order; a key the relay refuses (its holding switch is off and nobody else can take the frame)
   *  waits with a growing pause and does NOT hold up any other key. Any other trouble (the carrier is offline, no usable secret yet) still stops the whole pass, as before, and resumes on reconnect or kick(). */
  private async flush(): Promise<void> {
    if (this.#flushing || this.#stopped) return;
    this.#flushing = true;
    try {
      while (this.#outbox.length && this.#o.carrier.connected && !this.#stopped) {
        const t = this.now();
        const free = (o: Outgoing): boolean => { const b = this.#blocked.get(outKey(o)); return !b || b.until <= t; };
        // WHY the device list goes before everything, waiting retries included: it is what carries a removal, and refused frames coming free again must not keep it waiting.
        // WHY a sealed frame goes next: it holds its place in the send count already (a retry after carrier trouble)
        let head = this.#outbox.find((o) => o.group === GROUP_ROSTER && free(o)) ?? this.#outbox.find((o) => o.sealed && free(o)); let taken = 0;
        for (let k = 0; !head && k < TURNS.length; k++) { const lane = TURNS[(this.#turn + k) % TURNS.length]; head = this.#outbox.find((o) => o.lane === lane && free(o)); taken = k + 1; }
        if (!head) break;
        this.#turn = (this.#turn + taken) % TURNS.length;
        // WHY paced (review 8, finding 1): the relay closes a connection over 300 messages in 10 s and refuses holds past the set's daily allowance; a hold waits for room under this device's share. Asked BEFORE sealing: a sealed
        // frame goes first on every later pass, so a copy's frame sealed and then refused room would hold up a line just typed.
        const metered = this.#o.carrier.metered?.() !== false;
        if (metered && !this.budget.tryHold(head.lane === 'live')) {
          if (head.lane !== 'live' && this.budget.hasUrgentRoom() && this.#outbox.some((o) => o.lane === 'live' && free(o))) { this.#turn = 0; continue; }
          this.flushIn(this.budget.retryInMs(true)); return;
        }
        const done = (): void => { const i = this.#outbox.indexOf(head); if (i >= 0) this.#outbox.splice(i, 1); };
        try {
          if (!head.sealed) { const wire = this.seal(head); head.sealed = { wire, counter: this.#sender.framesSealed - 1 }; }
          const r = await this.#o.carrier.hold(head.group, this.sessionHex, (head.holdN ??= ++this.#holdCounter), head.sealed.wire, head.line === true, head.files);
          if (r === 'stored') { if (metered) this.budget.spend(); this.#o.carrier.ring(head.group); }
          this.#retryTries = 0;
          done(); this.#blocked.delete(outKey(head)); this.#gaveUp.delete(outKey(head));
          head.resolve({ counter: head.sealed.counter });
        } catch (e) {
          if (e instanceof NoSecretYet) {
            // an OPTIONAL frame (a repeatable control frame) is dropped instead of blocking everything behind it; the rest wait for kick()
            if (head.optional) { done(); head.reject(new Error('no-usable-secret')); continue; }
            return; // no usable secret yet: kick() resumes when one arrives
          }
          if (e instanceof MeshCryptoError) { done(); head.reject(e); continue; } // cannot seal: not retryable
          // WHY a frame the relay says is too big is given up on, loudly, and does not hold up the rest: the same bytes are refused every time, and before this the retry never ended and every frame queued behind it
          // (for every other chat and device) waited too. The sender hears the refusal as a rejection.
          if (e instanceof FrameRefused) { done(); this.#blocked.delete(outKey(head)); this.log('send-refused-too-big', { kind: head.kind, bytes: head.sealed?.wire.length ?? 0 }); head.reject(e); continue; }
          // WHY given up at once and without a report: a stored project change is optional (the files still go when both are on), and no other message may wait behind it
          if (head.files && (e instanceof HoldRefused || (e instanceof RelayOff && !(e instanceof RateRefused)))) {
            const k = outKey(head); const gone = this.#outbox.filter((o) => o.files && outKey(o) === k); this.#outbox = this.#outbox.filter((o) => !gone.includes(o));
            for (const o of gone) o.reject(e);
            continue;
          }
          // WHY only this key waits, whatever else went wrong: only the server can keep a stored project change, so "offline" here can be true while devices on the home network
          // still take every other message. The frame takes a fresh number next time (a later hold of another key would make this one look like a repeat).
          if (head.files && !(e instanceof NoSecretYet) && !(e instanceof MeshCryptoError) && !(e instanceof FrameRefused)) {
            head.holdN = undefined;
            const k = outKey(head); const tries = (this.#blocked.get(k)?.tries ?? 0) + 1;
            this.#blocked.set(k, { until: t + Math.min(RELAY_OFF_RETRY_MS, 1000 * 2 ** (tries - 1)), tries });
            this.log('send-stored-change-waits', { tries });
            continue;
          }
          if (e instanceof HoldRefused) {
            // WHY only this key waits, and only for a bounded number of tries: the relay said NO to this group (over its share) and that does not depend on other groups. Everything else in the outbox (the chat feed above all) goes on.
            // After QUOTA_MAX_TRIES every frame of the key is rejected, so its sender hears about it, and it is reported once (log file) until a frame of this key goes through again.
            head.holdN = undefined;
            const k = outKey(head); const prev = this.#blocked.get(k); const tries = (prev?.quotaTries ?? 0) + 1;   // (its own count: the relay-off waits of the same key do not use up these tries)
            this.log('send-refused-quota', { kind: head.kind, why: e.why, tries, bytes: head.sealed?.wire.length ?? 0 });
            if (tries >= QUOTA_MAX_TRIES) {
              this.#blocked.delete(k);
              const gone = this.#outbox.filter((o) => outKey(o) === k); this.#outbox = this.#outbox.filter((o) => outKey(o) !== k);
              for (const o of gone) o.reject(e);
              if (!this.#gaveUp.has(k)) { this.#gaveUp.add(k); reportFailure({ what: `store ${gone.length} message(s) at the relay (${e.why}); they were dropped`, cause: e, where: 'mesh.link' }); }
              continue;
            }
            this.#blocked.set(k, { until: t + Math.min(RELAY_OFF_RETRY_MS, 1000 * 2 ** (tries - 1)), tries: prev?.tries ?? 0, quotaTries: tries });
            continue;
          }
          if (e instanceof RelayOff) {
            // WHY only this key waits, with a pause that grows to RELAY_OFF_RETRY_MS: the relay is switched off for this set on purpose, so hammering it helps nobody, but frames for OTHER devices or groups
            // (above all those for a super-host) must not wait behind one it refuses. The moment holding is back on, a device or keeper comes on, or anything calls kick(), every pause is cleared. Nothing is dropped.
            // WHY the hold number is forgotten: the relay did not take it, and a later successful hold of another key must not make this frame's old, lower number look like a repeat.
            head.holdN = undefined;
            const k = outKey(head); const prev = this.#blocked.get(k); const tries = (prev?.tries ?? 0) + 1;
            this.#blocked.set(k, { until: t + Math.min(RELAY_OFF_RETRY_MS, 1000 * 2 ** (tries - 1)), tries, quotaTries: prev?.quotaTries });
            this.log(e.message);
            continue;
          }
          this.#retryTries++;
          this.log('send-retry', { err: String((e as Error)?.message ?? e).slice(0, 80), tries: this.#retryTries, kind: head.kind, bytes: head.sealed?.wire.length ?? 0 }); // WHY kind and size (never the body): a frame the relay refuses as too big could not be told from any other trouble // carrier trouble (offline, timeout): keep the same sealed bytes and try again
          // A reconnect also triggers a flush; the timer covers a hiccup on a connection that stays up.
          // WHY a growing wait (2 s, 4 s ... 60 s): with a failure that never goes away (the real app once failed every seal) this retried several times a second forever, filling the log and burning battery.
          this.flushIn(Math.min(60_000, 2000 * 2 ** (this.#retryTries - 1)));
          return;
        }
      }
    } finally {
      this.#flushing = false;
      this.scheduleBlockWake();
    }
  }
  private scheduleBlockWake(): void {
    const live = new Set(this.#outbox.map(outKey));
    for (const k of [...this.#blocked.keys()]) if (!live.has(k)) this.#blocked.delete(k);
    if (this.#blocked.size) this.flushIn(Math.max(10, Math.min(...[...this.#blocked.values()].map((b) => b.until)) - this.now()));
  }
  private flushIn(ms: number): void {
    const at = this.now() + ms;
    if (this.#stopped || at >= this.#wakeAt) return;
    this.#wakeAt = at;
    this.later(() => { if (this.#wakeAt === at) this.#wakeAt = Infinity; void this.flush(); }, ms);
  }
  /** How many durable frames are waiting to be sent (memory held for them). */
  outboxSize(): number { return this.#outbox.length; }
  /** Chat lines written here that have not left: what a quit would leave behind (history being handed to one device is not that). */
  unsentLines(): number { return this.#outbox.filter((o) => o.line === true && !o.to).length; }
  /** Has a chat line of this group been waiting to leave for this long? */
  unsentFor(group: string, ms: number): boolean { const t = this.now() - ms; return this.#outbox.some((o) => o.line === true && !o.to && o.group === group && o.since! <= t); }
  /** What is waiting because the relay refused it: one entry per destination ('*' = everyone) with the number of frames. The service names these ("waiting for Phone"). */
  outboxBlocked(): Array<{ to: string | null; frames: number }> {
    const out = new Map<string, number>();
    for (const o of this.#outbox) if (this.#blocked.has(outKey(o))) out.set(o.to ? o.to.toString('hex') : '*', (out.get(o.to ? o.to.toString('hex') : '*') ?? 0) + 1);
    return [...out].map(([to, frames]) => ({ to: to === '*' ? null : to, frames }));
  }

  // ---------------------------------------------------------------- receiving
  async syncAll(): Promise<void> {
    // WHY chat groups wait their turn (syncLater): a device with 1,500 chats spent its whole allowance for a minute and a half reading them all after every connect, and answered nobody meanwhile. New lines
    // are still found at once: the other devices are asked what they hold, and a ring reads its group.
    const chats = [...this.#cursors.keys()].filter((g) => g.startsWith('chat.'));
    for (const g of chats) this.syncLater(g);
    await Promise.all([...this.#cursors.keys()].filter((g) => !g.startsWith('chat.')).map((g) => this.sync(g)));
  }
  /** Call after the roster or a set secret changed: waiting frames are judged again. */
  retryPending(): void {
    if (this.#waiting.length === 0 && this.#stuck.size === 0) return;
    // WHY only the groups with something to judge: every chat adopted calls this, and reading every followed group each time sent thousands of empty fetches during a first copy
    const stuck = new Set<string>(this.#waiting.map((w) => w.group));
    for (const g of this.#stuck.keys()) stuck.add(g);
    for (const g of stuck) if (this.#cursors.has(g)) void this.sync(g);
  }
  /** Read a newly followed group for what was left there before. One at a time, and while the connection is busy at most one a second.
   *  WHY not at once: a first copy learns of 1,500 chats in a minute, nearly all with nothing waiting, and reading them all used the whole allowance while lines that had arrived waited behind them. A ring still reads at once. */
  syncLater(group: string): void {
    this.#unread.add(group);
    if (!this.#readingLater) void this.readLater();
  }
  readonly #unread = new Set<string>();
  #readingLater = false;
  private async readLater(): Promise<void> {
    this.#readingLater = true;
    try {
      for (const group of this.#unread) {
        if (this.budget.used().messages >= this.budget.maxMessages / 2) await this.pause(1_000);
        if (this.#stopped || !this.#o.carrier.connected) break;          // (a reconnect reads every followed group anyway)
        if (this.#unread.delete(group) && this.#cursors.has(group)) await this.sync(group);
      }
    } finally { this.#readingLater = false; if (this.#stopped || !this.#o.carrier.connected) this.#unread.clear(); }
  }
  /** Frames waiting to be judged, and every rejection so far by reason (never content). */
  get waitingCount(): number {
    return this.#waiting.length;
  }
  rejections(): { counts: Record<string, number>; recent: Rejection[] } {
    return { counts: Object.fromEntries(this.#rejectCounts), recent: [...this.#recent] };
  }
  /** Operator reset: read every group again from the start. Replay protection keeps already-applied frames out. */
  async resetReadPosition(): Promise<void> {
    for (const g of this.#cursors.keys()) this.#cursors.set(g, 0);
    this.#soft.clear();
    await this.persist();
    void this.syncAll();
  }
  /** Groups read to the relay's end since the current connection began. */
  readonly #readNow = new Set<string>();
  /** Look again at once: the computer woke, or something is about to depend on the connection. */
  revive(woke = false): void { this.#o.carrier.revive?.(woke); }
  /** For a program about to start: take in what the server holds about these groups. A connection not signed in within ten seconds counts as offline, and offline does not wait; so does a server that
   *  fails to answer one read. WHY any read: the ones asked for wait in one line behind the others, a request limit each. */
  async catchUp(groups: string[]): Promise<void> {
    const c = this.#o.carrier;
    c.revive?.();   // a lid shut and opened leaves a dead connection that looks up, or a back-off still counting
    for (let looks = 0; looks < 100 && c.connecting?.(); looks++) await this.pause(100);   // (nothing announces a failed dial, so it is looked at)
    if (!c.connected) return;
    // (only now: a new connection forgets what the old one had read)
    const noAnswer = new Promise<void>((heard) => this.#noAnswer.push(heard));
    await Promise.race([noAnswer, Promise.all(groups.filter((g) => this.#cursors.has(g) && (!this.#readNow.has(g) || this.#syncing.has(g))).map((g) => this.sync(g)))]);
  }
  /** True only when this device has just read this group to the end and none of its frames is still waiting to be judged or retried. WHY (joining two groups): a device must have read any
   *  later removal before it follows a note into another group. Only as honest as the relay, which can always hold frames back. */
  async caughtUp(group: string): Promise<boolean> {
    await this.sync(group);
    if (!this.#atEnd.has(group)) return false;
    if (!this.#waiting.some((w) => w.group === group) && !this.#stuck.has(group)) { this.#heldSince.delete(group); return true; }
    // WHY timed from when the group was FIRST held back, not per message: one device could otherwise keep others from following for ever by sending a fresh unreadable message now and then. Reading past one is safe: what is missed is passed on by the next device to follow, or ends in "pair again".
    const since = this.#heldSince.get(group) ?? this.now();
    this.#heldSince.set(group, since);
    return this.now() - since >= CAUGHT_UP_GRACE_MS;
  }
  readonly #heldSince = new Map<string, number>();
  /** Groups whose last read reached the relay's end. */
  readonly #atEnd = new Set<string>();
  /** Resolves when this group is caught up (or offline). Overlapping calls are coalesced and re-run once. */
  sync(group: string): Promise<void> {
    this.#unread.delete(group);
    const running = this.#syncing.get(group);
    if (running) { this.#again.add(group); return running; }
    const p = (async () => {
      do {
        this.#again.delete(group);
        try { await this.syncOnce(group); } catch { this.log('sync-error', { group }); }
      } while (this.#again.has(group) && !this.#stopped);
    // WHY looked at once more: a call that lands after the last pass ended, but before this one is forgotten, was promised a fresh read
    })().finally(() => { this.#syncing.delete(group); return this.#again.has(group) && !this.#stopped ? this.sync(group) : undefined; });
    this.#syncing.set(group, p);
    return p;
  }
  /** While the allowance is mostly used, rings for a group are answered at most once each RING_GAP_MS. WHY: each costs two relay messages, and one ring per stored frame spent half this device's allowance during a first copy. */
  readonly #cooling = new Map<string, boolean>();
  private rung(group: string): void {
    if (this.#cooling.has(group)) { this.#cooling.set(group, true); return; }
    if (this.budget.used().messages < this.budget.maxMessages * 2 / 3) { void this.sync(group); return; }
    this.#cooling.set(group, false);
    this.later(() => { const again = this.#cooling.get(group); this.#cooling.delete(group); if (again && !this.#stopped) this.rung(group); }, RING_GAP_MS);
    void this.sync(group);
  }
  private now(): number {
    return (this.#o.now ?? Date.now)();
  }
  private position(group: string): number {
    return Math.max(this.#soft.get(group) ?? 0, this.#cursors.get(group) ?? 0);
  }
  #pagesOut = 0;
  /** Starts waiting for reads, to be told the moment the server fails to answer one. */
  readonly #noAnswer: Array<() => void> = [];
  /** The last reply was next to nothing: most groups a device asks about after joining have nothing, or a line. */
  #pagesSmall = false;
  readonly #pageWaiting: Array<() => void> = [];
  /** One page of stored messages from the relay. WHY sized to the link (bulk-pace.ts) and one at a time while there is much to fetch: a reply holds back every message the relay has for this device behind it. While replies are
   *  tiny a few go at once, each asking for its share: one round trip each made joining with thousands of chats half as long again. */
  private async fetchPage(group: string): Promise<{ cursor: number; res: Awaited<ReturnType<Carrier['fetchAfter']>> }> {
    while (this.#pagesOut >= (this.#pagesSmall ? SMALL_PAGES : 1)) await new Promise<void>((resolve) => this.#pageWaiting.push(resolve));
    this.#pagesOut++;
    const pace = this.pace('in', RELAY); const max = Math.ceil(pace.batchBytes(FETCH_PAGE_BYTES) / (this.#pagesSmall ? SMALL_PAGES : 1));
    const ticket = pace.take(max, true) as PaceTicket; const cursor = this.position(group);
    try {
      const res = await this.#o.carrier.fetchAfter(group, cursor, max);
      const bytes = res.frames.reduce((n, f) => n + f.bytes.length, 0);
      if (bytes) { ticket.resize(bytes); ticket.arrived(); } else ticket.done();   // (an empty answer says nothing about the link's speed)
      this.#pagesSmall = !res.busy && !res.more && bytes <= SMALL_REPLY_BYTES;
      return { cursor, res };
    } catch (e) { ticket.done(); this.#pagesSmall = false; for (const heard of this.#noAnswer.splice(0)) heard(); throw e; }
    finally { this.#pagesOut--; for (const next of this.#pageWaiting.splice(0)) next(); }
  }
  private async syncOnce(group: string): Promise<void> {
    if (this.#stopped) return;
    this.#atEnd.delete(group);
    const failed = await this.drainWaiting(group); // needs no connection: the frames are already here
    if (!this.#o.carrier.connected) { if (failed) this.retryLater(group); return; }
    for (;;) {
      { const w = this.roomForMessage(group); if (w) await w; }                               // (a fetch is a message to the relay like any other; a reconnect with a thousand followed chats must not be a burst; waited for BEFORE the position is read)
      if (this.#stopped) return;                                                              // (a link that was stopped while it waited for room fetches nothing: the next one owns the connection)
      const { cursor, res } = await this.fetchPage(group);
      if (res.busy) { this.askAgain(group); if (failed) this.retryLater(group); return; }
      if (this.#refused.delete(group)) this.#refusals = 0;
      if (res.gap) {
        // The relay released frames this device had not collected (it was away more than the relay's keep time).
        // WHY the jump is bounded and only soft (finding 7): `through` is the relay's word; 9e15 once froze a device for good.
        const through = res.gap.through;
        // A far jump is not refused (an honest relay can have released a long run): it only moves the SESSION position, never the saved one (review N9).
        if (!Number.isSafeInteger(through) || through <= cursor) { this.hostile(group, 'bad-gap'); return; }
        this.#soft.set(group, through);
        this.log('gap', { group, through });
        this.#o.onEvent?.('gap', { group });
        continue;
      }
      let prev = cursor;
      for (const f of res.frames) {
        if (!Number.isSafeInteger(f.seq) || f.seq <= prev) { this.hostile(group, 'bad-seq'); return; }
        prev = f.seq;
      }
      let committed = this.#cursors.get(group) ?? 0;
      let blocked = false;
      for (const f of res.frames) {
        const t = await this.take(group, f.bytes, { seq: f.seq, since: this.now(), writer: f.writer ?? null, keep: 'new' });
        if (t.is === 'again' && !t.held) { blocked = true; break; }
        // A frame far past the position that did NOT verify (a lying relay's junk) must not drag even the session position along.
        const far = f.seq - (this.#cursors.get(group) ?? 0) > MAX_POSITION_JUMP;
        if (!(far && !t.held)) this.#soft.set(group, f.seq);
        // Only frames this device verified (or parked, which it now holds) move the committed position.
        // WHY the bound on SAVING (review 7 kept, N9 fixed): a verified frame far ahead is delivered but cannot drag the saved position past what
        // a lying relay could have invented; the next connection reads it again and replay protection keeps it from being applied twice.
        if (t.held && f.seq - (this.#cursors.get(group) ?? 0) <= MAX_POSITION_JUMP) committed = Math.max(committed, f.seq);
      }
      // (`had` behind: an acknowledgement was lost with a connection; it is sent again now)
      const tell = committed !== (this.#cursors.get(group) ?? 0) || (res.had !== undefined && res.had < committed);
      if (tell || this.#dirty) {
        this.#cursors.set(group, committed);
        await this.persist().catch((e) => { this.retryLater(group); throw e; }); // durable BEFORE the acknowledgement below (a frame still being applied is not in what is saved)
      }
      // (cleared only once saved, and before the acknowledgement, which may wait long for its turn)
      if (!blocked && !failed) this.#stuck.delete(group);
      if (this.#stopped) return;                                                               // (a stopped link saved nothing: nothing is acknowledged)
      if (tell) { const w = this.roomForMessage(); if (w) await w; } if (tell) await this.#o.carrier.received(group, committed).catch((cause) => reportFailure({ what: 'acknowledge received frames to the relay (they will be offered again)', cause, where: 'mesh.link' }));
      if (blocked || failed) this.retryLater(group);
      if (blocked) return;
      if (!res.more || res.frames.length === 0) { if (!res.more) { this.#atEnd.add(group); this.#readNow.add(group); } return; }
    }
  }
  private failedToSave(group: string): { tries: number; armed: boolean } {
    const s = this.#stuck.get(group) ?? { tries: 0, armed: false };
    s.tries++;
    this.#stuck.set(group, s);
    return s;
  }
  /** Groups the relay would not read for us. One timer asks again, with the same waits as a failed save but apart from it: nothing here is stuck.
   *  WHY one group first: the allowance is the whole set's, so while one is refused the others would be too. */
  readonly #refused = new Set<string>();
  #refusals = 0;
  #refusedArmed = false;
  private askAgain(group: string): void {
    this.#refused.add(group);
    if (this.#refusedArmed) return;
    this.#refusedArmed = true;
    this.later(() => {
      this.#refusedArmed = false;
      void (async () => {
        for (const g of [...this.#refused]) {
          if (this.#stopped) return;
          await this.sync(g);
          if (this.#refused.has(g)) { this.#refused.delete(g); this.#refused.add(g); }   // to the back, so one that keeps failing holds nothing up
          if (this.#refusedArmed) break;   // the relay said "not now" again
        }
        // whatever stopped it (refused again, or a read that failed), ask again while anything waits; without a connection the reconnect reads everything
        const left = this.#refused.values().next();
        if (!left.done && !this.#stopped && this.#o.carrier.connected) this.askAgain(left.value);
      })();
    }, Math.min(60_000, 2000 * 2 ** this.#refusals++));
  }
  private retryLater(group: string): void {
    if (this.#stuck.get(group)?.armed) return;
    const s = this.failedToSave(group);
    s.armed = true;
    this.later(() => { s.armed = false; void this.sync(group); }, Math.min(60_000, 2000 * 2 ** (s.tries - 1)));   // (the injected timer, for the same reason as the flush retry above)
  }
  /** A received frame could not be saved, and the next try failed too. */
  get stuck(): boolean { return [...this.#stuck.values()].some((s) => s.tries > 1); }
  #dirty = false;
  /** The relay answered with a position no honest relay could: forget the soft position and say so. */
  private hostile(group: string, why: string): void {
    this.#soft.delete(group);
    this.bump(`relay-${why}`);
    this.log('relay-bad-position', { group, why });
  }
  private bump(reason: string): void {
    this.#rejectCounts.set(reason, (this.#rejectCounts.get(reason) ?? 0) + 1);
    this.#dirty = true;
  }
  private reject(group: string, seq: number, from: string, reason: string): void {
    this.bump(reason);
    this.#recent.push({ group, seq, from, reason });
    if (this.#recent.length > RECENT_REJECTIONS) this.#recent.shift();
    this.log('frame-rejected', { group, reason, from });
    this.#o.onEvent?.('rejected', { group });
  }
  /** WHY the relay's stamp and not the frame's own header (third review, finding 9): the sender named in an unopened frame is a claim anybody can write, so
   *  17 junk frames naming a victim pushed the victim's real waiting frames out. The waiting allowance is charged to the device the relay says WROTE the
   *  frame (it stamped it from that connection's authenticated identity); a frame with no stamp shares one 'unstamped' allowance. */
  private senderOf(w: Waiting): string {
    return w.writer ? w.writer.slice(0, 8) : 'unstamped';
  }
  private park(w: Waiting): void {
    // the same frame by another path (wifi, then the server) takes one place
    if (this.#waiting.some((x) => x.group === w.group && x.wire.equals(w.wire))) return;
    this.#waiting.push(w);
    this.#dirty = true;
    const who = this.senderOf(w);
    const evict = (victim: Waiting): void => {
      this.#waiting = this.#waiting.filter((x) => x !== victim);
      this.reject(victim.group, victim.seq, this.senderOf(victim), 'wait-overflow');
    };
    // 1. one sender over ITS allowance loses its own oldest
    for (;;) {
      const mine = this.#waiting.filter((x) => this.senderOf(x) === who);
      if (mine.length <= MAX_WAITING_PER_SENDER && mine.reduce((n, x) => n + x.wire.length, 0) <= MAX_WAITING_BYTES_PER_SENDER) break;
      evict(mine[0]);
    }
    // 2. the whole list over its bound: the sender holding the most loses its oldest (a sender within a small share is never the victim)
    for (;;) {
      const bytes = this.#waiting.reduce((n, x) => n + x.wire.length, 0);
      if (this.#waiting.length <= MAX_WAITING && bytes <= MAX_WAITING_BYTES) break;
      const counts = new Map<string, number>();
      for (const x of this.#waiting) counts.set(this.senderOf(x), (counts.get(this.senderOf(x)) ?? 0) + 1);
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      evict(this.#waiting.find((x) => this.senderOf(x) === top) as Waiting);
    }
    this.log('frame-waiting', { group: w.group });
    // WHY (third review, finding 7): control frames are now sealed under the secret that excludes removed devices, so a device that is behind sees the
    // other members' frames as waiting (secret not held yet). It says so at once (the service answers with its heads) instead of waiting for its next periodic announcement.
    this.#o.onEvent?.('waiting', { group: w.group });
  }
  /** Judge every waiting frame of `group` again (each once). True when one of them failed to save. */
  private async drainWaiting(group: string): Promise<boolean> {
    let failed = false; let saved = false;
    for (const w of this.#waiting.filter((x) => x.group === group)) {
      if (!this.#waiting.includes(w)) continue;
      const t = await this.take(group, w.wire, { seq: w.seq, since: w.since, writer: w.writer, keep: 'kept' });
      if (t.is !== 'again') { this.removeWaiting(w); saved ||= t.is === 'applied'; } else if (!t.held) failed = true;
    }
    if (this.#dirty) await this.persist();
    if (saved && !failed) this.#stuck.delete(group);
    return failed;
  }
  private removeWaiting(w: Waiting): void {
    this.#waiting = this.#waiting.filter((x) => x !== w);
    this.#dirty = true;
  }
  private prefixOf(wire: Uint8Array): string {
    try { return peekHeader(wire).from.toString('hex').slice(0, 8); } catch { return 'unknown'; }
  }
  /** Open a frame. 'waiting' when it cannot be judged yet, 'rejected' (already counted) when it is refused, 'repeat' / 'in-flight' / 'not-addressed' for traffic that is normal. */
  private tryOpen(group: string, seq: number, wire: Buffer): 'waiting' | 'rejected' | 'repeat' | 'in-flight' | 'not-addressed' | OpenedFrame {
    // WHY the sealed group is compared with the group the frame was FETCHED from, before opening (white-hat review S2): the relay names the group in clear
    // and a hostile one could serve a frame sealed for chat-1 in chat-2's mailbox. Checking first also means a
    // moved copy cannot use up the frame's replay record and so cost the genuine copy its delivery. The header is unauthenticated here, but a flipped
    // group fails the real open anyway; this only refuses what would be refused later.
    let claimed: string | null = null;
    try { claimed = peekHeader(wire).group; } catch { /* benign: bytes that are not a frame header fall through to the normal open, which names the real problem */ }
    if (claimed !== null && claimed !== group) {
      this.reject(group, seq, this.prefixOf(wire), seq === 0 ? 'live-group-mismatch' : 'group-mismatch');
      return 'rejected';
    }
    try {
      return this.#receiver.open(wire, true);
    } catch (e) {
      const code = e instanceof MeshCryptoError ? e.code : 'error';
      if (QUIET.has(code)) return code === 'replay' ? 'repeat' : code === 'in-flight' ? 'in-flight' : 'not-addressed';
      const from = this.prefixOf(wire);
      if (code === 'unknown-signer') {
        let removed = false;
        try { removed = this.#o.isRemoved?.(peekHeader(wire).from) === true; } catch { /* benign: bytes that are not a frame header cannot name a removed device; the frame goes on to the normal checks */ }
        // A removed device's leftover frame can never become judgeable: waiting for it would only fill a slot.
        if (removed) { this.reject(group, seq, from, 'signer-removed'); return 'rejected'; }
      }
      if (WAITABLE.has(code)) return 'waiting';
      this.reject(group, seq, from, code);
      return 'rejected';
    }
  }
  /** THE ONE WAY IN. `keep`: 'new' may be kept here to try again, 'kept' already is, 'no' is a live frame. A frame is recorded as seen only once it
   *  was applied or refused for good, so no save can claim more than that. */
  private async take(group: string, wire: Buffer, a: { seq: number; since: number; writer: string | null; keep: 'new' | 'kept' | 'no' }): Promise<Taken> {
    const opened = this.tryOpen(group, a.seq, wire);
    if (opened === 'rejected') return JUNK;
    // WHY a frame addressed to ANOTHER device counts as seen (and so is acknowledged): it needs nothing from this device, and the relay frees a held frame only once EVERY device has
    // acknowledged it (third live run: 32 file chunks filled the group's 32 MiB share). A repeat is a copy this device already took over another path: it counts, or the relay never learns it arrived.
    if (opened === 'repeat' || opened === 'not-addressed') return APPLIED;
    if (opened === 'in-flight') return AGAIN;   // the other copy is being applied right now and may yet fail
    if (opened === 'waiting') { if (a.keep === 'no') this.bump('live-unjudgeable'); return this.notYet(group, wire, a, this.prefixOf(wire), a.writer); }
    let t = AGAIN;
    try {
      // My own frame coming back is genuine, and there is nothing to apply.
      t = opened.header.from.equals(this.#o.identity.deviceId) ? APPLIED : await this.hand(group, wire, opened, a);
    } finally {
      if (t.is === 'again') this.#receiver.release(opened.header); else this.#receiver.accept(opened.header);
    }
    return t;
  }
  private notYet(group: string, wire: Buffer, a: { seq: number; since: number; keep: 'new' | 'kept' | 'no' }, from: string, writer: string | null): Taken {
    if (a.keep === 'no') return AGAIN;
    // only a frame that still cannot be judged expires: never one a disk failure held back
    if (this.now() - a.since > WAIT_EXPIRY_MS) { this.reject(group, a.seq, from, 'wait-expired'); return ASIDE; }
    if (a.keep === 'new') this.park({ group, seq: a.seq, since: a.since, wire, writer });
    return PARKED;
  }
  private async hand(group: string, wire: Buffer, opened: OpenedFrame, a: { seq: number; since: number; keep: 'new' | 'kept' | 'no' }): Promise<Taken> {
    const f: LinkFrame = { group, seq: a.seq, header: { kind: opened.header.kind, from: opened.header.from, counter: opened.header.counter }, body: opened.body as CborValue };
    const from = f.header.from.toString('hex');
    try {
      await this.#o.onFrame(f);
      return APPLIED;
    } catch (e) {
      if (e instanceof FrameWait) { if (a.keep === 'no') this.bump('live-wait-dropped'); return this.notYet(group, wire, a, from.slice(0, 8), from); }
      if (e instanceof FrameReject || e instanceof MeshCryptoError) {
        this.reject(group, a.seq, from.slice(0, 8), e instanceof FrameReject ? e.why : `bad-${e.code}`);
        return ASIDE;
      }
      // WHY the code: a 03:06 full-suite failure logged only "handler-failed" and the cause (a store refusal? a closed store?) could not be recovered afterwards. The short machine code names it without carrying any frame content.
      this.log('handler-failed', { group, reason: failureCode(e) });
      if (a.keep === 'no') { this.bump('live-handler-failed'); return AGAIN; }
      return !this.#stopped && isBadContent(e) && (await this.setAside(f)) ? ASIDE : AGAIN;
    }
  }

  /** The frame itself is what the handler cannot take, so trying again cannot help: it is kept in a file of its own, counted, and passed. False: the file could not be written. */
  private async setAside(f: LinkFrame): Promise<boolean> {
    const kept = encode({ g: f.group, k: f.header.kind, f: f.header.from, c: f.header.counter, b: encode(f.body) });
    try {
      await ensureDir(path.join(this.#o.meshDir, 'set-aside'));
      await writeFileDurable(path.join(this.#o.meshDir, 'set-aside', createHash('sha256').update(kept).digest('hex').slice(0, 32)), kept);
    } catch { return false; }
    // (the device list has its own name: the Devices screen says something is wrong when it is there)
    this.reject(f.group, f.seq, f.header.from.toString('hex').slice(0, 8), f.group === GROUP_ROSTER ? 'device-list-set-aside' : 'set-aside');
    return true;
  }

  /** Which set and identity link-state.bin belongs to. */
  private get stateOwner(): Buffer { return Buffer.concat([this.#o.setId, this.#o.identity.deviceId]); }

  // ---------------------------------------------------------------- state
  private get stateFile(): string {
    return path.join(this.#o.meshDir, 'link-state.bin');
  }
  #persistChain: Promise<void> = Promise.resolve();
  /** WHY one at a time: the sync loop, the live-save timer and direct-path offers can all save. Each save writes the receiver's state as of its own start, so with two in flight
   *  the older one could be renamed last and put a frame the newer one saved (an acknowledged, parked frame) out of the file. Serialised, the last save is always the newest. */
  persist(): Promise<void> {
    // WHY no new save once stopped (review): a stopped link must not write the state file or the counter after the caller has moved on (a new link on the same folder, a restored copy). A save already queued finishes; `idle()` waits for it.
    if (this.#stopped) return this.#persistChain;
    const p = this.#persistChain.then(() => this.persistNow(), () => this.persistNow());
    this.#persistChain = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed save from blocking the next */
    return p;
  }
  private async persistNow(): Promise<void> {
    const bytes = this.#receiver.exportState();
    const cursors: { [g: string]: CborValue } = {};
    for (const [g, c] of this.#cursors) cursors[g] = c;
    const waiting: CborValue[] = this.#waiting.map((w) => ({ g: w.group, q: w.seq, t: w.since, b: w.wire, ...(w.writer ? { wr: w.writer } : {}) }));
    const rej: { [k: string]: CborValue } = {};
    for (const [k, n] of this.#rejectCounts) rej[k] = n;
    this.#dirty = false;
    await writeFileDurable(this.stateFile, encode({ v: STATE_VERSION, for: this.stateOwner, receiver: bytes, cursors, waiting, rej }));
    await this.#o.counter.set(this.#receiver.saveCounter); // second file, second place: see the header
  }
  private async loadState(): Promise<void> {
    // WHY the counter is read BEFORE the file (a false 'rolled-back' seen in tests): a save writes the file and only then the counter, so a counter read first can never be ahead of a file read after it, even when a save of an
    // earlier Link on the same folder finishes in between. Read the other way round, that save could land between the two reads and look like a restored backup (harmless: a re-read from the start; but loud and wasteful).
    const min = this.#o.counter.get();
    const raw = await readFileIfExists(this.stateFile);
    if (!raw) return;
    let receiverBytes: Buffer;
    try {
      const m = asMap(decode(raw), 'link state');
      onlyKeys(m, ['v', 'for', 'receiver', 'cursors', 'waiting', 'rej'], 'link state');
      // WHY: read positions and waiting frames of a set (or identity) this device has left would make it skip the new one's messages
      if (asUint(m.v, 'v') !== STATE_VERSION || !asBytes(m.for, 'for').equals(this.stateOwner)) return;
      receiverBytes = asBytes(m.receiver, 'receiver');
      for (const [g, c] of Object.entries(asMap(m.cursors, 'cursors'))) this.#cursors.set(g, asUint(c, 'cursor'));
      if (m.waiting !== undefined) {
        for (const raw of asArray(m.waiting, 'waiting', MAX_WAITING)) {
          const w = asMap(raw, 'waiting entry');
          this.#waiting.push({ group: asText(w.g, 'g', 100), seq: asUint(w.q, 'q'), since: asUint(w.t, 't'), wire: asBytes(w.b, 'wire'), writer: w.wr === undefined ? null : asText(w.wr, 'wr', 32) });
        }
      }
      if (m.rej !== undefined) for (const [k, n] of Object.entries(asMap(m.rej, 'rej'))) this.#rejectCounts.set(k, asUint(n, 'rej count'));
    } catch {
      this.log('state-unreadable'); // a damaged file means "re-read everything"; replay refusal still protects what is known
      this.#cursors.clear();
      this.#waiting = [];
      return;
    }
    try {
      this.#receiver.importState(receiverBytes, { minSaveCounter: min });
    } catch (e) {
      if (!(e instanceof MeshCryptoError) || e.code !== 'stale-state') { this.log('state-unreadable'); this.#cursors.clear(); return; }
      // An OLDER state file than the one this device last wrote: restored from a backup, or rolled back. Frames applied
      // since it was saved would be accepted again. Keep what it knows, raise our counter past the recorded one, read
      // every group from the start, and tell the caller (handlers must be idempotent).
      this.#receiver.importState(receiverBytes);
      while (this.#receiver.saveCounter <= min) this.#receiver.exportState();
      for (const g of this.#cursors.keys()) this.#cursors.set(g, 0);
      this.#soft.clear();
      this.log('rolled-back');
      this.#o.onEvent?.('rolled-back', { group: '' });
    }
  }
}

/** Every frame kind and how a loss of one is repaired (the table in the header, as data). tests/mesh/link-kinds.test.ts fails when a frame kind exists that is not listed here. */
export const KIND_HEALS: Record<string, { durable: boolean; heal: string }> = {
  'auto.ask': { durable: false, heal: 'the asker sends the same question again' },
  'auto.answer': { durable: false, heal: 'answered again when the question is repeated' },
  'newchat.ask': { durable: false, heal: 'the asker repeats the same request id; the device asked answers from its record' },
  'newchat.answer': { durable: false, heal: 'answers again when the request is repeated' },
  roster: { durable: true, heal: 'always held by the relay; roster heads repeated and asked for' },
  removal: { durable: true, heal: 'always held by the relay; roster heads repeated and asked for' },
  heads: { durable: false, heal: 'repeated on the 30 s timer' },
  need: { durable: false, heal: 'repeated on the 30 s timer' },
  'rep.lines': { durable: true, heal: 'replicator heads, want, served by any holder' },
  'new.put': { durable: true, heal: 'new.sum lists what is held; whoever has newer or more sends it again' },
  'new.sum': { durable: false, heal: 'live, repeated by its sender' },
  'new.have': { durable: false, heal: 'live, one per differing part; the next new.sum asks again' },
  'ctl.entries': { durable: true, heal: 'ctl.sum then ctl.have then the missing entries' },
  // WHY live now (third live run): project content never goes into the relay's storage; the sender resumes from the receiver's own answers (files.bundle-have) and from its hello
  // (also stored, for a device that is off: files/keep.ts)
  'files.bundle-chunk': { durable: false, heal: 'paced and resumed by files.bundle-have; a quiet transfer is offered again after 20 s or at the next hello; restart re-sends' },
  'files.bundle-have': { durable: false, heal: 'live, one per piece; the sender offers the transfer again when it hears nothing' },
  note: { durable: true, heal: 'none (test mode only)' },
  'rep.sum': { durable: false, heal: 'live, repeated by its sender' },
  'rep.heads': { durable: false, heal: 'live, repeated by its sender' },
  'rep.intro': { durable: false, heal: 'live, repeated by its sender' },
  'rep.want': { durable: false, heal: 'live, repeated by its sender' },
  'rep.ack': { durable: false, heal: 'live, repeated by its sender' },
  'rep.nak': { durable: false, heal: 'live, repeated by its sender' },
  'ctl.sum': { durable: false, heal: 'live, repeated by its sender' },
  'ctl.have': { durable: false, heal: 'live, repeated by its sender' },
  'files.large-get': { durable: false, heal: 'live; the fetching device asks again after a pause (files/large-fetch.ts)' },
  'files.large-piece': { durable: false, heal: 'live; a piece that does not come is asked for again' },
  'files.tip': { durable: false, heal: 'live, repeated by its sender' },
  'files.want': { durable: false, heal: 'live, repeated by its sender' },
  // files/fetch.ts ("copy this chat's project to this device"): the downloading device asks, repeats the SAME request id when no answer comes, asks again for any piece that did not arrive, and a failed copy is removed and
  // can simply be started again. Live on purpose: a whole project must never sit in the relay's hold (design 2.8, 5.7).
  'fetch.probe': { durable: false, heal: 'live, the asker repeats it with the same id' },
  'fetch.info': { durable: false, heal: 'live, repeated from memory when the same id is asked again' },
  'direct.where': { durable: false, heal: 'live, told again when the device next comes on or the connection is lost' },
  'fetch.list': { durable: false, heal: 'live, the asker asks again' },
  'fetch.listed': { durable: false, heal: 'live, answered again when asked again' },
  'fetch.begin': { durable: false, heal: 'live, the asker repeats it with the same id' },
  'fetch.head': { durable: false, heal: 'live, repeated from memory when the same id is asked again' },
  'fetch.get': { durable: false, heal: 'live, the downloader asks again for a piece that did not come' },
  'fetch.chunk': { durable: false, heal: 'live, sent again when the downloader asks for the piece again' },
  'fetch.working': { durable: false, heal: 'live, sent again each time the asker repeats a question the holder is still working on' },
  'fetch.end': { durable: false, heal: 'live, the holder also removes a copy nobody asks for within 90 s' },
  'fetch.side': { durable: false, heal: 'live, the asker repeats it with the same id; what is still missing is noted and asked again by the next pass' },
  // move-chat.ts: the asker repeats the SAME request id when no answer comes, then checks the control log; the person can also press again
  'move.ask': { durable: false, heal: 'live, the asker repeats it with the same id, then checks the control log' },
  'move.answer': { durable: false, heal: 'live, repeated by the target when the same request id is asked again' },
};

/** A short, content-free name for why a step failed: a store refusal's code (e.g. 'store-locked', 'closed', 'disk-full'), else a system error's code, else the error's class. */
/** The one kind of failure that trying again cannot help: the store refusing what a frame says. Anything else (disk, locked keyring, not running) is retried. */
const isBadContent = (e: unknown): boolean => e instanceof StoreError && (e.code === 'bad-argument' || e.code === 'bad-line');

export function failureCode(e: unknown): string {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : e instanceof Error ? e.name : 'error';
}
