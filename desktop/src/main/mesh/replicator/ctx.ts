// Shared types and small helpers of the replicator parts (receive, serve, repair, forks), so each file takes ONE context object and none imports another's internals.
import type { BulkPace, PaceTicket } from '../bulk-pace';
import type { SendBudget } from '../send-budget';
import { createHash } from 'node:crypto';
import type { CborValue } from '../crypto/cbor';
import type { ChatStore, Head } from '../store';
import type { SignedHeads } from './signed-heads';
import type { IdMap } from './idmap';
import type { ReplicatorCrypto, VersionDirectory, VersionDescriptor } from './directory';
import type { ByteBudget, RateLimiter } from './budget';
import type { AdvertisedState, WantBody } from './wire';

/** The part of Link the replicator uses (a real Link satisfies it; so does a fake in a test). */
import { reportFailure } from '../../report-failure';
export interface ReplicatorLink {
  /** Is this device reached directly (home network)? What goes to it then costs nothing of the relay's allowance, so it is not paced. */
  directTo?(deviceHex: string): boolean;
  sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer; yields?: boolean; keep?: string }): boolean;
  sendDurable(a: { group: string; kind: string; body: CborValue; to?: Buffer; line?: boolean }): Promise<{ counter: number }>;
  follow(group: string): void;
  unfollow(group: string): Promise<void>;
  sync(group: string): Promise<void>;
  syncLater(group: string): void;
  retryPending(): void;
  /** The connection's shared send budget (review 8). */
  readonly budget: SendBudget;
  /** How much may be under way to that device (bulk-pace.ts). Absent: no limit. */
  pace?(way: 'in' | 'out', deviceHex: string): BulkPace;
}

export interface Clock { now(): number; setTimeout(fn: () => void, ms: number): { cancel(): void } }
export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return { cancel: () => clearTimeout(t) }; },
};

/** `faulted`: a sticky named fault that only an operator-level decision clears (the writer signed two histories, or two announcements disagree). `peer-repairing`, `stale` and `uncomparable`:
 *  states in which `in-sync` would claim more than this device knows (review 1, F7). */
type VState = 'unknown' | 'comparing' | 'in-sync' | 'pulling' | 'serving' | 'refilling' | 'diverged' | 'retired-recopy' | 'stuck' | 'faulted' | 'peer-repairing' | 'stale' | 'uncomparable';
/** A store copy no announcement explains, as listed on THIS device only (review 7). Derived on every call, never announced. On this device it is an ordinary second version of its chat; nothing says more about it (review 8: no verified label). */
export interface UnlistedCopy { copies: string[]; heldBy: string; chatId: string; parent: string | null; partingPoint: number | null; lines: number }
export interface VersionStatus { state: VState; reason: string | null; lines: number; incarnation: number; /** Copies of this chat that sit in this device's store but are listed nowhere (an announcement was lost); present only while there are some (review 5, finding 2). */ unlistedCopies?: number; /** Copies of this chat the store quarantined: kept, never recovered, reported once. */ quarantinedCopies?: number }

/** A holder's own signed statement about a version, with when it reached this device (`receivedAt`, my clock). A claim: not proof the lines are still readable. */
export interface PeerAck { holder: string; version: string; lines: number; hash: string; signature: string; receivedAt: number }

interface PeerHead { lines: number; hash: string; state: AdvertisedState; at: number; /** came from an equal summary digest, which a hostile device can echo: never evidence for the writer's own gate (review 2, finding 1) */ echo?: boolean }
export interface PeerInfo { /** How long, in decaying place-milliseconds, this device has recently HELD serving places (review 10, finding 1): the next free place goes to the waiting device that held them least. */ heldMs: number; /** when `heldMs` was last brought up to date */ heldAt: number; /** When I last queued each announcement for this peer's push (review 7, finding 7; per version since review 8, so a fresh list is never blocked by a stale one that came first). */ introPushedAt: Map<string, number>; /** Asks I send to this peer, paced so they are never dropped by its answer limit (review 7, finding 7). */ served: Array<{ t: number; bytes: number }>; /** Asks I will answer from this peer (review 5, finding 1): bounded per instant of the clock, so a flood of asks is not a flood of answers. */ ansTokens: number; ansAt: number; /** Announcement requests I will send to this peer outside the per-period announcement budget. */ introOut: RateLimiter; hex: string; id: Buffer; lastSeen: number; heads: Map<string, PeerHead>; acks: Map<string, { lines: number; hash: string; sig: Buffer; at: number; }>; /** when this peer last finished sending ALL its head pages in this process (null = not yet); the writer's start-up evidence (review 2, finding 1) */ headsComplete: number | null; /** pages of the list being received (review 3) */ pages: { of: number; seen: Set<number>; keys: Set<string> } | null; /** The versions in the peer's LAST COMPLETE heads list (review 7): what it lists NOW, not what it once claimed. */ listed: Set<string> | null; /** version hex -> when this peer's claim of more lines (or another chain value) was first heard; reset only by a batch from it (review 3, finding 6) */ claimSince: Map<string, number>; /** version hex -> when the claim was FIRST heard; ends only when this device's claim is backed by held lines (absolute cap, review 4, F3) */ claimFirst: Map<string, number>; /** when anything from this device was first heard in this process (the gate waits for its heads only for a bounded time, review 4, F4) */ heardAt: number; /** unknown-version intro requests sent in the current period (F6) */ introAsks: number; introPeriodStart: number; /** sum and heads frames of this peer that ask for work are answered at a bounded rate (F6) */ answers: RateLimiter }

/** The source of lines no peer holds (the writer's own chat file, via an adapter): `resupply(wire, from, to)` gives raw lines [from, to) or null. */
export type SourceRefill = (wire: Buffer, from: number, to: number) => Promise<Buffer[] | null>;

/** Per-version bookkeeping that is NOT durable (everything durable is the store's, or a file in this folder). */
export interface VRun {
  stuck: string | null;
  diverged: string | null;
  retiredRecopy: boolean;
  /** The range being refilled after a rollback or damage report, or null. Cleared only on store evidence (repair.ts). */
  refill: { from: number; end: number } | null;
  pull: { peer: string; haveLines: number; at: number } | null;
  /** When this version began waiting for lines it asked for (cleared when lines arrive or the pull ends): `pull.at` restarts with every ask and the stall timer drops the pull, this does not (review 10, finding 1: a wait is said so) */
  waitingSince: number | null;
  lastHead: { lines: number; incarnation: number };
  /** When this process last saw this copy's line count change (set by `checkRepair`; 0: never). The start-over leftover waits for the fresh copy to stop growing (replicator.ts `candidateSettled`). */
  grewAt: number;
  /** When a line was last added here to a chat that already had lines (0 or absent: not in this process). */
  appendedAt?: number; introAlong?: boolean;
  recopies: number;
  /** Peers asked to restart from line 0 after a chain mismatch whose base was my own store (once each until the next hello). */
  rewanted: Set<string>;
  /** The last signed head of a verified batch, per peer, so the next batch of a session can be verified from the WRITER's chain value rather than my own. */
  stall: { cancel(): void } | null;
  /** The writer's lines below this have been pushed to the other devices (durable lane); the rest is pushed by the next flush. */
  pushedThrough: number | null;
  pushing: boolean;
  /** Peers that just failed to serve this version (a nak, or no progress): not asked again until one serves or all are tried. */
  skip: Set<string>;
  /** STICKY (review 1, F1/F4): set only by `ctx.fault`, persisted in `faults/`, never cleared by an append, a restart or a recopy. */
  fault: string | null;
  /** A fresh incarnation (or a restart after one) has been compared with a peer and found to hold everything anyone claims: only then may the writer append again. */
  caughtUp: boolean;
  /** Serving is waiting for read memory (named in status, F5). */
  serveWait: boolean;
  /** The highest incarnation this process has used for the version (a rise means the store retired the copy under us, F2). */
  incarnationSeen: number | null;
  /** When each peer was last sent a `want` for this version, and when a child last asked for its parent (hot-loop guards, fuzz seed 815612). */
  wantAt: Map<string, number>;
  /** Per peer: the line count the last ask named (review 5, finding 1): an ask that names a count must reach beyond it or wait out the ask spacing. */
  askHave: Map<string, number>;
  /** A move into a second version that has failed this many times in a row, and why the last one did (review 5, finding 5); both reset when a move finishes. */
  moveAttempts: number;
  moveError: string | null;
  parentAskAt: number | null;
  parentAskLines: number | null;
  /** Peers that answered `unavailable` since this version last progressed (finding 3), and how many such answers. */
  unavailable: Set<string>;
  unavailableRounds: number;
  /** Why the own records are not in use (the writer runs on the store head plus the peer gate), or null. */
  ownNote: string | null;
  /** The device whose unbacked claim the append gate is no longer holding, or null. */
  discounted: string | null;
  /** This chat is being moved into a second version (journal on disk, or the move is running): appends refuse by name and a second move cannot start (review 4, F2). */
  selfForking: boolean;
  /** The writer's last own-record save did not reach both places: retried at the next append and scrub tick. */
  ownPending: { lines: number; hash: string } | null;
  /** This process has seen evidence the writer is at its own latest head (review 2, finding 1). Set only by `Replicator.evidence`. */
  evidence: boolean;
}

/** A line larger than one frame, arriving in parts from one peer (receive.ts). Held in memory under `reassemblyBytes`, one per (peer, version). */
interface Reasm { from: number; of: number; total: number; chunks: Buffer[]; bytes: number; at: number; peer: string; timer: { cancel(): void } | null }
/** One peer's catch-up of one version that this device is serving (serve.ts). */
export interface ServeSession { /** when the place was given */ startedAt: number; /** asked for as a chat open on the asking device */ first?: boolean; cover?: { lines: number; hash: Buffer; sig: Buffer } | null; peer: string; wire: Buffer; next: number; acked: number; through: number; inFlight: Array<{ end: number; bytes: number; pace?: PaceTicket }>; lastProgress: number; timer: { cancel(): void } | null; pumping: boolean }

export interface RepCtx {
  store: ChatStore;
  link: ReplicatorLink;
  crypto: ReplicatorCrypto;
  directory: VersionDirectory;
  heads: SignedHeads;
  ids: IdMap;
  clock: Clock;
  setId: Buffer;
  /** This connection's send budget (the link's own): every message counts in it, bulk work waits for it (review 8). */
  budget: SendBudget;
  /** Asks sent and announcements pushed, each at most its share of the message budget, over all peers. */
  askRate: RateLimiter;
  introRate: RateLimiter;
  /** The devices that asked me for lines in the last window (hex -> last ask), so the serving budget is shared by them. */
  askers: Map<string, number>;
  /** Is this device stopped? (a timer that fires after the stop must not report the closed store as a failure) */
  isStopped(): boolean;
  /** Answers that found the connection's message budget spent: kept (one per asker and version, the latest) and given when room opens (review 9, finding 2). */
  delayedAnswers: Map<string, { peer: PeerInfo; w: WantBody }>;
  /** Bytes of lines taken in this run per writer device (hex), and the most one writer may have (review 5, finding 6). */
  writerBytes: Map<string, number>;
  writerBytesBudget: number;
  /** The writer's live push has its own, wider limit: a reply of 50 lines must reach the other devices within seconds, while bulk catch-up is held to a few frames a second. */
  pushRate: RateLimiter;
  readBytes: ByteBudget;
  reassemblyBytes: ByteBudget;
  sourceRefill?: SourceRefill;
  peers: Map<string, PeerInfo>;
  runs: Map<string, VRun>;
  counters: Map<string, number>;
  reasm: Map<string, Reasm>;
  sessions: Map<string, ServeSession>;
  /** Wants that found no serve slot and wait for one (serve.ts); bounded. */
  serveQueue: Array<{ peer: PeerInfo; w: WantBody; at: number }>;
  /** The queue's bounds (serve.ts): in all, per asking device, and how long a want that is not asked again waits. Defaults in budget.ts; a test may set small ones. */
  serveLimits: { total: number; perPeer: number; ttlMs: number; bytesPerWindow: number };
  /** All work on one version runs one at a time (replicator.ts invariant 9's companion). */
  run<T>(wire: Buffer, fn: () => Promise<T>): Promise<T>;
  runOf(wire: Buffer): VRun;
  /** Local id of the current incarnation, registered in the store (a fork is made here when its parent allows). `null` when the version cannot be set up yet. */
  /** Lines a deleted version may still hold (null: not deleted), and "a fork that stays needs this many of them". */
  erasedKeep(wire: Buffer): number | null;
  needPrefix(wire: Buffer, lines: number): void;
  localOf(wire: Buffer): Promise<{ local: Buffer; incarnation: number; desc: VersionDescriptor } | null>;
  bump(counter: string): void;
  /** `keep`: waits for room under this device's share when it is used up (the newest per key is sent then). */
  sendLive(kind: string, body: CborValue, to?: Buffer, keep?: string): boolean;
  /** Ask `peer` for lines after what I hold (receiver-driven). */
  want(wire: Buffer, peer: PeerInfo, opts?: { haveLines?: number; through?: number | null; restart?: boolean; /** a line was just written there: not held behind the pacing of old chats */ urgent?: boolean }): Promise<void>;
  /** When this chat last had a line (ms, 0 unknown). */
  recency(wire: Buffer): number;
  /** Re-judge a version against what every peer last said, and ask for what is missing. */
  reconsider(wire: Buffer): Promise<void>;
  /** Tell the other devices what this device now holds of one version. `firstCopy`: it has just arrived here for the first time, so for an old chat it may wait a moment and go with others. */
  advertise(wire: Buffer, firstCopy?: boolean): void;
  /** Record a sticky fault for this version: in memory and on disk. Never cleared by this module. */
  fault(wire: Buffer, reason: string): Promise<void>;
  /** The writer's own divergence: move the lines from `p` into a second version (selffork.ts). */
  selfFork(wire: Buffer, p: number): void;
  /** A fault that a verified writer-signed batch has shown to be stale (a peer whose copy the writer's current history extends). */
  clearFault(wire: Buffer): Promise<void>;
  /** A writer's copy was refilled with lines that carry its own signature, up to this signed head (receive.ts): its own record of its highest head follows when this head is not below it. */
  ownRefilled(wire: Buffer, lines: number, hash: string): Promise<void>;
}

export const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

/** Name of a chat's group at the relay: opaque, one per chat, the same on every device of the set. WHY a hash of the set id and chat id: the relay sees group names in clear and must not learn chat ids. */
export function chatGroup(setId: Buffer, chatId: string): string {
  return 'chat.' + createHash('sha256').update('youcoded-mesh/v1/chat-group\0').update(setId).update('\0').update(chatId).digest('hex').slice(0, 32);
}

/** What a head says about the version's health, for peers: only the point this device can vouch for while it is repairing. */
export function repairFrom(h: Head): number | null {
  let from: number | null = null;
  for (const c of [h.partial?.from, h.rolledBack?.from, h.damagedFromLine]) if (c !== undefined && c !== null) from = from === null ? c : Math.min(from, c);
  return from;
}


/** What this device can VOUCH for in a version: its head, cut back to the first line the store reports damaged, and (for a device that is not the writer) to the newest line a writer signature
 *  covers (a forked child's copied prefix counts as covered by its parent's signatures). Acks and adverts say this and no more (review 2, findings 2 and 3). */
export async function vouchLines(ctx: RepCtx, wire: Buffer, local: Buffer, desc: { writer: Buffer; forkLine: number | null }, head: Head): Promise<{ lines: number; unsignable: boolean }> {
  let lines = repairFrom(head) ?? head.lines;
  if (desc.writer.equals(ctx.crypto.self)) return { lines, unsignable: false };
  // the newest saved writer-signed point that is NOT beyond my head and lies on MY chain (a point beyond my head covers nothing I hold; one on another chain covers other lines)
  let cap = desc.forkLine ?? 0;
  const pts = await ctx.heads.pointsAfter(wire, cap);
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    if (p.lines > lines) continue;
    if ((await ctx.store.hashAt(local, 0, p.lines).catch(() => null /* benign: no chain value at that count (evicted); this point cannot cover it */)) === p.hash.toString('hex')) { cap = Math.max(cap, p.lines); break; }
  }
  if (lines > cap) return { lines: cap, unsignable: true };
  return { lines, unsignable: false };
}

/** Review 7: a failure reported to the log ALSO leaves a counter (`failure:<what>`), so a run that ended badly can be explained from counters alone. */
export function noteFailure(ctx: { bump(k: string): void }, r: { what: string; cause?: unknown; where: string }): void {
  ctx.bump(`failure:${r.what.toLowerCase().replace(/[^a-z]+/g, '-').slice(0, 48)}`);
  reportFailure(r);
}
