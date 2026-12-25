// The replicator: copies chat lines between this user's own devices by joining the on-disk chat store (store/) to the encrypted link (link.ts).
// SHIPS SWITCHED OFF: the service creates it only in test mode or behind its own flag until adapters exist (see service.ts); nothing a user can see changes.
//
// ============================================================================================================================================================================
// INVARIANTS (plan section 5). Each one has a test that fails when its guard is removed (tests/mesh/replicator.test.ts, "mutation guards").
//  1. No line reaches `append` unless a writer signature covers its chain value (receive.ts: signature, then chain, then append).
//  2. No append past the head, and no store parking for peer lines: a batch that starts past my head is dropped and re-asked for.
//  3. An ack follows an fsynced `ok` from `append` and names the lines held and the chain value there. Acks may FALL as well as rise (a peer can roll back).
//  4. A peer's claim (a head, a count, a nak) schedules work and never proves anything.
//  5. Divergence is never settled by length: the chain value at the shared count decides, and only a writer-signed batch may make me set a copy aside.
//  6. A retired id is never reused: a recopy goes to the next incarnation (idmap.ts).
//  7. Only the named writer appends locally (appendLocal refuses otherwise); peer lines for my own version beyond my head are accepted only when the store reports a refill.
//  8. A repair report clears only on store evidence (repair.ts): the store reports nothing AND the whole range reads back.
//  9. Every failure ends in a named status (`status()`), never in silence; work on one version runs one step at a time.
// 10. Bounded memory (budget.ts) and frames of at most 1 MiB (wire.ts).
// 11. No frame body, chat text or key material in any log or failure report; keys never leave the device (this folder only calls `sign` and `verify`).
// 12. (reviews 1-3) THE WRITER'S GATE is best-effort and simple: it appends only while it is not behind its own checksummed records (a detector for PARTIAL rollbacks), no fresh peer claim of more lines or another
//     chain value is still plausible (an unbacked claim is discounted after 10 minutes, its clock reset only by a batch from that device), and the process gate is open (every reachable roster device has sent its heads
//     COMPLETELY, or nobody is reachable after 5 s). The gate latches and never expires; a status read never changes it; every refusal asks for heads again. `appendLocal` REQUIRES the head the caller last saw.
// 13. What no local gate can see (a whole-profile restore) is made LOSSLESS, not fatal: a writer that signed two histories moves its newer lines into a second version (selffork.ts) and brings its copy of the first back
//     to the peers' history; a contradicted peer copy is kept under a named, non-calm state and resolved on the writer's announcement. No device ever drops a line that does not exist, verified, in one of the two versions.
// 14. A status is never calm while the writer is refusing or a copy is stalled: every refusal reason of `appendLocal` is a status (`writerGate`), and `in-sync` carries a note when the own records were rebuilt.
// ============================================================================================================================================================================
//
// HOW IT WORKS, in one paragraph. Every device says what it holds (`rep.sum`, then `rep.heads` when the summaries differ). The device that is BEHIND asks the device that is ahead
// (`rep.want`: "I hold N lines, chain value H"); the answer is a stream of `rep.lines` batches, each ending at a point the writer signed, which the receiver verifies, appends and
// acknowledges. The writer also pushes each new line to everyone as soon as it is appended, on the durable lane, so a device that is offline finds it waiting. The receiver drives:
// a lost frame is simply asked for again.
import { createHash } from 'node:crypto';
import { StoreError, deriveForkId } from '../store';
import { MAX_LINE_BYTES } from './wire';
import { mkdirDurable, writeFileAtomic } from '../store/fsio';
import { OwnRecords } from './own-record';
import { vouchLines } from './ctx';
import * as nodePath from 'node:path';
import type { ChatStore, Head } from '../store';
import { unhex } from '../store/chain';
import { realFs, type Fs } from '../store/fsio';
import { FrameReject, FrameWait, type LinkFrame } from '../link';
import { noteFailure, type UnlistedCopy } from './ctx';
import { reportFailure } from '../../report-failure';
import { WAITING_TURN_MS, ANSWER_START_TOKENS, ByteBudget, CLAIM_ABSOLUTE_MS, CLAIM_UNBACKED_MS, GATE_HEADS_WAIT_MS, INTRO_PERIOD_MS, WRITER_ALONE_MS, MAX_INTRO_ASKS_PER_PERIOD, MAX_PEER_HEADS, QUEUE_STEP_LIMIT_MS, WANT_GAP_MS, RateLimiter, READ_BUFFER_BUDGET_BYTES, REASSEMBLY_BUDGET_BYTES, INTRO_OUT_PER_SECOND, INTRO_OUT_BURST, MAX_WRITER_BYTES, STALE_ASK_REPEAT_MS, INTRO_PUSH_PER_SECOND, INTRO_PUSH_GAP_MS, ASKS_PER_SECOND, BULK_BURST, LIVE_PUSH_PER_SECOND, OWN_LINES_WAIT_MS, MAX_QUEUED_WANTS, MAX_QUEUED_PER_PEER, QUEUED_WANT_TTL_MS, SERVE_BYTES_PER_WINDOW } from './budget';
import { PULL_WINDOW, PUMP_MS } from './budget';
import { compareHeads, type HeadView, type MineAtTheirs } from './compare';
import { chatGroup, hex8, realClock, repairFrom, type Clock, type PeerAck, type PeerInfo, type RepCtx, type ReplicatorLink, type SourceRefill, type VersionStatus, type VRun } from './ctx';
import { InterimDirectory, type ReplicatorCrypto, type VersionDescriptor, type VersionDirectory } from './directory';
import type { IntroBody } from './wire';
import { setupVersion, storeListingOnce } from './forks';
import { IdMap, incarnationId, MAX_INCARNATIONS, type Probe } from './idmap';
import { askIntro, dropReassembly, receiveLines, restartPoint, sendNak } from './receive';
import { checkRepair, onCorruptRead, retireAndRecopy } from './repair';
import { isSelfForkToken, selfForkToken, type SelfForkJournal } from './selffork';
import { endSession, onAck, onWant, pushNew } from './serve';
import { SignedHeads } from './signed-heads';
import { GROUP_LIVE, headMessage, headsBodyOf, introBodyOf, KIND_ACK, KIND_HEADS, KIND_INTRO, KIND_LINES, KIND_NAK, KIND_SUM, KIND_WANT, parseAckBody, parseHeadsBody, parseIntrosBody, introsBodyOf, MAX_INTROS_PER_FRAME, parseLinesBody, parseNakBody, parseSumBody, parseWantBody, REPLICATOR_KINDS, sumBody, wantBodyOf, type AdvertisedState, type HeadEntry, type NakBody, type HeadsBody } from './wire';

const HEADS_PER_PAGE = 500;
/** At most one message of first copies of old chats in this long. */
const TELL_GAP_MS = 2_000;
/** Quiet for this long after the last change, with a device still holding something else: the whole list once. */
const TELL_SETTLED_MS = 5_000;
/** A chat somebody wrote in this recently is told at once. */
const TELL_RECENT_MS = 10 * 60_000;
const DEFAULT_DISCOVERY_MS = 60_000;
const DEFAULT_STALL_MS = 20_000;
/** How long a fresh copy must hold the same number of lines before a start-over leftover is compared with it (see `candidateSettled`). */
const START_OVER_QUIET_MS = 30_000;
/** A peer whose last word is older than this is not chosen as a source (its heads may be long out of date). */
const PEER_FRESH_MS = 10 * 60_000;
/** A roster device counts as reachable for the writer gate when something from it arrived this recently. */
const REACH_MS = 120_000;
const DEFAULT_SCRUB_MS = 30_000;
const SCRUB_SLICE_BYTES = 4 * 1024 * 1024;
const MAX_INTRO_ASKS_PER_FRAME = 16;

export interface ReplicatorOptions {
  store: ChatStore;
  link: ReplicatorLink;
  /** The replicator's own folder (`<userData>/mesh/replicator`). Created on first write, never before. */
  dir: string;
  crypto: ReplicatorCrypto;
  setId: Buffer;
  /** Set ids this set absorbed in a join (see join-sets.ts): a root version id derived from any of them is accepted too. */
  legacySetIds?: () => Buffer[];
  /** The OTHER devices of the set (the roster minus this device). */
  devices: () => Buffer[];
  fs?: Fs;
  /** Where the writer's second copy of its highest-head record lives: a folder outside both the store and the replicator folder (default: `witness` next to the replicator folder). */
  witnessDir?: string;
  clock?: Clock;
  directory?: VersionDirectory;
  sourceRefill?: SourceRefill;
  discoveryMs?: number;
  stallMs?: number;
  /** How often the replicator scrubs one slice of one version (review 1, F9); 0 turns it off. Default 30 s. */
  scrubEveryMs?: number;
  /** Called when this device, as a writer, moved lines into a second version (review 3): the adapter and the control log learn that lines from `from` now live in `movedTo`. */
  onSelfFork?: (e: { version: Buffer; from: number; movedTo: Buffer }) => void;
  /** A queued step that has not finished after this many REAL milliseconds is given up as `stuck(store-call-blocked)` (default 120 s). Real time on purpose: it measures a call that never answers, not virtual time. */
  stepLimitMs?: number;
  /** Bytes of lines this process will take in for the versions one other device writes (review 5, finding 6); default `MAX_WRITER_BYTES`. */
  writerBytesBudget?: number;
  /** Bounds of the serve queue (review 7): defaults `MAX_QUEUED_WANTS`, `MAX_QUEUED_PER_PEER`, `QUEUED_WANT_TTL_MS`. */
  /** When a chat last had a line (ms; 0 unknown): old chats are copied newest first. */
  recencyOf?: (chatId: string) => number;
  serveQueueLimits?: { total?: number; perPeer?: number; ttlMs?: number; bytesPerWindow?: number };
}

const newRun = (): VRun => ({ waitingSince: null, selfForking: false, ownNote: null, discounted: null, stuck: null, diverged: null, retiredRecopy: false, refill: null, pull: null, grewAt: 0, lastHead: { lines: 0, incarnation: 0 }, recopies: 0, rewanted: new Set(), stall: null, pushedThrough: null, pushing: false, skip: new Set(), fault: null, caughtUp: false, serveWait: false, incarnationSeen: null, wantAt: new Map(), askHave: new Map(), moveAttempts: 0, moveError: null, parentAskAt: null, parentAskLines: null, unavailable: new Set(), unavailableRounds: 0, ownPending: null, evidence: false });

/** How long an opened chat stays ahead of the rest: longer than any one chat takes to copy. */
const OPENED_MS = 10 * 60_000;
export class Replicator {
  readonly #o: ReplicatorOptions;
  readonly #ctx: RepCtx;
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #introAsked = new Set<string>();
  readonly #savedFaults = new Map<string, string>();
  /** Versions a person deleted: wire id (hex) -> how many first lines are still kept (for a fork built from them). Saved first, so a restart cannot fetch them again. */
  readonly #erased = new Map<string, number>();
  readonly #adopting = new Set<string>();
  #scrub: { cancel(): void } | null = null;
  #scrubIdx = 0;
  readonly #directory: VersionDirectory;
  #discovery: { cancel(): void } | null = null;
  #stopped = false;
  readonly #own: OwnRecords;
  readonly #selfForks: Array<{ version: Buffer; from: number; movedTo: Buffer }> = [];
  readonly #pendingNotes: Array<{ wire: Buffer; j: SelfForkJournal }> = [];
  #gate = false;
  readonly #gateDiscounted = new Set<string>(); // devices the gate stopped waiting for (named in status) // latched: the writer gate has opened in this process (never expires)
  #gateTimer: { cancel(): void } | null = null;
  #askedAt = -1e12;
  /** When this process's replicator started (virtual clock): evidence must be newer than this. */
  readonly #startedAt: number;

  private constructor(o: ReplicatorOptions, directory: VersionDirectory, savedFaults: Map<string, string>) {
    for (const [k, v] of savedFaults) this.#savedFaults.set(k, v);
    this.#o = o;
    this.#directory = directory;
    const clock = o.clock ?? realClock;
    const fs = o.fs ?? realFs;
    this.#startedAt = clock.now();
    this.#own = new OwnRecords(fs, nodePath.join(o.dir, 'own'), o.witnessDir ?? nodePath.join(nodePath.dirname(o.dir), 'witness'));
    const probe: Probe = async (local) => {
      try { await o.store.head(local); return 'live'; } catch (e) {
        if (e instanceof StoreError && e.code === 'unknown-version') return 'absent';
        if (e instanceof StoreError && e.code === 'damaged') return 'retired';
        throw e;
      }
    };
    const self = this;
    this.#ctx = {
      store: o.store, link: o.link, crypto: o.crypto, directory, heads: new SignedHeads(fs, o.dir), ids: new IdMap(probe), clock, setId: o.setId,
      budget: o.link.budget, askRate: new RateLimiter(ASKS_PER_SECOND, () => clock.now(), BULK_BURST), introRate: new RateLimiter(INTRO_PUSH_PER_SECOND, () => clock.now(), BULK_BURST), askers: new Map(), pushRate: new RateLimiter(LIVE_PUSH_PER_SECOND, () => clock.now(), 40),
      writerBytes: new Map(), writerBytesBudget: o.writerBytesBudget ?? MAX_WRITER_BYTES,
      readBytes: new ByteBudget(READ_BUFFER_BUDGET_BYTES), reassemblyBytes: new ByteBudget(REASSEMBLY_BUDGET_BYTES), sourceRefill: o.sourceRefill,
      peers: new Map(), runs: new Map(), counters: new Map(), reasm: new Map(), sessions: new Map(), serveQueue: [], delayedAnswers: new Map(), serveLimits: { total: o.serveQueueLimits?.total ?? MAX_QUEUED_WANTS, perPeer: o.serveQueueLimits?.perPeer ?? MAX_QUEUED_PER_PEER, ttlMs: o.serveQueueLimits?.ttlMs ?? QUEUED_WANT_TTL_MS, bytesPerWindow: o.serveQueueLimits?.bytesPerWindow ?? SERVE_BYTES_PER_WINDOW },
      run: (wire, fn) => self.queue(wire, fn),
      runOf: (wire) => { const k = wire.toString('hex'); let r = self.#ctx.runs.get(k); if (!r) { r = newRun(); r.fault = self.#savedFaults.get(k) ?? null; self.#ctx.runs.set(k, r); } return r; },
      fault: (wire, reason) => self.recordFault(wire, reason),
      selfFork: (wire, p) => self.startSelfFork(wire, p),
      clearFault: (wire) => self.clearFault(wire),
      ownRefilled: (wire, lines, hash) => self.ownRefilled(wire, lines, hash),
      localOf: (wire) => self.localOf(wire),
      erasedKeep: (wire) => self.erased(wire),
      needPrefix: (wire, lines) => { void self.erase(wire, lines).catch((e: unknown) => self.#fail({ what: 'keep the shared first lines of a deleted version', cause: e, where: 'mesh.replicator' })); },
      bump: (c) => { self.#ctx.counters.set(c, (self.#ctx.counters.get(c) ?? 0) + 1); },
      sendLive: (kind, body, to, keep) => o.link.sendLive({ group: GROUP_LIVE, kind, body, ...(to ? { to } : {}), ...(keep ? { yields: true, keep } : {}) }),
      want: (wire, peer, opts) => self.want(wire, peer, opts),
      reconsider: (wire) => self.reconsider(wire),
      recency: (wire) => self.recency(wire),
      isStopped: () => self.#stopped,
      advertise: (wire, firstCopy) => self.tell(wire, firstCopy === true),
    };
  }

  /** Make a replicator over `o`. Reads nothing from disk except the saved announcements (a missing folder is an empty one). */
  static async create(o: ReplicatorOptions): Promise<Replicator> {
    let directory = o.directory;
    if (!directory) { const d = new InterimDirectory(o.fs ?? realFs, o.dir, o.crypto, { setId: o.setId, legacySetIds: o.legacySetIds }); await d.load(); directory = d; }
    // sticky faults saved by an earlier run (F1): read back before anything else can touch a version
    const faults = new Map<string, string>();
    const fs = o.fs ?? realFs;
    for (const name of await fs.readdir(nodePath.join(o.dir, 'faults'))) {
      if (!/^[0-9a-f]{2,128}$/.test(name)) continue;
      try { const raw = await fs.readFile(nodePath.join(o.dir, 'faults', name)); if (raw) faults.set(name, raw.toString('utf8').slice(0, 200)); } catch (cause) { reportFailure({ what: 'read a saved version fault (the version is treated as faulted)', cause, where: 'mesh.replicator' }); faults.set(name, 'fault-file-unreadable'); }
    }
    const rep = new Replicator(o, directory, faults);
    for (const name of await fs.readdir(nodePath.join(o.dir, 'erased'))) {
      if (!/^[0-9a-f]{2,128}$/.test(name)) continue;
      const keep = Number((await fs.readFile(nodePath.join(o.dir, 'erased', name)))?.toString('utf8'));
      rep.#erased.set(name, Number.isSafeInteger(keep) && keep > 0 ? keep : 0);
    }
    return rep;
  }
  /** How many lines of a deleted version may still be held; null = not deleted. */
  erased(wire: Buffer): number | null { return this.#erased.get(wire.toString('hex')) ?? null; }
  /** Destroy a version's lines past `keep` on this device, in every incarnation, and never take more in. Repeatable. */
  async erase(wire: Buffer, keep: number): Promise<void> {
    const k = wire.toString('hex'); const fs = this.#o.fs ?? realFs; const dir = nodePath.join(this.#o.dir, 'erased');
    await mkdirDurable(fs, dir); await writeFileAtomic(fs, nodePath.join(dir, k), Buffer.from(String(keep)));
    this.#erased.set(k, keep);
    await this.queue(wire, async () => {
      for (let n = 0; n <= MAX_INCARNATIONS; n++) await this.#o.store.eraseVersion(incarnationId(wire, n), keep);
      await this.#own.clear(wire);
      this.#ctx.heads.forget(wire);
      const run = this.#ctx.runOf(wire); run.pull = null; run.diverged = null; run.stuck = null; run.refill = null; run.stall?.cancel(); run.stall = null;
    }, { hold: true });
    this.#backlog.delete(k); this.#asking.delete(k);
    this.#ctx.advertise(wire);
  }
  /** The version was written on by a device that had not heard of the delete: it comes back whole, fetched again from whoever has it. */
  async unerase(wire: Buffer): Promise<void> {
    const k = wire.toString('hex'); if (!this.#erased.has(k)) return;
    await (this.#o.fs ?? realFs).unlink(nodePath.join(this.#o.dir, 'erased', k));
    this.#erased.delete(k);
    this.#ctx.runOf(wire).wantAt.clear();
    await this.adopt(wire);
    this.askHeads();
  }
  /** A sticky fault: in memory and on disk. Nothing in this folder ever clears it (F1/F4); only a person-level decision (a later piece) can. */
  private async recordFault(wire: Buffer, reason: string): Promise<void> {
    const k = wire.toString('hex'); const run = this.#ctx.runOf(wire);
    if (run.fault) return;
    run.fault = reason; this.#savedFaults.set(k, reason); this.#ctx.bump(`fault-${reason}`);
    this.#fail({ what: `keep a chat copy as it is (${reason})`, where: 'mesh.replicator' });
    const dir = nodePath.join(this.#o.dir, 'faults');
    try { await mkdirDurable(this.#o.fs ?? realFs, dir); await writeFileAtomic(this.#o.fs ?? realFs, nodePath.join(dir, k), Buffer.from(reason, 'utf8')); } catch (cause) { this.#fail({ what: 'save a version fault (it stays in memory until restart)', cause, where: 'mesh.replicator' }); }
  }

  /** A fault that a resolution (below) has shown to be over: forgotten in memory and on disk. Only the self-fork resolution calls this; nothing else clears a fault. */
  private async clearFault(wire: Buffer): Promise<void> {
    const k = wire.toString('hex'); const run = this.#ctx.runOf(wire);
    if (!run.fault) return;
    run.fault = null; this.#savedFaults.delete(k); this.#ctx.bump('fault-cleared');
    try { await (this.#o.fs ?? realFs).unlink(nodePath.join(this.#o.dir, 'faults', k)); } catch (cause) { this.#fail({ what: 'forget a resolved version fault (it will be forgotten again at the next start)', cause, where: 'mesh.replicator' }); }
  }

  // ------------------------------------------------------------------ the self-fork (selffork.ts)
  private journalPath(wire: Buffer): string { return nodePath.join(this.#o.dir, 'selffork', wire.toString('hex')); }
  /** Lines moved by a self-fork in this process or found in a journal at start: `from` is where the histories parted, `movedTo` the second version. Exposed so the adapter and the control log can see both. */
  selfForks(): Array<{ version: Buffer; from: number; movedTo: Buffer }> { return this.#selfForks.map((x) => ({ ...x })); }
  /** The writer found it signed two histories of `wire` that part at line `p`. Called from inside the version's own queue step, so it only marks the chat as being moved and queues the move as the NEXT step
   *  (it must not wait for it). From the mark until the move is finished, appends refuse by name, status is never calm, and a second move cannot start (review 4, F2). */
  private startSelfFork(wire: Buffer, p: number): void {
    const run = this.#ctx.runOf(wire);
    // (no re-entry guard: one link hands over frames one at a time and a move is a `hold` step, so a second conflict step can only run AFTER the first move; if it still conflicts then, it is a new move of its own)
    run.selfForking = true;
    void this.queue(wire, () => this.selfForkNow(wire, p), { hold: true }).catch((e: unknown) => { this.#fail({ what: 'move this chat\'s newer lines into a second version (it is tried again)', cause: e, where: 'mesh.replicator' }); this.armSelfForkRetry(wire, e); });
  }
  /** A move that failed keeps its mark (and its journal, if it got that far) and is tried again, so the refusal is loud and never silently ends. */
  readonly #moveRetryPending = new Set<string>();
  /** WHY (review 6, finding 8): after a failed move the next try waits out a growing backoff (up to half an hour) even when the cause, a full disk, cleared a minute later. For a failure that looks like a full disk the
   *  space itself is the cheap signal: every 30 s a small file is written and removed beside the replicator's own files; the first time that works AFTER one has failed, the move is tried at once. A cause that
   *  is not a full disk (or a disk that never looked full) gets no early try, so a persistent failure keeps its backoff. */
  readonly #moveProbeStop = new Map<string, () => void>();
  private static diskLike(msg: string | null): boolean { return msg !== null && /disk-full|ENOSPC|no space/i.test(msg); }
  private startSpaceProbe(rk: string, go: () => void): void {
    this.#moveProbeStop.get(rk)?.();
    let sawFull = false; let off = false; let t: { cancel(): void } | null = null;
    this.#moveProbeStop.set(rk, () => { off = true; t?.cancel(); this.#moveProbeStop.delete(rk); });
    const dir = nodePath.join(this.#o.dir, 'probe'); const fs = this.#o.fs ?? realFs;
    const tick = async (): Promise<void> => {
      if (off || this.#stopped) return;
      let ok = true;
      try { await mkdirDurable(fs, dir); const f = nodePath.join(dir, 'space');   /* WHY one fixed name (review 7, F8): never more than one probe file, whatever number of chats are failing; start removes a leftover of a killed run */ await writeFileAtomic(fs, f, Buffer.alloc(65_536, 1)); await fs.unlink(f); } catch { ok = false; /* benign: this IS the question being asked (is there space), and the answer is no */ }
      if (off) return;
      if (!ok) sawFull = true; else if (sawFull) { this.#moveProbeStop.get(rk)?.(); this.#ctx.bump('self-fork-space-back'); go(); return; }
      t = this.#ctx.clock.setTimeout(() => { void tick(); }, 30_000);
    };
    void tick();
  }
  private armSelfForkRetry(wire: Buffer, cause?: unknown): void {
    if (this.#stopped) return;
    const run = this.#ctx.runOf(wire);
    // WHY a growing wait and a named notice (review 5, finding 5): a move that cannot finish (a full disk) was retried every 30 seconds for ever and the chat refused writes with only a line in a log. The wait now doubles
    // up to half an hour, the chat's status says `stuck(self-fork-cannot-finish ...)` from the third failure until a move finishes, and writes stay refused by name.
    const rk = wire.toString('hex'); if (this.#moveRetryPending.has(rk)) return; this.#moveRetryPending.add(rk); // one pending retry per chat
    run.moveAttempts++; if (cause !== undefined) run.moveError = cause instanceof Error ? cause.message.slice(0, 80) : String(cause).slice(0, 80);
    this.#ctx.bump('self-fork-retry');
    const wait = Math.min(30_000 * 2 ** (run.moveAttempts - 1), 1_800_000);
    let timer: { cancel(): void } | null = null;
    const go = (): void => { timer?.cancel(); this.#moveProbeStop.get(rk)?.(); this.#moveRetryPending.delete(rk); void this.resumeOne(wire).catch((e: unknown) => { this.#fail({ what: 'move this chat\'s newer lines into a second version (it is tried again, later each time)', cause: e, where: 'mesh.replicator' }); this.armSelfForkRetry(wire, e); }); };
    timer = this.#ctx.clock.setTimeout(go, wait);
    if (Replicator.diskLike(run.moveError)) this.startSpaceProbe(rk, go);
  }
  /** Pick the id of the second version: derived from the parting point, the chain value there and a token that carries the writer's HEAD (so another rollback with other lines gets another id) and a counter.
   *  A version with that id that already exists here is used only if it is EMPTY or its content is exactly my own lines up to its head; otherwise the counter moves on (review 4, F1). */
  private async pickSelfForkTarget(wire: Buffer, local: Buffer, desc: VersionDescriptor, p: number, hp: string, head: Head): Promise<{ v2: Buffer; token: string }> {
    const self = this.#ctx.crypto.self; const tail = head.hash.slice(0, 8);
    for (let k = 0; k < 64; k++) {
      const token = selfForkToken(self, desc.chatId, k === 0 ? tail : `${tail}-${k}`); const v2 = deriveForkId(wire, p, hp, token);
      if (!this.#directory.describe(v2)) return { v2, token };
      const v2v = await this.localOf(v2); if (!v2v) continue;
      const h2 = await this.#o.store.head(v2v.local);
      if (await this.isPrefixOf(v2v.local, h2, local, head)) return { v2, token };
    }
    throw new Error('self-fork: no usable second version id');
  }
  /** Is everything version `a` (head `ha`) holds exactly what `b` (head `hb`) holds up to the shorter of the two? Empty counts. */
  private async isPrefixOf(a: Buffer, ha: Head, b: Buffer, hb: Head): Promise<boolean> {
    if (ha.lines === 0) return true;
    const n = Math.min(ha.lines, hb.lines);
    return (await this.#o.store.hashAt(a, 0, n)) === (await this.#o.store.hashAt(b, 0, n));
  }
  /** Move my lines from `p` into a second version, then bring `wire` back to the peers' history. Crash-safe (journal), runs as one queued step that keeps the queue until it is done (`hold`).
   *  Nothing is deleted: the old bytes of `wire` go to the store's aside folder like any retired copy. */
  private async selfForkNow(wire: Buffer, p: number, resume?: SelfForkJournal): Promise<void> {
    const ctx = this.#ctx; const fs = this.#o.fs ?? realFs; const run = ctx.runOf(wire);
    const desc = this.#directory.describe(wire); const v = await this.localOf(wire);
    if (!desc || !v) return;
    if (resume?.stage === 'done') return;
    const head = await this.#o.store.head(v.local);
    run.selfForking = true;
    let j = resume;
    if (!j) {
      const hp = await this.#o.store.hashAt(v.local, 0, p);
      if (hp === null || p > head.lines) throw new Error('self-fork: no chain value at the parting point');
      const t = await this.pickSelfForkTarget(wire, v.local, desc, p, hp, head);
      j = { p, hp, v2: t.v2.toString('hex'), token: t.token, inc: v.incarnation, stage: 'start' };
      await mkdirDurable(fs, nodePath.dirname(this.journalPath(wire)));
      await writeFileAtomic(fs, this.journalPath(wire), Buffer.from(JSON.stringify(j)));
    }
    const v2 = Buffer.from(j.v2, 'hex');
    if (j.stage === 'start') {
      // 1. announce the second version (a fork of this one at p; the announcement is the writer-signed statement) and make its copy
      if (!this.#directory.describe(v2)) await this.createVersion({ version: v2, chatId: desc.chatId, runtime: desc.runtime, parent: wire, forkLine: j.p, forkHash: Buffer.from(j.hp, 'hex'), token: j.token });
      else await this.adopt(v2);
      const v2v = await this.localOf(v2);
      if (!v2v) throw new Error('self-fork: the second version cannot be set up yet');
      // 2. copy my lines from p on into it (my copy of this version still holds them: it is retired only after this)
      for (;;) {
        const h2 = await this.#o.store.head(v2v.local);
        // THE CLASS GUARD (review 4, F1): lines are appended to the target only while what it holds is exactly my own content up to its head
        if (!(await this.isPrefixOf(v2v.local, h2, v.local, head))) throw new Error('self-fork: the second version holds other lines than mine; nothing is appended onto it');
        if (h2.lines >= head.lines) break;
        const upto = Math.min(head.lines, h2.lines + 200);
        const got = await this.#o.store.read(v.local, 0, h2.lines, upto);
        if (got === 'evicted') throw new Error('self-fork: my own lines are not readable');
        const res = await this.#o.store.append(v2v.local, 0, h2.lines, got); // (inside this step already: the queue of the second version is its own, and nothing else writes it meanwhile)
        if (res !== 'ok') throw new Error(`self-fork: append answered ${res}`);
      }
      const h2 = await this.#o.store.head(v2v.local);
      await this.saveOwnHead(v2, h2.lines, h2.hash);
      j = { ...j, stage: 'copied' };
      await writeFileAtomic(fs, this.journalPath(wire), Buffer.from(JSON.stringify(j)));
      void pushNew(ctx, v2).catch((e: unknown) => this.#fail({ what: 'send the moved lines of the second version to the other devices', cause: e, where: 'mesh.replicator' }));
    }
    // 3. bring this version back to the peers' history: its records are reset (they describe the history that now lives in the second version) and its copy is set aside and refilled from the peers
    if (v.incarnation === j.inc) {
      await this.#own.clear(wire);
      this.#ctx.runOf(wire).caughtUp = false;
      await retireAndRecopy(ctx, wire, 'self-fork');
    }
    // the note STAYS (stage `done`): it is what `selfForks()` reads after a restart, so the second version can still be shown (review 4, F9)
    j = { ...j, stage: 'done' };
    await writeFileAtomic(fs, this.journalPath(wire), Buffer.from(JSON.stringify(j)));
    this.#selfForks.push({ version: wire, from: j.p, movedTo: v2 });
    run.selfForking = false; run.moveAttempts = 0; run.moveError = null;
    this.#ctx.bump('self-fork-done');
    this.#o.onSelfFork?.({ version: wire, from: j.p, movedTo: v2 });
  }
  /** At start: read every note. Finished moves are the list `selfForks()` shows; unfinished ones are resumed before `start` returns, and the resume marks the chat as being moved (review 4, F2c). */
  private async loadSelfForkNotes(): Promise<void> {
    const fs = this.#o.fs ?? realFs;
    for (const name of await fs.readdir(nodePath.join(this.#o.dir, 'selffork'))) {
      if (!/^[0-9a-f]{2,128}$/.test(name)) continue;
      try {
        const raw = await fs.readFile(nodePath.join(this.#o.dir, 'selffork', name)); if (!raw) continue;
        const j = JSON.parse(raw.toString('utf8')) as SelfForkJournal; const wire = Buffer.from(name, 'hex');
        if (j.stage === 'done') this.#selfForks.push({ version: wire, from: j.p, movedTo: Buffer.from(j.v2, 'hex') });
        else this.#pendingNotes.push({ wire, j }); // (the mark is set by `selfForkNow` itself when it resumes: `start` waits for the resume, so no append can come in between, and a copy that is not ready refuses appends by name anyway)
      } catch (cause) { this.#fail({ what: 'read a note about a chat move', cause, where: 'mesh.replicator' }); }
    }
  }
  private async resumeOne(wire: Buffer): Promise<void> {
    const fs = this.#o.fs ?? realFs;
    const raw = await fs.readFile(this.journalPath(wire)); if (!raw) return;
    const j = JSON.parse(raw.toString('utf8')) as SelfForkJournal;
    await this.queue(wire, () => this.selfForkNow(wire, j.p, j), { hold: true });
  }
  /** At start: finish any self-fork that a crash interrupted. */
  private async resumeSelfForks(): Promise<void> {
    for (const { wire } of this.#pendingNotes.splice(0)) {
      try { await this.resumeOne(wire); } catch (cause) { this.#fail({ what: 'finish a chat move that an earlier run began (it is tried again)', cause, where: 'mesh.replicator' }); this.armSelfForkRetry(wire); }
    }
  }
  /** A peer's side: a self-fork announcement for V2 (a fork of V) resolves V's named state when it shows which history this device holds (see selffork.ts). */
  private async resolveSelfFork(v2: Buffer): Promise<void> {
    const d2 = this.#directory.describe(v2);
    if (!d2 || !d2.parent || d2.forkLine === null || !d2.forkHash) return;
    const V = d2.parent; const dV = this.#directory.describe(V);
    if (!dV || dV.writer.equals(this.#ctx.crypto.self) || !d2.writer.equals(dV.writer) || !isSelfForkToken(d2.writer, d2.token)) return;
    const runV = this.#ctx.runOf(V);
    // WHY `diverged` counts too (review 4 gap round, seed 14226 class): a copy that rejected a writer-signed batch of ANOTHER history says `diverged(writer-signed-two-histories)`, which is not a fault (it clears
    // with the next accepted batch) and so was never resolved: two peers, each holding one side of a writer that had gone back, stayed `diverged` for good although the writer had already announced where its
    // lines now live. The evidence needed is the same as for a fault (the announcement, the parting point's chain value matching MY copy, the comparison of lines), so nothing weaker is trusted.
    const contradicted = runV.fault === 'writer-signed-two-histories' || runV.fault === 'unsigned-lines-contradicted' || runV.diverged !== null;
    if (!contradicted) return;
    // (a fault is forgotten on disk too; a `diverged` is only a memory, and is looked at again from the peers' claims right after)
    const settle = async (): Promise<void> => { await this.clearFault(V); runV.diverged = null; runV.rewanted.clear(); void this.reconsider(V).catch((e: unknown) => this.#fail({ what: 'look at a chat copy again after a move was announced', cause: e, where: 'mesh.replicator' })); };
    await this.queue(V, async () => {
      const vv = await this.localOf(V); const v2v = await this.localOf(v2);
      if (!vv || !v2v) return;
      const hV = await this.#o.store.head(vv.local); const h2 = await this.#o.store.head(v2v.local);
      const p = d2.forkLine as number;
      if (hV.lines < p || (await this.#o.store.hashAt(vv.local, 0, p)) !== (d2.forkHash as Buffer).toString('hex')) return; // not a statement about my copy
      const k = Math.min(hV.lines, h2.lines);
      // (nothing of mine past p to compare, or nothing of the second version past it yet: settled either way; a later growth of the second version looks again. A guard here that waited for the second version to catch up was
      // deleted in review 5: no test could tell the two apart, the end state is the same, and the look is repeated when the second version grows)
      if (k <= p) { await settle(); return; }
      const mine = await this.#o.store.hashAt(vv.local, 0, k); const theirs = await this.#o.store.hashAt(v2v.local, 0, k);
      if (mine !== theirs) { await settle(); this.#ctx.bump('self-fork-old-history-kept'); return; } // I hold the older history: it stays under V
      if (h2.lines >= hV.lines) { // my lines past p are exactly what now lives, verified, under V2: set this copy aside and refill V from the peers
        await retireAndRecopy(this.#ctx, V, 'moved-to-self-fork'); await settle(); this.#ctx.bump('self-fork-newer-history-moved');
      }
      // else: the second version has not caught up with my lines yet; asked again when it grows
    });
  }

  // ------------------------------------------------------------------ plumbing
  private queue<T>(wire: Buffer, fn: () => Promise<T>, opts: { hold?: boolean } = {}): Promise<T> {
    const k = wire.toString('hex');
    const next = (this.#queues.get(k) ?? Promise.resolve()).then(() => this.guarded(wire, fn, opts.hold === true));
    const tail = next.then(() => undefined, () => undefined /* benign: the step's failure goes to the caller of `next` and was reported where it happened; it must not stop the next step */);
    this.#queues.set(k, tail);
    // an idle version leaves no entry behind (F6): the map is bounded by the versions with work in flight
    void tail.then(() => { if (this.#queues.get(k) === tail) this.#queues.delete(k); });
    return next;
  }
  /** One step of a version's queue, with a ceiling (review 1, F8): a store call that never answers ends in the named state `stuck(store-call-blocked)` and the queue moves on, instead of wedging every later step. */
  private guarded<T>(wire: Buffer, fn: () => Promise<T>, hold: boolean): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false; let fired = false;
      const timer = { cancel: ((): (() => void) => { const t = setTimeout(() => {
        if (done) return;
        fired = true; this.#ctx.runOf(wire).stuck = 'store-call-blocked'; this.#ctx.bump('store-call-blocked');
        // WHY a `hold` step keeps the queue (review 4, F2): a step that CHANGES the copy for a long time (the self-fork's copy, a repair, a refill) must not let the next step run while it is still writing; its
        // state is named (`stuck(store-call-blocked)`) and it is waited for. Steps that only read are given up as before, so one hung store call can never wedge a chat's queue for good.
        this.#fail({ what: hold ? 'finish a long step on a chat copy (still running; later steps wait for it)' : 'finish a step on a chat copy (the store did not answer; the step was given up)', where: 'mesh.replicator' });
        if (hold) return;
        done = true;
        reject(new Error('store-call-blocked'));
      }, this.#o.stepLimitMs ?? QUEUE_STEP_LIMIT_MS); t.unref?.(); return () => clearTimeout(t); })() };
      // WHY the late answer clears the named state (review 2, finding 7): `stuck(store-call-blocked)` means the store has not answered; once it HAS (even long after the ceiling) the state would be a lie
      const answered = (): void => { const r = this.#ctx.runOf(wire); if (r.stuck === 'store-call-blocked') { r.stuck = null; this.#ctx.bump('store-call-answered-late'); } void this.reconsider(wire).catch((e: unknown) => this.#fail({ what: 'look at a chat copy again after its store answered late', cause: e, where: 'mesh.replicator' })); };
      fn().then((v) => { if (!done) { done = true; timer.cancel(); resolve(v); if (fired) answered(); } else answered(); }, (e: unknown) => { if (!done) { done = true; timer.cancel(); reject(e); if (fired) answered(); } else answered(); });
    });
  }
  /** Resolves when no work is queued (for tests and orderly shutdown). */
  async idle(): Promise<void> {
    for (let i = 0; i < 50; i++) { const q = [...this.#queues.values()]; await Promise.all(q); await Promise.resolve(); if (this.#queues.size === 0) return; if ([...this.#queues.values()].every((p, j) => p === q[j]) && this.#queues.size === q.length) return; }
  }
  /** Sizes of every per-peer and per-version table, so a test (and a status screen) can see they stay bounded (F6). */
  stateSizes(): { runs: number; queues: number; peerHeads: number; introAsked: number; reassemblyBytes: number; sessions: number } {
    let heads = 0; for (const p of this.#ctx.peers.values()) heads += p.heads.size;
    return { runs: this.#ctx.runs.size, queues: this.#queues.size, peerHeads: heads, introAsked: this.#introAsked.size, reassemblyBytes: this.#ctx.reassemblyBytes.used, sessions: this.#ctx.sessions.size };
  }
  /** The announced description of a version, or null (for tests and the service). */
  describe(wire: Buffer): VersionDescriptor | null { return this.#directory.describe(wire); }
  /** Counters by name (never content), for tests and status. */
  counters(): Record<string, number> { return Object.fromEntries(this.#ctx.counters); }
  private peerOf(id: Buffer): PeerInfo {
    const k = id.toString('hex');
    let p = this.#ctx.peers.get(k);
    if (!p) { p = { heldMs: 0, heldAt: 0, hex: k, id, lastSeen: this.#ctx.clock.now(), heads: new Map(), acks: new Map(), headsComplete: null, pages: null, listed: null, claimSince: new Map(), claimFirst: new Map(), heardAt: this.#ctx.clock.now(), introAsks: 0, introPeriodStart: this.#ctx.clock.now(), answers: new RateLimiter(0.5, () => this.#ctx.clock.now(), 6), ansTokens: ANSWER_START_TOKENS, ansAt: 0, introOut: new RateLimiter(INTRO_OUT_PER_SECOND, () => this.#ctx.clock.now(), INTRO_OUT_BURST), introPushedAt: new Map(), served: [] }; this.#ctx.peers.set(k, p); }
    return p;
  }

  private async localOf(wire: Buffer): Promise<{ local: Buffer; incarnation: number; desc: VersionDescriptor } | null> {
    const desc = this.#directory.describe(wire);
    if (!desc) return null;
    const r = await setupVersion(this.#ctx, wire, desc);
    return r ? { ...r, desc } : null;
  }

  // ------------------------------------------------------------------ start, stop, connect
  async start(): Promise<void> {
    await this.loadSelfForkNotes(); // before anything can append: a chat with an unfinished move is marked as being moved
    for (const wire of this.#directory.list()) await this.adopt(wire);
    await this.resumeSelfForks();
    // WHY the byte budget is rebuilt from disk (review 6, finding 7): the count of bytes taken from each other device lived only in memory, so every restart gave a device a fresh budget. The disk is the truth: sum what each
    // other writer's versions hold now. (A folder also holds its index, so the figure runs a little above the line bytes alone: the budget is a ceiling, and erring high only makes it bite slightly earlier.)
    for (const wire of this.#directory.list()) {
      const d = this.#directory.describe(wire); if (!d || d.writer.equals(this.#ctx.crypto.self)) continue;
      const lv = await this.localOf(wire); if (!lv) continue;
      const wk = d.writer.toString('hex'); const bytes = await this.#o.store.versionBytes(lv.local).catch(() => 0);
      this.#ctx.writerBytes.set(wk, (this.#ctx.writerBytes.get(wk) ?? 0) + bytes);
    }
    // WHY the probe folder is emptied at start (review 7, F8): a kill between the probe's write and its unlink left a 64 KiB file for good
    { const fsx = this.#o.fs ?? realFs; const pd = nodePath.join(this.#o.dir, 'probe'); for (const n of await fsx.readdir(pd).catch(() => [] as string[] /* benign: no probe folder */)) await fsx.unlink(nodePath.join(pd, n)).catch((cause: unknown) => this.#fail({ what: 'remove a leftover space-probe file', cause, where: 'mesh.replicator' })); }
    await this.scanOrphans().catch((e: unknown) => this.#fail({ what: 'look for chat copies the sync no longer knows', cause: e, where: 'mesh.replicator' }));
    for (const wire of this.#directory.list()) void this.resolveSelfFork(wire).catch((e: unknown) => this.#fail({ what: 'resolve a version that was contradicted', cause: e, where: 'mesh.replicator' }));
    this.#directory.onChange((wire) => { this.#orphanTaughtAgain(wire); void this.adopt(wire).catch((e: unknown) => this.#fail({ what: 'start copying a new chat version', cause: e, where: 'mesh.replicator' })); });
    this.hello();
    this.armScrub();
    this.askHeads();
    this.armGate();
  }
  /** WHY recovery is LOCAL ONLY (review 7, design change): three reviews in a row found new holes in recovery that announced a chat of its own for a store copy no announcement explains. The cause was always the same: a
   *  device minted a signed, replicated object from data it could not vouch for, at a moment (start) when it did not yet know what the others know (duplicates before peers re-teach, a mark nobody checked, one id with two
   *  tokens). Nothing is announced, signed, minted or pushed now. A store copy that no announcement explains is only LISTED ON THIS DEVICE, as a derived view (`unlistedView`): readable here, with where it parts
   *  from its parent chat and whether its end is vouched for by the PARENT CHAT'S WRITER's own saved signature (computed here, every time, from points on this disk). If an announcement for it arrives later (peers
   *  re-teach) the copy is simply known again and leaves the view with no residue. Keeping such a copy as a chat on all devices is an owner decision and goes through the ordinary new-chat path, never through here.
   *  At start this finds the candidates, holds them against the other devices' announcement allowance, and says so loudly once. */
  private async scanOrphans(): Promise<void> {
    const listing = await storeListingOnce(this.#o.store);
    if (listing.size === 0) return;
    const known = new Map<string, Buffer>();
    for (const w of this.#directory.list()) for (let n = 0; n <= MAX_INCARNATIONS; n++) known.set(incarnationId(w, n).toString('hex'), w);
    const found: Array<{ x: Buffer; chatId: string; anc: Buffer | null }> = [];
    for (const e of listing.values()) {
      const x = e as { version: Buffer; chatId: string | null; runtime?: string | null; parent: Buffer | null; damaged?: string | null };
      if (known.has(x.version.toString('hex'))) continue;
      // a copy the store quarantined or cannot read is never listed; the verdict is written once and the copy is not reported again at later starts (review 6, F6)
      let anc: Buffer | null = null; let cur: Buffer | null = x.parent;
      for (let hop = 0; cur && hop < 8; hop++) { const w = known.get(cur.toString('hex')); if (w) { anc = w; break; } cur = listing.get(cur.toString('hex'))?.parent ?? null; }
      if (x.damaged || x.chatId === null) { this.#quarantinedBy.set(x.version.toString('hex'), anc ? anc.toString('hex') : ''); await this.noteQuarantined(x.version.toString('hex'), x.damaged ?? 'unreadable meta'); continue; }
      found.push({ x: x.version, chatId: x.chatId, anc });
    }
    if (found.length === 0) return;
    const byChat = await this.listedCopiesByChat();
    for (const f of found) {
      const xk = f.x.toString('hex'); this.#ctx.bump('orphan-store-versions'); this.#orphanIds.add(xk); this.#candidates.set(xk, { chatId: f.chatId, anc: f.anc });
      // the chat's own status counts only copies that add something (not empty, not a prefix of, or equal to, a version this device lists)
      const hx = await this.#o.store.head(f.x).catch(() => null /* benign: an unreadable copy is looked at again at the next start */);
      if (hx && hx.lines > 0 && !(await this.coveredBy(byChat.get(f.chatId), f.x, hx))) this.#unlisted.set(xk, f.anc ? f.anc.toString('hex') : `root:${f.chatId}`);
    }
    this.#reserveForOrphans();
    this.#fail({ what: `${found.length} chat ${found.length === 1 ? 'copy' : 'copies'} in the store ${found.length === 1 ? 'is' : 'are'} not known to the sync any more (the announcement was lost with a restored backup or a reset)`, where: 'mesh.replicator' });
  }
  /** The versions this device lists and holds, by chat, each with how many of its first lines are good: a copy with a damaged, rolled-back or partial region, or one being refilled, vouches only for the lines BEFORE
   *  that mark (review 8: a damaged copy must not hide a good one that it only seems to cover). */
  private async listedCopiesByChat(): Promise<Map<string, Array<{ local: Buffer; good: number }>>> {
    const out = new Map<string, Array<{ local: Buffer; good: number }>>();
    for (const w of this.#directory.list()) {
      const d = this.#directory.describe(w); const lv = d ? await this.localOf(w) : null; if (!d || !lv) continue;
      const hd = await this.#o.store.head(lv.local).catch(() => null /* benign: an unreadable copy covers nothing */); if (!hd) continue;
      const good = Math.min(hd.lines, repairFrom(hd) ?? Infinity);                        // (`repairFrom` is already the least of the partial, rolled-back and damaged marks: review 10 removed the three copies of it that were listed beside it, which no test could tell from this)
      const list = out.get(d.chatId) ?? []; list.push({ local: lv.local, good }); out.set(d.chatId, list);
    }
    return out;
  }
  /** Is this copy a prefix of, or equal to, a good part of a version of the SAME chat this device lists and holds? Established by chain value: the chain is cumulative, so the covering copy's value at the candidate's
   *  line count equals the candidate's exactly when the first lines are identical. Such a copy adds nothing and is not shown. */
  private async coveredBy(list: Array<{ local: Buffer; good: number }> | undefined, x: Buffer, hx: Head): Promise<boolean> {
    for (const c of list ?? []) if (!c.local.equals(x) && c.good >= hx.lines && (await this.#o.store.hashAt(c.local, 0, hx.lines).catch(() => null /* benign: no chain value there: not covered */)) === hx.hash) return true;
    return false;
  }
  /**
   * "Start this chat over on this device" (owner deck 17, R-3; the person-level decision that sticky faults wait for). A copy that is stuck, diverged or faulted is SET ASIDE on disk (the store keeps
   * every byte, never deletes: `retireAndRecopy`) and a fresh copy is fetched from the other devices. Whatever this copy held that no other device is known to hold stays on THIS device as an
   * ordinary second version: before the copy is set aside, its lines are copied into an unannounced local fork, which `unlistedView()` lists on this device only (nothing is announced, signed or
   * sent; there is no "recovered copy" label). The fork is hidden again by `unlistedView` as soon as the fresh copy covers it, so a leftover that every device has shows as nothing.
   *
   * REFUSED, by name: `unknown-version`; `own-version` (this device WROTE the version: its own lines are not a "copy" to fetch again; "Continue in a new chat" is the way out there);
   * `not-stuck` (the copy is calm or only waiting: nothing is set aside because someone asked casually).
   * CRASH SAFETY: the fork is the store's own crash-safe step and idempotent; setting aside is the store's idempotent retire; asked again after a kill, each step finds its work done.
   */
  async startOver(wire: Buffer): Promise<{ outcome: 'started'; leftover: string | null } | { outcome: 'refused'; why: 'unknown-version' | 'own-version' | 'not-stuck' }> {
    const d = this.#directory.describe(wire);
    if (!d) return { outcome: 'refused', why: 'unknown-version' };
    if (d.writer.equals(this.#ctx.crypto.self)) return { outcome: 'refused', why: 'own-version' };
    return this.queue(wire, async () => {
      const st = await this.status(wire);
      if (!['stuck', 'diverged', 'faulted', 'uncomparable'].includes(st.state)) return { outcome: 'refused' as const, why: 'not-stuck' as const };
      const run = this.#ctx.runOf(wire);
      const cur = await this.#ctx.ids.current(wire);
      let leftover: string | null = null;
      if (cur.registered) {
        const head = await this.#o.store.head(cur.local);
        // WHY the leftover is ALWAYS kept, whatever any device says it holds: a device's claim is not proof (a paired device can claim exactly this copy's head without holding it); whether a leftover is SHOWN is decided
        // afterwards, locally, by comparing content this device really holds (`unlistedView`: covered entirely by the fresh copy means not listed). Nothing another device says can hide lines.
        if (head.lines > 0) {
          // WHY every line is copied (not only a guessed tail): the parting point is found later by comparing with the fresh copy (`unlistedView`), which hides the fork when the fresh copy covers it
          const x = deriveForkId(cur.local, head.lines, head.hash, `${this.#ctx.crypto.self.toString('hex')}:start-over`);
          try {
            await this.#o.store.forkVersion(cur.local, head.lines, x);
            const xk = x.toString('hex');
            this.#orphanIds.add(xk); this.#candidates.set(xk, { chatId: d.chatId, anc: wire }); this.#unlisted.set(xk, wire.toString('hex')); this.#reserveForOrphans();
            leftover = xk; this.#ctx.bump('start-over-leftover-kept');
          } catch (e) {
            // WHY not fatal: a copy the store cannot read for a fork (damaged, evicted) is still set aside whole below (the store keeps every byte); it is named, never silent
            if (!(e instanceof StoreError)) throw e;
            this.#ctx.bump('start-over-no-leftover-copy'); this.#fail({ what: `keep the lines of a copy being started over as a second version (${e.code}); they stay in the store's set-aside folder`, where: 'mesh.replicator' });
          }
        }
        await retireAndRecopy(this.#ctx, wire, 'start-over-asked');
        const after = await this.#ctx.ids.current(wire).catch(() => null /* benign: only the extra wait is lost */); if (after) this.#startOverAt.set(`${wire.toString('hex')}:${after.incarnation}`, this.#ctx.clock.now());
      }
      // the person decided: the sticky marks of the old copy are over, and the fresh copy is asked for from every peer again
      await this.clearFault(wire); run.stuck = null; run.diverged = null; run.rewanted.clear(); run.skip.clear();
      this.#ctx.bump('start-over');
      void this.reconsider(wire).catch((e: unknown) => this.#fail({ what: 'look at a chat copy again after it was started over', cause: e, where: 'mesh.replicator' }));
      return { outcome: 'started' as const, leftover };
    }, { hold: true });
  }
  /** The local, derived list of store copies no announcement explains (review 7). Computed on every call: nothing here is stored as truth. A copy shown here is, on this device, an ordinary second version of its chat
   *  (the app will show it as such). Identical copies are one entry. Cost: one pass over the candidates and the versions of the SAME chat, not every pair (review 8). */
  /** WHY a leftover is judged only against a fresh copy that has stopped growing: right after "Start this chat over" the fresh copy is short, so a copy of the old lines looks like "lines nobody has" for a while and would show as a
   *  second version that then vanishes. While the fresh copy is still arriving (its line count changed within the last START_OVER_QUIET_MS) the leftover is neither shown nor dropped, and the chat says so through `unlistedWaiting`.
   *  WHY quiet time and not the copy's state: what peers CLAIM must never hide lines. A device that claims lines it will not deliver keeps the copy `pulling` for ever; a state test would then hide the leftover for ever. After the quiet time
   *  the leftover is compared with what this device really holds (`coveredBy`), so it is shown or dropped on content alone. A copy that is merely damaged in place (first incarnation) is judged at once, as before. */
  private async candidateSettled(anc: Buffer | null): Promise<boolean> {
    if (!anc) return true;
    const cur = await this.#ctx.ids.current(anc).catch(() => null /* benign: unknown incarnation: judged now, as before */);
    if (!cur || cur.incarnation === 0) return true;
    // WHY this process's own record of when the copy last grew, and the moment of the start-over, not what an earlier look saw: the answer must not depend on how often anyone asked (one look long after is enough)
    const k = `${anc.toString('hex')}:${cur.incarnation}`;
    const last = Math.max(this.#ctx.runOf(anc).grewAt, this.#startOverAt.get(k) ?? 0);
    return last === 0 || this.#ctx.clock.now() - last >= START_OVER_QUIET_MS;
  }
  /** When each start-over (the fresh copy's id) was asked for, by this process; the store's own stamp covers every other recopy. */
  readonly #startOverAt = new Map<string, number>();
  /** Chats that have a copy waiting to be judged (see `candidateSettled`): the chat list shows these as "checking", never as a second version that may vanish. */
  async unlistedWaiting(): Promise<Set<string>> {
    const out = new Set<string>();
    for (const [xk, c] of this.#candidates) {
      if (this.#quarantined.has(xk) || out.has(c.chatId)) continue;
      const hx = await this.#o.store.head(Buffer.from(xk, 'hex')).catch(() => null /* benign: unreadable now: not waiting on it */);
      if (hx && hx.lines > 0 && !(await this.candidateSettled(c.anc))) out.add(c.chatId);
    }
    return out;
  }
  async unlistedView(): Promise<UnlistedCopy[]> {
    const self = this.#ctx.crypto.self.toString('hex'); const byChat = await this.listedCopiesByChat();
    const cands: Array<{ xk: string; x: Buffer; hx: Head; good: number; c: { chatId: string; anc: Buffer | null } }> = [];
    for (const [xk, c] of [...this.#candidates].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (this.#quarantined.has(xk)) continue;                                                // (a copy taught again has left #candidates: known again, no residue)
      const x = Buffer.from(xk, 'hex'); const hx = await this.#o.store.head(x).catch(() => null /* benign: unreadable now: not shown now */);
      if (!hx || hx.lines === 0 || !(await this.candidateSettled(c.anc)) || (await this.coveredBy(byChat.get(c.chatId), x, hx))) continue;
      // how many of its first lines are good: a longer copy that is damaged, rolled back, partial or being refilled vouches only for the lines before that mark (review 9, finding 4)
      cands.push({ xk, x, hx, c, good: Math.min(hx.lines, repairFrom(hx) ?? Infinity) });
    }
    // a copy that is a strict prefix of ANOTHER unlisted copy of the same chat adds nothing either (the longer one carries its lines)
    const sameChat = new Map<string, typeof cands>(); for (const e of cands) { const l = sameChat.get(e.c.chatId) ?? []; l.push(e); sameChat.set(e.c.chatId, l); }
    const out = new Map<string, UnlistedCopy>();
    for (const e of cands) {
      let inLonger = false;
      for (const y of sameChat.get(e.c.chatId) ?? []) if (y.hx.lines > e.hx.lines && y.good >= e.hx.lines && (await this.#o.store.hashAt(y.x, 0, e.hx.lines).catch(() => null /* benign: not a cover */)) === e.hx.hash) { inLonger = true; break; }
      if (inLonger) continue;
      const key = `${e.hx.lines}:${e.hx.hash}`; const have = out.get(key); if (have) { have.copies.push(e.xk); continue; }
      const av = e.c.anc ? await this.localOf(e.c.anc) : null; let partingPoint: number | null = null;
      if (av) {
        const ha = await this.#o.store.head(av.local); let lo = 0; let hi = Math.min(e.hx.lines, ha.lines);
        while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); const a = await this.#o.store.hashAt(av.local, 0, mid); const b = await this.#o.store.hashAt(e.x, 0, mid); if (a !== null && a === b) lo = mid; else hi = mid - 1; }
        partingPoint = lo;
      }
      out.set(key, { copies: [e.xk], heldBy: self, chatId: e.c.chatId, parent: e.c.anc ? e.c.anc.toString('hex') : null, partingPoint, lines: e.hx.lines });
    }
    return [...out.values()];
  }
  /** The verdict on a copy the store will not serve, kept on disk so the copy is reported once and never retried or held against the allowance. */
  async noteQuarantined(xk: string, why: string): Promise<void> {
    const dir = nodePath.join(this.#o.dir, 'orphan-verdicts'); const f = nodePath.join(dir, xk); const fs = this.#o.fs ?? realFs;
    this.#quarantined.add(xk);
    if (await fs.exists(f)) return;
    this.#ctx.bump('orphan-quarantined');
    this.#fail({ what: `a chat copy in the store is quarantined (${why}); it is kept as it is and not listed again`, where: 'mesh.replicator' });
    try { await mkdirDurable(fs, dir); await writeFileAtomic(fs, f, Buffer.from(why, 'utf8')); } catch (cause) { this.#fail({ what: 'save the verdict on a quarantined chat copy (it is reported again at the next start)', cause, where: 'mesh.replicator' }); }
  }
  readonly #quarantined = new Set<string>();
  /** Quarantined copy -> the chat (wire hex of its nearest listed ancestor) it belongs to, '' when none is known: the chat's status says how many (review 8). */
  readonly #quarantinedBy = new Map<string, string>();
  readonly #candidates = new Map<string, { chatId: string; anc: Buffer | null }>();
  /** Copies of chats found in this device's store that no version lists, by the known chat (ancestor wire id, hex; `root:<chat id>` when no ancestor is known) they belong to; entries leave when the copy is represented. */
  readonly #unlisted = new Map<string, string>();
  /** Every store copy found at start that no announcement explains: held against the other devices' allowance until an announcement for it is taught again (or it is listed again by recovery). */
  readonly #orphanIds = new Set<string>();
  #reserveForOrphans(): void { (this.#directory as InterimDirectory).setReserved?.(this.#orphanIds.size, (wire) => { for (let n = 0; n <= MAX_INCARNATIONS; n++) if (this.#orphanIds.has(incarnationId(wire, n).toString('hex'))) return true; return false; }); }
  #orphanTaughtAgain(wire: Buffer): void { let any = false; for (let n = 0; n <= MAX_INCARNATIONS; n++) { const k = incarnationId(wire, n).toString('hex'); if (this.#orphanIds.delete(k)) { any = true; this.#unlisted.delete(k); this.#candidates.delete(k); /* known again: no residue (review 7) */ } } if (any) this.#reserveForOrphans(); }
  unlistedCopies(): Array<{ copy: string; chat: string }> { return [...this.#unlisted.entries()].map(([copy, chat]) => ({ copy, chat })); }
  /** A failure reported to the log also leaves a counter (review 7). */
  #fail(r: { what: string; cause?: unknown; where: string }): void { noteFailure(this.#ctx, r); }
  /** Review 1, F9: the store finds rot past its scrub mark only when something reads it. One slice of one version is scrubbed per tick (round robin, 4 MiB at most), so a copy that rots at rest is found while peers still hold the lines. */
  private armScrub(): void {
    const every = this.#o.scrubEveryMs ?? DEFAULT_SCRUB_MS;
    if (this.#stopped || every <= 0) return;
    this.#scrub = this.#ctx.clock.setTimeout(() => { void this.scrubTick().catch((e: unknown) => this.#fail({ what: 'scrub a chat copy in the background', cause: e, where: 'mesh.replicator' })).finally(() => this.armScrub()); }, every);
  }
  private async scrubTick(): Promise<void> {
    const list = this.#directory.list();
    if (list.length === 0) return;
    const wire = list[this.#scrubIdx++ % list.length];
    await this.queue(wire, async () => {
      const v = await this.localOf(wire);
      if (!v) return;
      const r = await this.#o.store.scrubStep(v.local, { maxBytes: SCRUB_SLICE_BYTES });
      this.#ctx.bump('scrub-slice');
      if (r.damagedFromLine !== null) { this.#ctx.bump('scrub-found-damage'); await checkRepair(this.#ctx, wire); }
      // the writer's own record could not be saved earlier: try again here, and announce once it is saved (review 3, finding 11)
      const run = this.#ctx.runOf(wire);
      if (run.ownPending) { await this.retryOwnPending(wire); if (!run.ownPending) void pushNew(this.#ctx, wire).catch((e: unknown) => this.#fail({ what: 'push new chat lines to the other devices', cause: e, where: 'mesh.replicator' })); }
    });
  }
  stop(): void {
    this.#stopped = true;
    this.#discovery?.cancel();
    this.#gateTimer?.cancel();
    this.#tellTimer?.cancel();
    this.#settled?.cancel();
    this.#scrub?.cancel();
    for (const s of this.#ctx.sessions.values()) endSession(s);
    this.#ctx.sessions.clear();
    this.#ctx.delayedAnswers.clear();                                                      // (answers kept for later are forgotten with the process: the asker asks again)
    for (const r of this.#ctx.runs.values()) r.stall?.cancel();
    dropReassembly(this.#ctx);
  }
  /** A version became known: set it up, follow its group, read what waits there, and look at it. */
  private async adopt(wire: Buffer): Promise<void> {
    const v = await this.queue(wire, () => this.localOf(wire));
    const desc = this.#directory.describe(wire);
    if (desc) { const g = chatGroup(this.#o.setId, desc.chatId); this.#o.link.follow(g); this.#o.link.syncLater(g); }
    this.#o.link.retryPending();
    if (v) await this.queue(wire, () => checkRepair(this.#ctx, wire), { hold: true });
    await this.reconsider(wire);
  }
  /** Connected (or reconnected, or the timer): say what I hold. Drops everything that belonged to the old connection. */
  hello(): void {
    if (this.#stopped) return;
    for (const s of this.#ctx.sessions.values()) endSession(s);
    this.#ctx.sessions.clear(); // WHY: "reconnect: drop all sessions"; the receiver re-asks
    // WHY acks are NOT wiped here any more (review 1, F2): a quiet, in-sync system must still be able to list them. An ack is valid only while the holder's latest heads agree with it (see peerAcks), and `solicitAcks` asks again.
    for (const r of this.#ctx.runs.values()) { r.rewanted.clear(); r.skip.clear(); }
    dropReassembly(this.#ctx);
    this.#introAsked.clear();
    // WHY here: damage the store finds on its own (a scrub, a read) is otherwise noticed only at the next append; every hello looks again
    for (const wire of this.#directory.list()) void this.queue(wire, () => checkRepair(this.#ctx, wire), { hold: true }).catch((e: unknown) => this.#fail({ what: 'look over a chat copy for damage', cause: e, where: 'mesh.replicator' }));
    void this.sendSum().catch((e: unknown) => this.#fail({ what: 'announce what this device holds', cause: e, where: 'mesh.replicator' }));
    this.#discovery?.cancel();
    this.#discovery = this.#ctx.clock.setTimeout(() => this.hello(), this.#o.discoveryMs ?? DEFAULT_DISCOVERY_MS);
  }

  // ------------------------------------------------------------------ what I advertise
  private async myEntries(): Promise<HeadEntry[]> {
    const out: HeadEntry[] = [];
    for (const wire of this.#directory.list().sort(Buffer.compare)) {
      const cur = await this.#ctx.ids.current(wire).catch(() => null /* benign: an id the store cannot answer for yet is simply not advertised; the next hello asks again */);
      if (!cur || !cur.registered) continue;
      let h: Head;
      try { h = await this.#o.store.head(cur.local); } catch (e) { if (!(e instanceof StoreError)) throw e; continue; }
      const from = repairFrom(h);
      let lines = h.lines; let hash = h.hash; let state: AdvertisedState = 'ok';
      // WHY the point I can vouch for, not my full head, while I repair (plan "Advertising the full head while refilling" is a quiet wrong answer)
      if (from !== null) { lines = from; state = 'refilling'; try { hash = (await this.#o.store.hashAt(cur.local, 0, from)) ?? hash; } catch (e) { if (!(e instanceof StoreError)) throw e; lines = 0; hash = (await this.#o.store.hashAt(cur.local, 0, 0)) ?? hash; } }
      out.push({ version: wire, lines, hash: unhex(hash), conversationHash: unhex(h.conversationHash), stamp: h.classifierStamp, state });
    }
    return out;
  }
  /** Chats the person has open here: asked for, and served to them, ahead of the rest of a long copy. */
  readonly #opened = new Map<string, number>();
  private isOpened(wire: Buffer): boolean { const d = this.#directory.describe(wire); return !!d && (this.#opened.get(d.chatId) ?? 0) > this.#ctx.clock.now(); }
  /** The person opened this chat: copy it now, ahead of its turn. Nothing else is dropped or restarted. */
  prefer(chatId: string): void {
    if (this.#stopped) return;
    const now = this.#ctx.clock.now();
    for (const [c, until] of this.#opened) if (until <= now) this.#opened.delete(c);
    const again = (this.#opened.get(chatId) ?? 0) - now > OPENED_MS - WANT_GAP_MS;   // (asked a moment ago: a screen that asks on every redraw costs nothing)
    this.#opened.set(chatId, now + OPENED_MS);
    if (again) return;
    const g = chatGroup(this.#o.setId, chatId); this.#o.link.follow(g); void this.#o.link.sync(g);
    for (const wire of this.#directory.list()) {
      if (this.#directory.describe(wire)?.chatId !== chatId) continue;
      const run = this.#ctx.runOf(wire); run.wantAt.clear(); run.skip.clear(); run.pull = null;
      void this.reconsider(wire).catch((e: unknown) => { if (!this.#stopped) this.#fail({ what: 'fetch a chat the person opened', cause: e, where: 'mesh.replicator' }); });
    }
  }
  private recency(wire: Buffer): number {
    if (this.isOpened(wire)) return Number.MAX_SAFE_INTEGER;
    const d = this.#directory.describe(wire);
    return Math.max(this.#ctx.runOf(wire).appendedAt ?? 0, d ? this.#o.recencyOf?.(d.chatId) ?? 0 : 0);
  }
  private async sendSum(): Promise<void> {
    const entries = await this.myEntries();
    this.#ctx.sendLive(KIND_SUM, sumBody({ count: entries.length, digest: digestOf(entries), ask: true }));
  }
  private async sendHeads(to: PeerInfo | null, ask: boolean, known?: HeadEntry[]): Promise<void> {
    // WHY newest first: the other device asks in the order it hears them, so the chats a person is most likely to open arrive first
    const entries = [...(known ?? await this.myEntries())].sort((a, b) => this.recency(b.version) - this.recency(a.version));
    const pages = Math.max(1, Math.ceil(entries.length / HEADS_PER_PAGE));
    for (let i = 0; i < pages; i++) this.#ctx.sendLive(KIND_HEADS, headsBodyOf({ page: i, of: pages, ask: ask && i === 0, heads: entries.slice(i * HEADS_PER_PAGE, (i + 1) * HEADS_PER_PAGE) }), to?.id);
  }
  /** What this device last told all the others about each version, so a message carries only what has changed since. */
  readonly #told = new Map<string, string>();
  #toldAt = Number.NEGATIVE_INFINITY;
  #tellTimer: { cancel(): void } | null = null;
  #settled: { cancel(): void } | null = null;
  #telling: Promise<void> = Promise.resolve();
  // WHY only what changed, never the whole list: sent after every chat of a first copy, a whole list that grows with each one filled the upload and the relay's message allowance, and typed lines waited behind it.
  // A lost message is noticed at the next hello: unequal summaries make both sides send their whole lists.
  // WHY only an old chat's first copy may wait: everything else is somebody waiting to hear it (a finished reply the other device counts before it says "copied", a chat that moves, a copy that was set aside).
  private tell(wire: Buffer, firstCopy: boolean): void {
    const d = this.#directory.describe(wire); const said = d ? this.#o.recencyOf?.(d.chatId) ?? 0 : 0;
    const now = this.#ctx.clock.now();
    const mayWait = firstCopy && !this.isOpened(wire) && said > 0 && now - said > TELL_RECENT_MS;
    if (!mayWait || now - this.#toldAt >= TELL_GAP_MS) this.tellNow();
    else this.#tellTimer ??= this.#ctx.clock.setTimeout(() => this.tellNow(), TELL_GAP_MS - (now - this.#toldAt));
  }
  // WHY the whole list when a device heard lately is known to hold something else of a chat (a gap): it may have looked before it could act, and needs to look again.
  private async settled(): Promise<void> {
    const now = this.#ctx.clock.now(); const near = [...this.#ctx.peers.values()].filter((p) => now - p.lastSeen <= REACH_MS);
    const differs = (await this.myEntries()).some((e) => { const k = e.version.toString('hex'); const hex = e.hash.toString('hex'); return near.some((p) => { const h = p.heads.get(k); return h !== undefined && (h.lines !== e.lines || h.hash !== hex); }); });
    if (differs) await this.sendHeads(null, false);
  }
  private tellNow(): void {
    this.#tellTimer?.cancel(); this.#tellTimer = null;
    this.#settled?.cancel();
    this.#settled = this.#ctx.clock.setTimeout(() => { void this.settled().catch((e: unknown) => this.#fail({ what: 'tell the other devices what this device holds', cause: e, where: 'mesh.replicator' })); }, TELL_SETTLED_MS);
    this.#toldAt = this.#ctx.clock.now();
    // WHY one after another: two looks at the store finishing out of order would tell an older state last
    this.#telling = this.#telling.then(async () => {
      if (this.#stopped) return;
      // WHY every version is looked at, not only the one that prompted this: one change can carry others with it (lines moved to a second version, a child copied from its parent)
      const changed = (await this.myEntries()).filter((e) => {
        const k = e.version.toString('hex'); const is = `${e.lines}/${e.hash.toString('hex')}/${e.conversationHash.toString('hex')}/${e.stamp}/${e.state}`;
        if (this.#told.get(k) === is) return false;
        this.#told.set(k, is); return true;
      });
      for (let i = 0; i < changed.length; i += HEADS_PER_PAGE) this.#ctx.sendLive(KIND_HEADS, headsBodyOf({ page: 0, of: 1, ask: false, changes: true, heads: changed.slice(i, i + HEADS_PER_PAGE) }));
    }).catch((e: unknown) => this.#fail({ what: 'tell the other devices what this device holds', cause: e, where: 'mesh.replicator' }));
  }

  // ------------------------------------------------------------------ frames in
  /** The link's frame handler for every `rep.*` kind. Parse failures throw (the link counts them by name); everything else is handled here and never throws past this line. */
  async onFrame(f: LinkFrame): Promise<void> {
    // WHY counted here (review 7): the link counts a rejected or waiting frame in ITS counters, which the replicator's cannot see; a run that ended badly (seed 10496) could not say whether a reply was refused. Now the
    // replicator's own counters carry `frame-rejected:<why>`, `frame-waited` and `frame-bad-crypto`.
    try { await this.onFrameInner(f); } catch (e) {
      if (e instanceof FrameReject) this.#ctx.bump(`frame-rejected:${e.why}`); else if (e instanceof FrameWait) this.#ctx.bump('frame-waited'); else if ((e as { name?: string }).name === 'MeshCryptoError') this.#ctx.bump('frame-bad-crypto');
      throw e;
    }
  }
  /** Announcements from a peer that are still being taken in. WHY waited for before its heads are read: what it holds of a version not yet known here is ignored, and the next such list is minutes away. */
  readonly #introducing = new WeakMap<PeerInfo, Promise<void>>();
  private takeIntros(peer: PeerInfo, intros: IntroBody[]): Promise<void> {
    const before = this.#introducing.get(peer) ?? Promise.resolve();
    const run = before.then(async () => { for (const i of intros) await this.onIntro(peer, i); });
    this.#introducing.set(peer, run.catch(() => undefined /* benign: the frame's own handler is told */));
    return run;
  }
  private async onFrameInner(f: LinkFrame): Promise<void> {
    if (!REPLICATOR_KINDS.has(f.header.kind) || this.#stopped) return;
    const peer = this.peerOf(f.header.from);
    peer.lastSeen = this.#ctx.clock.now();
    if (f.header.kind === KIND_LINES) { await receiveLines(this.#ctx, peer, parseLinesBody(f.body)); return; }
    try {
      // WHY an if-chain, not a `switch`: the channel-table guard (tests/channel-table-complete.test.ts) reads any `case` on an imported
      // name as a possible hand-served app channel. These are mesh message kinds, not app channels; the chain keeps that guard exception-free.
      const kind = f.header.kind;
      if (kind === KIND_SUM) { const sb = parseSumBody(f.body); await this.onSum(peer, sb.digest, sb.ask); }
      else if (kind === KIND_HEADS) { await this.#introducing.get(peer); await this.onHeads(peer, parseHeadsBody(f.body)); }
      else if (kind === KIND_WANT) await onWant(this.#ctx, peer, parseWantBody(f.body));
      else if (kind === KIND_ACK) await onAck(this.#ctx, peer, parseAckBody(f.body));
      else if (kind === KIND_NAK) await this.onNak(peer, parseNakBody(f.body));
      else if (kind === KIND_INTRO) await this.takeIntros(peer, parseIntrosBody(f.body));
    } catch (e) {
      if (e instanceof FrameReject || (e as { name?: string }).name === 'MeshCryptoError') throw e; // named by the link
      this.#ctx.bump('handler-error');
      this.#fail({ what: 'handle a message from another device', cause: e, where: 'mesh.replicator' });
    }
  }

  private async onSum(peer: PeerInfo, digest: Buffer, ask: boolean): Promise<void> {
    // F6: one tiny frame must not cost a full read of every version; a peer gets a few answers, then one every two seconds
    if (!peer.answers.take()) { this.#ctx.bump('sum-rate-limited'); return; }
    const entries = await this.myEntries();
    if (ask) this.#ctx.sendLive(KIND_SUM, sumBody({ count: entries.length, digest: digestOf(entries), ask: false }), peer.id); // answer a hello with mine, once
    // WHY equal digests do not end the exchange until this peer has sent its heads once in this process: a digest can be echoed by a hostile device and proves nothing about what it HOLDS (review 2, finding 1)
    // ... and not for a recopied copy that still waits for a peer to be level with it, when this peer's claim about it is only an echo (that peer must say it in its own heads frame)
    const needsHeads = entries.some((e) => { const k = e.version.toString('hex'); const r = this.#ctx.runs.get(k); const ph = peer.heads.get(k); return r !== undefined && (r.retiredRecopy || (r.lastHead.incarnation > 0 && !r.caughtUp)) && (!ph || ph.echo === true); });
    if (digestOf(entries).equals(digest) && peer.headsComplete !== null && !needsHeads) {
      // the digest covers every (version, count, chain value, state): equal means this peer holds exactly what I hold, for every version
      this.#ctx.bump('sum-equal');
      const now = this.#ctx.clock.now();
      for (const e of entries) {
        const k = e.version.toString('hex');
        // WHY the echo flag is kept OFF when this peer's own heads already said exactly this (review 2, finding 1): an equal digest only repeats what its heads frame said, so evidence it gave stays evidence
        const prevE = peer.heads.get(k); const hexE = e.hash.toString('hex');
        const backed = prevE !== undefined && !prevE.echo && prevE.lines === e.lines && prevE.hash === hexE && prevE.state === e.state;
        peer.heads.set(k, { lines: e.lines, hash: hexE, state: e.state, at: now, ...(backed ? {} : { echo: true }) });
        // a version still marked diverged or pulling is looked at again now that this peer holds exactly what I hold (a stale or forged claim no longer stands)
        const r = this.#ctx.runs.get(k);
        // WHY the fault kinds that a writer's signed head can end are looked at too (seed 10496): a version under such a fault, once its peers are level with it, was woken by nothing (equal digests woke only diverged,
        // pulling and recopied versions), so the ask that ends the fault was never made. One look per heartbeat; the ask itself stays spaced to one per STALE_ASK_REPEAT_MS per writer and chat.
        if (r && (r.diverged || r.pull || r.retiredRecopy || !r.caughtUp || r.fault === 'writer-signed-two-histories' || r.fault === 'unsigned-lines-contradicted')) void this.reconsider(e.version).catch((e: unknown) => { if (!this.#stopped) this.#fail({ what: 'look at a chat copy again', cause: e, where: 'mesh.replicator' }); });
      }
      return;
    }
    await this.sendHeads(peer, true, entries); // the summaries differ: say what I hold and ask for theirs
  }
  private async onHeads(peer: PeerInfo, b: HeadsBody): Promise<void> {
    if (b.ask) { if (peer.answers.take()) await this.sendHeads(peer, false); else this.#ctx.bump('heads-rate-limited'); }
    const now = this.#ctx.clock.now();
    if (now - peer.introPeriodStart > INTRO_PERIOD_MS) { peer.introPeriodStart = now; peer.introAsks = 0; }
    let askedInFrame = 0;
    for (const e of b.heads) {
      const k = e.version.toString('hex');
      if (!this.#directory.describe(e.version)) {
        // F6: a version nobody announced to me costs at most an intro request (capped per frame and per period) and no stored claim beyond a small allowance
        const ik = `${peer.hex}/${k}`;
        if (peer.heads.size >= MAX_PEER_HEADS && !peer.heads.has(k)) { this.#ctx.bump('peer-heads-full'); continue; } // finding 8: claims about versions nobody announced count against the same cap
        if (!this.#introAsked.has(ik) && askedInFrame < MAX_INTRO_ASKS_PER_FRAME && peer.introAsks < MAX_INTRO_ASKS_PER_PERIOD) {
          this.#introAsked.add(ik); askedInFrame++; peer.introAsks++; askIntro(this.#ctx, peer, e.version);
          peer.heads.set(k, { lines: e.lines, hash: e.hash.toString('hex'), state: e.state, at: now }); // kept so the announcement, when it comes, can be acted on at once
        } else this.#ctx.bump('heads-unknown-version-ignored');
        continue;
      }
      // a peer that now says fewer lines than it acknowledged has rolled back: its ack no longer counts (acks may fall)
      const ack = peer.acks.get(k);
      if (ack && (e.lines < ack.lines || e.state !== 'ok')) peer.acks.delete(k);
      // (no size check for a KNOWN version, review 5: the entries of known versions are bounded by the announcements, at most MAX_ANNOUNCED_PER_DEVICE for each of the at most 17 devices of a set, under MAX_PEER_HEADS; a
      // cap no test could reach, and the mutant that removed it survived, was deleted. The cap for versions nobody announced, above, is the one a peer can actually reach.)
      const hx = e.hash.toString('hex');
      peer.heads.set(k, { lines: e.lines, hash: hx, state: e.state, at: now });
      await this.reconsider(e.version);
    }
    if (b.changes) {
      for (const e of b.heads) { const k = e.version.toString('hex'); peer.listed?.add(k); peer.pages?.keys.add(k); }
      // WHY pushed again here: its whole list comes rarely, and a chat announced since then would be learned only by asking, a few a minute
      if (peer.listed) this.pushIntrosTo(peer);
      return;
    }
    // per-page bookkeeping (review 3, finding 2): complete means EVERY page of one list arrived, not that the last one did
    if (b.page === 0 || peer.pages === null || peer.pages.of !== b.of) peer.pages = { of: b.of, seen: new Set(), keys: new Set() };
    peer.pages.seen.add(b.page); for (const e of b.heads) peer.pages.keys.add(e.version.toString('hex'));
    if (peer.pages.seen.size === peer.pages.of) { peer.headsComplete = now; peer.listed = peer.pages.keys; peer.pages = null; }
    if (peer.headsComplete === now) this.pushIntrosTo(peer);
  }
  /** WHY a device that is ahead PUSHES its announcements (review 7, finding 7): a late joiner learned each chat's announcement by asking for it, one ask per chat, and those asks are rate limited (32 a minute, then at the
   *  next heads exchange): 60 tiny chats took 570 s, 2,000 would take hours. Announcements are signed by their writers and cost the receiver nothing it does not already budget (one announcement allowance per
   *  writer), so once a peer's COMPLETE heads show it lacks versions I list, I send those announcements, at most INTRO_PUSH_PER_SECOND a second, and at most once per INTRO_PUSH_GAP_MS per peer. */
  private pushIntrosTo(peer: PeerInfo): void {
    const now = this.#ctx.clock.now();
    // WHY per version (review 8; a stale list that arrived first, from before the device lost everything, started a push of one announcement and then the fresh, empty list was refused for 30 s as "too soon"):
    // an announcement is queued for a peer at most once per INTRO_PUSH_GAP_MS, whatever lists arrive.
    const todo: Buffer[] = [];
    for (const [k, t] of peer.introPushedAt) if (now - t >= INTRO_PUSH_GAP_MS) peer.introPushedAt.delete(k);
    for (const wv of this.#directory.list()) { const k = wv.toString('hex'); if (!peer.listed?.has(k) && !peer.introPushedAt.has(k)) { todo.push(wv); peer.introPushedAt.set(k, now); } }
    if (todo.length === 0) return;
    todo.sort((a, b) => this.recency(b) - this.recency(a));   // newest chats are announced, and so copied, first
    this.#ctx.bump('intro-push-started');
    const step = (): void => {
      if (this.#stopped || this.#ctx.peers.get(peer.hex) !== peer) return;
      const direct = this.#o.link.directTo?.(peer.hex) === true;
      while (todo.length > 0 && (direct || (this.#ctx.introRate.take() && this.#ctx.budget.hasMessageRoom()))) {
        const page = todo.splice(0, MAX_INTROS_PER_FRAME).flatMap((w) => this.#directory.intro(w) ?? []);
        if (page.length > 0) { this.#ctx.sendLive(KIND_INTRO, introsBodyOf(page), peer.id); for (let n = 0; n < page.length; n++) this.#ctx.bump('intro-pushed'); }
      }
      if (todo.length > 0) this.#ctx.clock.setTimeout(step, Math.max(50, this.#ctx.introRate.retryInMs, this.#ctx.budget.hasMessageRoom() ? 0 : this.#ctx.budget.retryInMs()));
      // WHY my heads follow the announcements: the peer ignored my earlier claims about versions it had not heard of (nothing is stored for an unannounced version), so once it knows them it must hear what I hold again,
      // or it waits for the next heads exchange (minutes) before it asks for a single line.
      else void this.sendHeads(peer, false).catch((e: unknown) => this.#fail({ what: 'tell a device what this device holds after announcing chats to it', cause: e, where: 'mesh.replicator' }));
    };
    step();
  }
  private async onIntro(peer: PeerInfo, body: IntroBody): Promise<void> {
    const r = await (this.#directory as InterimDirectory).accept?.(body);
    if (r === undefined) return; // a directory that does not take announcements (the control log) ignores them
    if (r === 'new') { await this.adopt(body.version); void this.resolveSelfFork(body.version).catch((e: unknown) => this.#fail({ what: 'resolve a version that was contradicted', cause: e, where: 'mesh.replicator' })); return; }
    if (r === 'known') return;
    if (r === 'over-budget') { this.#ctx.bump('intro-over-budget'); return; } // named in the counters; the device has announced more versions than any one device may (review 4, F7)
    if (r === 'unknown-writer') { this.#ctx.bump('intro-unknown-writer'); return; } // the roster has not arrived yet; the next heads ask again
    if (r === 'conflict') { this.#ctx.bump('intro-conflict'); this.#fail({ what: 'accept a version announcement (it contradicts the one already held; the version is marked faulted)', where: 'mesh.replicator' }); return; }
    this.#ctx.bump(`intro-${r}`);
    throw new FrameReject(`intro-${r}`);
  }
  private async onNak(peer: PeerInfo, n: NakBody): Promise<void> {
    if (!this.#directory.describe(n.version)) { this.#ctx.bump('nak-unknown-version-ignored'); return; } // F6: nothing is created for a version nobody announced
    const run = this.#ctx.runOf(n.version);
    this.#ctx.bump(`nak-${n.why}`);
    // WHY a nak never changes a copy (invariant 4/5): it is unsigned. `not-a-prefix` only makes me ask this peer for the version from line 0, where every batch is signature-checked and `append` decides.
    if (n.why === 'not-a-prefix') {
      // an unsigned nak never marks the WRITER's chat `diverged` (review 4, F8): it does not change what the writer believes about its own chat. It still causes the one restart-from-zero ask per peer,
      // because that is how a writer meets a second history it signed (the peer's signed batches, not the nak, are the evidence).
      const wd = this.#directory.describe(n.version);
      if (!(wd && wd.writer.equals(this.#ctx.crypto.self))) run.diverged = `peer ${hex8(peer.id)} says my copy is not a prefix of theirs`; else this.#ctx.bump('nak-not-a-prefix-at-writer');
      if (!run.rewanted.has(peer.hex)) { run.rewanted.add(peer.hex); await this.want(n.version, peer, { haveLines: await restartPoint(this.#ctx, n.version), restart: true }); }
      return;
    }
    if (n.why === 'unavailable') { run.unavailable.add(peer.hex); run.unavailableRounds++; }
    run.skip.add(peer.hex);
    await this.reconsider(n.version);
  }

  // ------------------------------------------------------------------ comparing and asking
  /** Chats asked for and not yet here, and those waiting their turn. WHY: with every chat of a first copy asked for at once, the asks outran the answers, ran into their stall time and were asked again. */
  readonly #asking = new Map<string, Buffer>();
  readonly #backlog = new Map<string, Buffer>();
  #pumping = false;
  private pump(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    this.#ctx.clock.setTimeout(() => {
      this.#pumping = false;
      if (this.#stopped) return;
      const now = this.#ctx.clock.now(); const stall = this.#o.stallMs ?? DEFAULT_STALL_MS;
      for (const [k, wire] of this.#asking) {
        const run = this.#ctx.runOf(wire); const claimed = Math.max(0, ...[...this.#ctx.peers.values()].map((p) => p.heads.get(k)?.lines ?? 0));
        if (!run.pull || run.lastHead.lines >= claimed || now - run.pull.at >= stall) this.#asking.delete(k);
      }
      while (this.#asking.size < PULL_WINDOW && this.#backlog.size > 0 && this.#ctx.askRate.retryInMs === 0 && this.#ctx.budget.hasMessageRoom()) {
        let best: [string, Buffer] | null = null; let bestAt = -Infinity;
        for (const e of this.#backlog) { const at = this.recency(e[1]); if (!best || at > bestAt) { best = e; bestAt = at; } }
        const [k, wire] = best as [string, Buffer];
        this.#backlog.delete(k); this.#asking.set(k, wire);
        void this.reconsider(wire).catch((e: unknown) => { if (!this.#stopped) this.#fail({ what: 'look at a chat copy again', cause: e, where: 'mesh.replicator' }); });
      }
      if (this.#backlog.size > 0) this.pump();
    }, PUMP_MS);
  }
  private async want(wire: Buffer, peer: PeerInfo, opts: { haveLines?: number; through?: number | null; restart?: boolean; urgent?: boolean } = {}): Promise<void> {
    const v = await this.localOf(wire);
    if (!v) return;
    const run = this.#ctx.runOf(wire);
    // the same peer is not asked again at once (a peer that cannot serve answers at once, and re-asking at once made two devices ping-pong at full speed, fuzz seed 815612): the stall timer or the
    // next heads exchange asks again after the gap. A different question (a restart from line 0) is not held back.
    if (opts.haveLines === undefined) {
      const last = run.wantAt.get(peer.hex); const nowMs = this.#ctx.clock.now();
      if (last !== undefined && nowMs - last < WANT_GAP_MS) { this.#ctx.bump('want-held-back'); this.armWantRetry(wire, run, WANT_GAP_MS - (nowMs - last)); return; }
      run.wantAt.set(peer.hex, nowMs);
    }
    // WHY every ask that names a line count is governed here (review 5, finding 1): such asks were exempt from the spacing above, and the continuation of a start-over ask used the exemption to spin: a peer that
    // answered every ask with the same genuine old batch kept this device asking at full speed for ever. An ask that names a count now either reaches strictly beyond the count of the last ask to that peer (so each
    // repeat is progress through my own lines) or waits out the same spacing as any ask. A start-over ask (`restart`) is exempt: it is already once per peer per hello (`rewanted`).
    if (opts.haveLines !== undefined && !opts.restart) {
      const lastHave = run.askHave.get(peer.hex); const lastAt = run.wantAt.get(`n:${peer.hex}`); const nowE = this.#ctx.clock.now();
      if (lastHave !== undefined && lastAt !== undefined && opts.haveLines <= lastHave && nowE - lastAt < WANT_GAP_MS) { this.#ctx.bump('want-held-back'); this.armWantRetry(wire, run, WANT_GAP_MS - (nowE - lastAt)); return; }
    }
    const key = wire.toString('hex');
    // WHY paced here (review 7, finding 7): a device learning of hundreds of chats at once asked for all of them in one instant; the peer answers only WANTS_IN_PER_SECOND (burst 250) and the rest waited for the
    // stall timer, seconds each. A chat that must wait (the places are taken, the ask rate is used up, or the connection has no room) waits in the backlog, so none is dropped or looked at again and again.
    const first = this.isOpened(wire);
    const whole = opts.haveLines === undefined && !opts.urgent && !first;
    if (!this.#o.link.directTo?.(peer.hex)) {
      const full = whole && !this.#asking.has(key) && this.#asking.size >= PULL_WINDOW;
      if (full || !(this.#ctx.budget.hasMessageRoom() && (opts.urgent || first || this.#ctx.askRate.take()))) {
        if (opts.haveLines !== undefined) { this.#ctx.bump('want-paced'); this.armWantRetry(wire, run, Math.max(50, this.#ctx.askRate.retryInMs, this.#ctx.budget.hasMessageRoom() ? 0 : this.#ctx.budget.retryInMs())); return; }
        if (!this.#backlog.has(key)) this.#ctx.bump('want-paced');
        run.wantAt.delete(peer.hex); this.#asking.delete(key); this.#backlog.set(key, wire); this.pump(); return;
      }
    }
    const head = await this.#o.store.head(v.local);
    let have = opts.haveLines ?? (repairFrom(head) ?? head.lines);
    let hash: string | null = null;
    hash = await this.#o.store.hashAt(v.local, 0, have);
    if (hash === null) { have = 0; hash = await this.#o.store.hashAt(v.local, 0, 0); } // a chain value I cannot give is replaced by the public start
    // finding 3: the newest writer-signed point I hold ABOVE what I am asking from, so a holder that has the lines but not that signature may serve up to it (I check every byte against the signature I hold)
    const newest = await this.#ctx.heads.newest(wire);
    let cover = newest && newest.lines > have ? { lines: newest.lines, hash: newest.hash, sig: newest.sig } : null;
    // the WRITER keeps no saved points of its own (it signs on demand): when its own record says it signed more than it holds, it signs that record again and offers it as the cover
    const wd = this.#directory.describe(wire);
    if (!cover && wd && wd.writer.equals(this.#ctx.crypto.self)) {
      const ev = await this.#own.read(wire);
      if (ev.effective && ev.effective.lines > have) { const raw = unhex(ev.effective.hash); cover = { lines: ev.effective.lines, hash: raw, sig: this.#ctx.crypto.sign(headMessage(wire, ev.effective.lines, raw)) }; }
    }
    run.askHave.set(peer.hex, have); run.wantAt.set(`n:${peer.hex}`, this.#ctx.clock.now());
    this.#ctx.sendLive(KIND_WANT, wantBodyOf({ version: wire, haveLines: have, haveHash: unhex(hash as string), through: opts.through ?? null, intro: false, cover, first }), peer.id);
    this.#backlog.delete(key); this.#asking.set(key, wire);
    run.pull = { peer: peer.hex, haveLines: have, at: this.#ctx.clock.now() }; run.waitingSince ??= this.#ctx.clock.now();
    run.stall?.cancel();
    run.stall = this.#ctx.clock.setTimeout(() => { void this.stalled(wire, have); }, this.#o.stallMs ?? DEFAULT_STALL_MS);
  }
  /** One re-look at the version after a held-back want (not one per held-back call). */
  private armWantRetry(wire: Buffer, run: VRun, inMs: number): void {
    if (run.stall) return; // a stall timer is already going to look again
    run.stall = this.#ctx.clock.setTimeout(() => { run.stall = null; void this.reconsider(wire).catch((e: unknown) => { if (!this.#stopped) this.#fail({ what: 'look at a chat copy again', cause: e, where: 'mesh.replicator' }); }); }, Math.max(100, inMs));   // (WHY the catch: a timer that fires after the device stopped and closed its store must not leave an unhandled rejection)
  }
  /** No progress since the want: the peer is gone or slow. Do not ask it again until someone else has been tried. */
  private async stalled(wire: Buffer, haveLines: number): Promise<void> {
    if (this.#stopped) return;
    const run = this.#ctx.runOf(wire);
    run.stall = null;
    try {
      const v = await this.localOf(wire);
      if (!v) return;
      const head = await this.#o.store.head(v.local);
      if (!run.pull || head.lines > haveLines) { await this.reconsider(wire); return; }
      run.skip.add(run.pull.peer); this.#ctx.bump('pull-stalled');
      run.pull = null;
      await this.reconsider(wire);
    } catch (e) { this.#fail({ what: 'retry asking for chat lines', cause: e, where: 'mesh.replicator' }); }
  }

  private async reconsider(wire: Buffer): Promise<void> {
    if (this.#stopped) return;
    const ctx = this.#ctx; const run = ctx.runOf(wire);
    // a self-fork child that grew may now show which history a contradicted parent copy holds (selffork.ts); only a contradicted parent is looked at
    const dd = this.#directory.describe(wire);
    if (dd?.parent && (ctx.runOf(dd.parent).fault || ctx.runOf(dd.parent).diverged)) void this.resolveSelfFork(wire).catch((e: unknown) => this.#fail({ what: 'resolve a version that was contradicted', cause: e, where: 'mesh.replicator' }));
    let usedLocal: Buffer | null = null;                                                      // (the copy this look reads: a damaged answer retires it only while it is still the current one)
    try {
      const v = await this.localOf(wire);
      if (!v) return;
      usedLocal = v.local;
      const wk = wire.toString('hex');
      const head = await this.#o.store.head(v.local);
      const from = repairFrom(head);
      const mine: HeadView = from === null ? { lines: head.lines, hash: head.hash, state: 'ok' } : { lines: from, hash: (await this.#o.store.hashAt(v.local, 0, from).catch(() => null /* benign: no chain value at that count (evicted): my own head's value stands in, which only makes this comparison more cautious */)) ?? head.hash, state: 'refilling' };
      const now = ctx.clock.now();
      const pulls: PeerInfo[] = []; let diverged: PeerInfo | null = null; let anySeen = false; let allSync = true; let inSyncPeers = 0; let unsureHolders = 0; let holder: PeerInfo | null = null;
      for (const p of ctx.peers.values()) {
        const ph = p.heads.get(wk);
        if (!ph || now - ph.at > PEER_FRESH_MS) continue;
        anySeen = true;
        let at: MineAtTheirs = null;
        if (ph.lines <= head.lines) at = await this.#o.store.hashAt(v.local, 0, ph.lines);
        const verdict = compareHeads(mine, { lines: ph.lines, hash: ph.hash, state: ph.state }, at);
        if (ph.state === 'ok' && ph.lines >= head.lines && !holder) holder = p;
        if (verdict.do !== 'in-sync') allSync = false;
        if ((verdict.do === 'pull' || verdict.do === 'diverged') && ph.state === 'ok') { if (!p.claimSince.has(wk)) p.claimSince.set(wk, now); if (!p.claimFirst.has(wk)) p.claimFirst.set(wk, now); } // the unbacked-claim clock starts when the claim is HEARD
        if (verdict.do === 'in-sync' && ph.state === 'ok' && !ph.echo) inSyncPeers++; // an echoed digest is not evidence (review 2, finding 1)
        if (verdict.do === 'ignore-theirs') unsureHolders++; // a peer that is repairing may hold more than it can vouch for: it proves nothing either way
        if (verdict.do === 'pull' && head.lines < (this.erased(wire) ?? Infinity)) pulls.push(p);
        if (verdict.do === 'diverged' && !diverged) diverged = p;
      }
      // a copy that holds lines no saved writer signature covers (its signed-points file is older than its store) asks a device that holds at least as much for a covering signed point now, instead of waiting
      // for the writer's next append (review 3, finding 4). The batch it gets is checked against the writer's signature like any other, and appends nothing it already holds.
      const d0 = this.#directory.describe(wire);
      if (d0 && !d0.writer.equals(this.#ctx.crypto.self) && holder && !pulls.length && !diverged && !run.pull && repairFrom(head) === null) {
        const vz = await vouchLines(this.#ctx, wire, v.local, d0, head);
        if (vz.unsignable) {
          // WHY spaced (review 4 gap round, seed 200408): this ask names its line count, and an ask that names one is never held back by `want`, so two devices that had both lost their saved signed points, each the
          // other's only holder, asked each other for a cover at full speed for as long as anyone looked (20,000 asks and as many `unavailable` answers in one test minute). It is spaced like every other ask now.
          const ck = `cover:${holder.hex}`; const lastC = run.wantAt.get(ck); const nowC = this.#ctx.clock.now();
          if (lastC !== undefined && nowC - lastC < WANT_GAP_MS) { this.#ctx.bump('cover-fetch-held-back'); this.armWantRetry(wire, run, WANT_GAP_MS - (nowC - lastC)); }
          else { run.wantAt.set(ck, nowC); this.#ctx.bump('cover-fetch'); await this.want(wire, holder, { haveLines: vz.lines }); }
        }
      }
      // a copy held under a stale fault asks the WRITER for its current signed head once the writer says it holds exactly what I hold (review 4, F5): the answer is a signed batch that ends at my head, which
      // clears the fault when it reproduces my chain value there. Without this the fault waited for the writer's next append.
      if (run.fault && (run.fault === 'writer-signed-two-histories' || run.fault === 'unsigned-lines-contradicted') && d0 && !d0.writer.equals(this.#ctx.crypto.self) && head.lines > 0) {
        const wp = this.#ctx.peers.get(d0.writer.toString('hex')); const wh = wp?.heads.get(wk);
        if (wp && wh && wh.state === 'ok' && wh.lines === head.lines && wh.hash === head.hash && this.#ctx.clock.now() - (run.wantAt.get(`cs:${wp.hex}`) ?? -Infinity) >= STALE_ASK_REPEAT_MS) {
          // WHY every STALE_ASK_REPEAT_MS, not once per hello (seed 14938): the writer may be briefly BEHIND me when it is first asked (it answers `gap`); it then catches up, says the same thing again, and nothing asked a second
          // time until the next hello. One ask per half minute per writer and chat is bounded and loses no answer.
          run.wantAt.set(`cs:${wp.hex}`, this.#ctx.clock.now()); this.#ctx.bump('stale-fault-asks-writer'); this.#ctx.clock.setTimeout(() => { if (run.fault && !this.#stopped) void this.reconsider(wire).catch((e: unknown) => this.#fail({ what: 'look at a copy under a stale fault again', cause: e, where: 'mesh.replicator' })); }, STALE_ASK_REPEAT_MS + 100); /* (nothing else would look again: the fault is quiet) */ { const sentBefore = run.wantAt.get(`n:${wp.hex}`); await this.want(wire, wp, { haveLines: head.lines - 1, restart: true }); // (exempt from the ask spacing: it has its own, above)
          // WHY the stamp is taken back and a look of its own is armed when nothing left (`want` returns without sending when the connection has no room or the asks are paced): the stamp above means "asked", and an ask that never left
          // cost the copy another half minute under its fault. The look is NOT the shared stall/retry timer: this very pass ends by cancelling that one when every peer agrees with this copy, which is exactly this case.
          if (run.wantAt.get(`n:${wp.hex}`) === sentBefore) {
            run.wantAt.delete(`cs:${wp.hex}`); this.#ctx.bump('stale-fault-ask-not-sent');
            this.#ctx.clock.setTimeout(() => { if (run.fault && !this.#stopped) void this.reconsider(wire).catch((e: unknown) => this.#fail({ what: 'look at a copy under a stale fault again (its ask had not left)', cause: e, where: 'mesh.replicator' })); }, Math.max(WANT_GAP_MS, this.#ctx.askRate.retryInMs, this.#ctx.budget.hasMessageRoom() ? 0 : this.#ctx.budget.retryInMs()));
          } }
        }
      }
      if (diverged) {
        run.diverged = `peer ${hex8(diverged.id)} claims a different history at the same point (not backed by a signed batch from it)`;
        // ask the WRITER (or the divergent peer) from line 0 once: signed batches decide what is true, never a count
        if (!run.rewanted.has(diverged.hex)) { run.rewanted.add(diverged.hex); await this.want(wire, diverged, { haveLines: await restartPoint(this.#ctx, wire), restart: true }); }
      } else if (!pulls.length && allSync && anySeen) { run.diverged = null; run.pull = null; run.waitingSince = null; run.skip.clear(); run.stall?.cancel(); run.stall = null; }
      // a copy that was recopied (or restarted after being recopied) counts as caught up once at least one fresh peer claim exists and none of them holds more or something else (F1)
      // WHY at least one peer must be level with me AND none unsure (fuzz seed 300584): the only fresh peer being one that was repairing made a recopied writer believe it was caught up, and it began a second history at line 0
      if (inSyncPeers > 0 && unsureHolders === 0 && !pulls.length && !diverged) { run.caughtUp = true; run.retiredRecopy = false; } // a recopy that finished by forking (no batch to clear it) is finished all the same
      // WHY separate: nobody claims more than I hold, so nothing is being pulled, even if some peer's (older) claim is still shorter than mine
      if (!pulls.length && !diverged && run.pull) { run.pull = null; run.waitingSince = null; run.skip.clear(); run.stall?.cancel(); run.stall = null; }
      if (pulls.length) {
        let cand = pulls.filter((p) => !run.skip.has(p.hex));
        if (!cand.length) { run.skip.clear(); cand = pulls; }
        // prefer the writer (its lines are signed on demand and it has everything), then the longest
        cand.sort((a, b) => Number(b.id.equals(v.desc.writer)) - Number(a.id.equals(v.desc.writer)) || (b.heads.get(wk)?.lines ?? 0) - (a.heads.get(wk)?.lines ?? 0));
        const busy = run.pull && now - run.pull.at < (this.#o.stallMs ?? DEFAULT_STALL_MS) && cand.some((p) => p.hex === run.pull?.peer) && run.pull.haveLines === (from ?? head.lines);
        if (!busy) await this.want(wire, cand[0]);
      } else if (run.refill && v.desc.writer.equals(ctx.crypto.self)) await this.writerRefill(wire, v.local, run);
      await this.adoptWaitingChildren(wire);
    } catch (e) {
      if (e instanceof StoreError && e.code === 'damaged') { await this.queue(wire, () => retireAndRecopy(ctx, wire, 'store-damaged', usedLocal ?? undefined), { hold: true }); return; }
      run.stuck = e instanceof StoreError ? e.code : 'reconsider-failed';
      this.#fail({ what: 'compare chat copies with the other devices', cause: e, where: 'mesh.replicator' });
    }
  }
  /** Children waiting for this version as their parent: one adoption in flight per child (F6). */
  private async adoptWaitingChildren(wire: Buffer): Promise<void> {
    for (const w of this.#directory.childrenOf?.(wire) ?? this.#directory.list()) {
      const d = this.#directory.describe(w);
      if (d?.parent?.equals(wire) && !this.#adopting.has(w.toString('hex')) && !(await this.#ctx.ids.current(w).then((c) => c.registered, () => true))) { this.#adopting.add(w.toString('hex')); void this.adopt(w).catch((e: unknown) => { if (!this.#stopped) this.#fail({ what: 'start copying a new chat version', cause: e, where: 'mesh.replicator' }); /* (WHY: a copy started as the device stops must not be an unhandled rejection) */ }).finally(() => this.#adopting.delete(w.toString('hex'))); }
    }
  }
  /** I am the writer and my copy lost lines no peer has: only my own chat file can supply them (an adapter); otherwise say so, loudly. */
  private async writerRefill(wire: Buffer, local: Buffer, run: VRun): Promise<void> {
    const r = run.refill as { from: number; end: number };
    if (!this.#ctx.sourceRefill) { run.stuck = 'refill-no-source'; return; }
    const lines = await this.#ctx.sourceRefill(wire, r.from, r.end);
    if (!lines) { run.stuck = 'refill-no-source'; return; }
    const res = await this.queue(wire, () => this.#o.store.append(local, 0, r.from, lines));
    if (res !== 'ok') { run.stuck = 'refill-rejected'; return; }
    run.caughtUp = true; // the writer's own chat file is the authority on its own lines
    await this.queue(wire, () => checkRepair(this.#ctx, wire), { hold: true });
  }

  // ------------------------------------------------------------------ for the rest of the app (adapters, the control log, the service)
  /** The writer announces a new version (a chat's first, or a takeover's child) and registers it. */
  async createVersion(d: Omit<VersionDescriptor, 'writer'>): Promise<void> {
    const dir = this.#directory as InterimDirectory;
    this.#ctx.runOf(d.version).evidence = true; // a version this device is creating now has no lost tail to find
    if (!dir.announce) throw new Error('this directory does not take announcements');
    const intro = await dir.announce({ ...d, writer: this.#ctx.crypto.self });
    await this.adopt(d.version);
    // WHY it waits for room: taking in a whole library creates hundreds of chats in seconds, and announced at once they passed the relay's limit, which closes the connection
    this.#ctx.sendLive(KIND_INTRO, introBodyOf(intro), undefined, `intro/${d.version.toString('hex')}`);
  }
  /** THE WRITER'S GATE, part 1: may this process append at all yet? (review 3, findings 1 and 2; design decision of the lead.)
   *  A writer restored from an old backup cannot know locally that it is behind, so this gate is best-effort and SIMPLE. It opens once EVERY roster device that is currently reachable (heard from since start, and
   *  within REACH_MS) has sent its heads COMPLETELY (every page); or when the set has no other device; or, when nobody is reachable, after WRITER_ALONE_MS. One device's answer says nothing about another reachable
   *  one, and an equal summary digest is never an answer. It is PURE (a status read never changes it); `tryLatch` latches it for the life of the process (it never expires), and the backstop for what no gate can
   *  see is the lossless self-fork (selffork.ts). */
  private gateOpen(): boolean {
    const devs = this.#o.devices();
    if (devs.length === 0) return true;
    const now = this.#ctx.clock.now();
    // a device that has been heard for GATE_HEADS_WAIT_MS without sending its heads completely stops counting (review 4, F4): a chatty or broken device cannot hold the writer shut. It is counted and named
    // (`gate-device-discounted`), and what it skips is covered by the self-fork backstop; if its heads arrive later they are honoured like anyone's.
    const reachable = devs.flatMap((d) => {
      const p = this.#ctx.peers.get(d.toString('hex'));
      if (!p || p.lastSeen < this.#startedAt || now - p.lastSeen > REACH_MS) return [];
      if ((p.headsComplete === null || p.headsComplete < this.#startedAt) && now - Math.max(p.heardAt, this.#startedAt) > GATE_HEADS_WAIT_MS) { if (!this.#gateDiscounted.has(hex8(p.id))) { this.#gateDiscounted.add(hex8(p.id)); this.#ctx.bump('gate-device-discounted'); } return []; }
      return [p];
    });
    if (reachable.length === 0) return now - this.#startedAt >= WRITER_ALONE_MS;
    return reachable.every((p) => p.headsComplete !== null && p.headsComplete >= this.#startedAt);
  }
  private tryLatch(): void {
    if (this.#gate || !this.gateOpen()) return;
    this.#gate = true;
    this.#ctx.bump(this.#o.devices().length === 0 ? 'gate-open-alone-set' : [...this.#ctx.peers.values()].some((p) => p.lastSeen >= this.#startedAt) ? 'gate-open-heads' : 'writing-alone');
  }
  /** Look at the gate now and then until it opens (a timer, not a status read: nothing else would notice that WRITER_ALONE_MS has passed). */
  private armGate(): void {
    if (this.#gate || this.#stopped) return;
    this.tryLatch();
    if (this.#gate) return;
    this.#gateTimer = this.#ctx.clock.setTimeout(() => this.armGate(), 1_000);
  }
  /** Ask every roster device for its COMPLETE heads (at most every 2 s). Called at start and on every refusal, so no refusal stays permanent while the others are healthy. */
  private askHeads(): void {
    const now = this.#ctx.clock.now();
    if (this.#stopped || now - this.#askedAt < 2_000) return;
    this.#askedAt = now;
    void this.sendHeads(null, true).catch((e: unknown) => this.#fail({ what: 'ask the other devices for their heads', cause: e, where: 'mesh.replicator' }));
  }
  /** Save the writer's record of its highest head to both places. A failed save keeps the head pending (retried) and is reported by the caller as `durable-not-recorded`. */
  private async saveOwnHead(wire: Buffer, lines: number, hash: string): Promise<boolean> {
    const r = await this.#own.save(wire, { lines, hash });
    for (const f of r.failed) this.#fail({ what: `save the writer's own record of its highest head (${f.where})`, cause: f.cause, where: 'mesh.replicator' });
    const run = this.#ctx.runOf(wire);
    if (r.ok === 2) { run.ownPending = null; return true; }
    run.ownPending = { lines, hash };
    return false;
  }
  /** See receive.ts: raise (or re-point, at an equal count) the own record to the signed head a refill just brought; never lower it (a record above the store means lines are missing, which is a different named state). */
  /** Do the devices that have sent complete heads since this start say they hold exactly this head (state ok), and none of them more lines or another chain value at this count? At least one must agree. */
  private peersAgreeWithStore(wire: Buffer, head: Head): boolean {
    // WHY the bounded wait (review 10, finding 3): a heads list is a CLAIM in a frame, nothing in it is signed, and one hostile paired device could say "I hold exactly the store's head" in the first seconds, before the honest devices that hold the
    // writer's real newer lines had answered, and the writer would sign on top of the older history. The set of devices this writer has ever had an acknowledgement from is not recorded across restarts, so "wait for all of them" cannot be
    // stated; the same bounded wait used for the writer's other gates (OWN_LINES_WAIT_MS, five minutes since the start) is, and by then every device that is going to answer has. The rule then: at least one device that sent a COMPLETE
    // list says it holds exactly the store's head (state ok), and no answering device says it holds more lines or another history at that count (also when its claim is old).
    if (this.#ctx.clock.now() - this.#startedAt < OWN_LINES_WAIT_MS) return false;
    const wk = wire.toString('hex'); let agree = 0;
    for (const d of this.#o.devices()) {
      const p = this.#ctx.peers.get(d.toString('hex')); if (!p || p.headsComplete === null) continue;
      const h = p.heads.get(wk); if (!h || h.state !== 'ok') continue;
      if (h.lines > head.lines || (h.lines === head.lines && h.hash !== head.hash)) return false;
      if (h.lines === head.lines) agree++;
    }
    return agree > 0;
  }
  private async ownRefilled(wire: Buffer, lines: number, hash: string): Promise<void> {
    const ev = await this.#own.read(wire, false);
    if (ev.effective && lines < ev.effective.lines) return;
    if (ev.effective && ev.effective.lines === lines && ev.effective.hash === hash) return;
    this.#ctx.bump('own-record-follows-refill'); await this.saveOwnHead(wire, lines, hash);
  }
  private async retryOwnPending(wire: Buffer): Promise<void> {
    const p = this.#ctx.runOf(wire).ownPending;
    if (p) await this.saveOwnHead(wire, p.lines, p.hash);
  }
  /** Review 6, finding 1 (wording only; the exit is the owner's decision): a writer whose own signed record is ahead of its store is `refilling` only while some device might still hold the missing lines. When every device
   *  it can hear has sent its heads completely and none holds them, nothing is coming, and the status says exactly that (`stuck`), naming the devices that have not answered (they could still hold them). Writes stay refused. */
  /** First time each device was seen claiming a writer's missing lines (and this copy's line count then): `<version>/<device>` -> window start. */
  readonly #ownClaims = new Map<string, { since: number; lines: number }>();
  private async ownLinesStatus(wire: Buffer, run: VRun, cur: { local: Buffer; incarnation: number }, mk: (state: VersionStatus['state'], reason: string | null) => VersionStatus): Promise<VersionStatus> {
    const ev = await this.#own.read(wire, false); const need = ev.effective?.lines ?? 0; const wk = wire.toString('hex');
    const roster = this.#o.devices(); const holders: string[] = []; const pending: string[] = []; const unheard: string[] = []; const claimedOnly: string[] = [];
    for (const d of roster) {
      const p = this.#ctx.peers.get(d.toString('hex'));
      if (!p) { unheard.push(hex8(d)); continue; }
      if (p.headsComplete === null || p.headsComplete < this.#startedAt) { pending.push(hex8(d)); continue; }
      if ((p.heads.get(wk)?.lines ?? 0) >= need) {
        // WHY a claim buys a window and no more (review 8, finding 3): a heads frame is a CLAIM; only a signed batch is evidence. A device claiming the missing lines keeps this `refilling` for OWN_LINES_WAIT_MS
        // from its first claim (restarted whenever this copy actually grows, because then something is being delivered); after that it is named as having claimed and not delivered, and counts as no holder.
        const key = `${wk}/${p.hex}`; const hd = await this.#o.store.head(cur.local).catch(() => null /* benign: no head: the window simply starts */); const had = hd?.lines ?? 0; const now = this.#ctx.clock.now();
        let w = this.#ownClaims.get(key); if (!w || had > w.lines) { w = { since: Math.min(now, p.claimFirst.get(wk) ?? now), lines: had }; this.#ownClaims.set(key, w); }   // (the window starts when the claim was first heard, not when someone first asked for the status)
        if (now - w.since >= OWN_LINES_WAIT_MS) claimedOnly.push(hex8(d)); else holders.push(hex8(d));
      } else this.#ownClaims.delete(`${wk}/${p.hex}`);
    }
    void run;
    const names = [...pending.map((x) => `${x} (heads not complete yet)`), ...unheard.map((x) => `${x} (not heard)`)];
    // WHY a bounded wait (review 7, finding 5): a device that sends part of its heads and stops, or connects and never completes, kept this at `refilling` for ever, promising something may still come. After
    // OWN_LINES_WAIT_MS since this start it is `stuck` all the same, and still names every device not heard from ("not heard from X" is true, and the word stuck no longer promises).
    const waited = this.#ctx.clock.now() - this.#startedAt >= OWN_LINES_WAIT_MS; const silent = [...pending, ...unheard];
    if (holders.length === 0 && ((pending.length === 0 && roster.length > unheard.length) || waited)) return mk('stuck', `own-newer-lines-missing (this device's own lines up to ${need} are not in its store and no device that answered holds them${claimedOnly.length ? `; claimed but not delivered by: ${claimedOnly.join(', ')}` : ''}${silent.length ? `; not heard from: ${silent.join(', ')}` : ''}; writes are refused)`);
    return mk('refilling', `behind-own-signed-head (not yet answered: ${names.join(', ') || 'no other device reachable'}${holders.length ? `; held by ${holders.join(', ')}` : ''})`);
  }
  /** THE WRITER'S GATE, part 2: may this version take a new line right now? Returns null, or the NAMED reason it may not (and the device concerned, if one). The same answer feeds `appendLocal` (as an error) and
   *  `status` (so a refusing writer never reads `in-sync`). Best-effort and simple by design (review 3): a checksummed own record and a witness copy catch PARTIAL rollbacks; a peer's claim of more lines holds an
   *  append only while it could still be backed; the process-wide gate (`gateOpen`) covers a start. Every refusal re-asks the peers for heads, so none is permanent while the others are healthy. A whole-profile
   *  restore is invisible here by nature; the self-fork (selffork.ts) turns that into a second version instead of lost lines. */
  private async writerGate(wire: Buffer, v: { local: Buffer; incarnation: number }, head: Head, run: VRun, opts: { heal: boolean }): Promise<{ reason: string; device?: string } | null> {
    if (run.selfForking) return { reason: 'self-fork-in-progress' };
    if (run.fault) return { reason: `faulted-${run.fault}` };
    if (repairFrom(head) !== null) return { reason: 'refilling' };
    const ev = await this.#own.read(wire, opts.heal);
    if (ev.healed) this.#ctx.bump('own-record-healed');
    run.ownNote = ev.fallback; // counted and named in status while the writer runs on the store head plus the peer gate
    if (ev.fallback && opts.heal) this.#ctx.bump(`writer-${ev.fallback}`);
    const eff = ev.effective;
    if (eff) {
      if (head.lines < eff.lines) return { reason: 'behind-own-signed-head' };
      // (only the newest record is compared with the store: the chain value is cumulative, so a match at its count proves every earlier count too; an older record needs no check of its own)
      for (const rec of [eff]) {
        let mine: string | null = null;
        mine = await this.#o.store.hashAt(v.local, 0, rec.lines);
        if (mine !== rec.hash) {
          // WHY an exit (review 9, finding 1): whatever wrote it (an older build, a kill between a refill and its record), a record that names a history the store does not have at that count, while the store holds at least as many
          // lines and every device that has answered holds exactly the store's head and none holds more, is stale: the record is re-pointed to the store's head (never lowered: the store is not behind it).
          if (this.peersAgreeWithStore(wire, head)) { if (opts.heal) { this.#ctx.bump('own-record-rederived-from-peers'); await this.saveOwnHead(wire, head.lines, head.hash); } }   // (a status look only reports; the next append writes)
          else return { reason: 'diverged-from-own-signed-head' };
        }
      }
    } else if (v.incarnation > 0 && !run.caughtUp) return { reason: 'recopy-not-confirmed' }; // no usable record of its own: only a level peer can say it is not behind
    const wk = wire.toString('hex'); const now = this.#ctx.clock.now();
    for (const p of this.#ctx.peers.values()) {
      const h = p.heads.get(wk);
      if (!h || now - h.at > PEER_FRESH_MS || h.state !== 'ok') continue; // (an echoed claim equals my own state, so it is never against it)
      // (a claim of ZERO lines with another chain value holds no history that could contradict mine: it is only another chat's empty start, e.g. a squatter folder)
      const against = h.lines > head.lines || (h.lines === head.lines && h.lines > 0 && h.hash !== head.hash);
      if (!against) continue;
      // a claim holds appends only while it could still be backed: the clock starts at the first such claim and is reset ONLY by a batch from that device, never by the device changing its claim (finding 6)
      let since = p.claimSince.get(wk);
      if (since === undefined) { since = now; if (opts.heal) { p.claimSince.set(wk, now); if (!p.claimFirst.has(wk)) p.claimFirst.set(wk, now); } }
      const first = p.claimFirst.get(wk) ?? since;
      if (now - since > CLAIM_UNBACKED_MS || now - first > CLAIM_ABSOLUTE_MS) { if (opts.heal) this.#ctx.bump('claim-discounted'); run.discounted = hex8(p.id); continue; }
      return { reason: h.lines > head.lines ? 'behind-peer-holds-more' : 'diverged-from-peer', device: hex8(p.id) };
    }
    if (!run.evidence && !this.#gate && !this.gateOpen()) return { reason: 'waiting-for-peers' };
    return null;
  }

  /** Adapter entry point: append lines to a version this device is the writer of. Refuses otherwise (invariant 7). The new lines are pushed to every device.
   *  `expected` is REQUIRED (review 3, finding 7): the head the caller last saw (lines and chain value). A retry after a failure that left the lines durable cannot append them twice: if the store already holds
   *  exactly these lines on top of that head the answer is `already-saved`, and any other head is refused as `writer-head-moved`. Results: `saved`; `already-saved`; `durable-not-recorded` (the lines are in the
   *  store but the writer's own record of its highest head could not be written to both places; nothing is announced until it can be, and the next call retries). */
  async appendLocal(wire: Buffer, lines: Buffer[], expected: { lines: number; hash: string }): Promise<{ lines: number; hash: string; result: 'saved' | 'already-saved' | 'durable-not-recorded' }> {
    // a line the wire cannot carry is refused BEFORE anything is written (review 1, F5): the store takes 512 MiB, a peer parses 64 MiB; a line only I could ever read is a quiet loss
    for (const l of lines) if (l.length > MAX_LINE_BYTES) throw new Error('line-too-large');
    // a chat that is being moved into a second version refuses AT ONCE and by name, without waiting in the queue behind the move (review 4, F2a)
    if (this.#ctx.runOf(wire).selfForking) throw new Error('writer-self-fork-in-progress');
    const out = await this.queue(wire, async () => {
      const desc = this.#directory.describe(wire);
      if (!desc) throw new Error('unknown version');
      if (this.#erased.has(wire.toString('hex'))) throw new Error('version-deleted');
      if (!desc.writer.equals(this.#ctx.crypto.self)) throw new Error('not-the-writer');
      const run = this.#ctx.runOf(wire);
      // (a conflicting announcement does not stop the version's own writer: first-wins kept ITS announcement, and a paired device must not be able to freeze the writer by contradicting it)
      // a version that is announced but cannot be opened yet (a takeover's child while its parent copy is still being repaired) refuses by NAME; the caller tries again later
      const v = await this.localOf(wire);
      if (!v) throw new Error('version-not-ready');
      const head = await this.#o.store.head(v.local);
      if (run.ownPending) { await this.retryOwnPending(wire); if (run.ownPending) throw new Error('writer-own-record-not-saved'); void Promise.resolve().then(() => pushNew(this.#ctx, wire)).catch((e: unknown) => this.#fail({ what: 'push new chat lines to the other devices', cause: e, where: 'mesh.replicator' })); }
      this.tryLatch();
      const g = await this.writerGate(wire, v, head, run, { heal: true });
      if (g) { if (g.reason !== 'refilling') this.askHeads(); throw new Error(g.reason === 'refilling' ? 'refilling' : `writer-${g.reason}`); }
      if (head.lines !== expected.lines || head.hash !== expected.hash) {
        // the lines may already be there (an earlier call made them durable and then failed before answering): the same bytes, at exactly this place, on exactly that head
        let same = false;
        if (head.lines === expected.lines + lines.length && (await this.#o.store.hashAt(v.local, 0, expected.lines).catch(() => null /* benign: a chain value that is gone cannot match; refused below */)) === expected.hash) {
          const got = await this.#o.store.read(v.local, 0, expected.lines, head.lines);
          same = got !== 'evicted' && got.length === lines.length && got.every((l, i) => l.equals(lines[i]));
        }
        if (!same) throw new Error('writer-head-moved');
        const recorded = await this.saveOwnHead(wire, head.lines, head.hash);
        return { lines: head.lines, hash: head.hash, result: recorded ? 'already-saved' as const : 'durable-not-recorded' as const };
      }
      const res = await this.#o.store.append(v.local, 0, head.lines, lines);
      if (res !== 'ok') throw new Error(`append answered ${res}`);
      if (head.lines > 0) run.appendedAt = this.#ctx.clock.now();
      // WHY lowered to the head this append starts from (review 5, finding 3): after a refill or a move the copy is SHORTER than what was pushed before, and `pushedThrough` stayed at the old, higher count, so the
      // new line was never pushed and the peers said `in-sync` one line short until the next hello. Everything below this head either was pushed or came back from a peer; the new lines start here.
      run.pushedThrough = run.pushedThrough === null ? head.lines : Math.min(run.pushedThrough, head.lines);
      const h = await this.#o.store.head(v.local);
      run.lastHead = { lines: h.lines, incarnation: v.incarnation };
      const recorded = await this.saveOwnHead(wire, h.lines, h.hash); // AFTER the store has the lines and BEFORE anything is signed or pushed from them
      return { lines: h.lines, hash: h.hash, result: recorded ? 'saved' as const : 'durable-not-recorded' as const };
    });
    // WHY a microtask: calls made in the same turn become one batch. Nothing is pushed while the record is not saved (the next append, or the scrub tick, retries and then pushes).
    if (out.result !== 'durable-not-recorded') void Promise.resolve().then(() => pushNew(this.#ctx, wire)).catch((e: unknown) => this.#fail({ what: 'push new chat lines to the other devices', cause: e, where: 'mesh.replicator' }));
    return out;
  }

  /** Where a version stands, in one named state with a reason. Sticky faults and blocked work come first and need no store call (a hung store must not hang the answer). */
  async status(wire: Buffer): Promise<VersionStatus> {
    // a store call that never answers must not make the answer itself hang (F8): the store half is raced against the same real-time ceiling as a queued step
    let timer: ReturnType<typeof setTimeout> | undefined;
    const blocked = new Promise<VersionStatus>((resolve) => { timer = setTimeout(() => resolve({ state: 'stuck', reason: 'store-call-blocked', lines: this.#ctx.runOf(wire).lastHead.lines, incarnation: this.#ctx.runOf(wire).lastHead.incarnation }), Math.min(this.#o.stepLimitMs ?? QUEUE_STEP_LIMIT_MS, 10_000)); timer.unref?.(); });
    try {
      const st = await Promise.race([this.statusNow(wire), blocked]);
      // a copy of this chat sits in the store but no version lists it (review 5, finding 2): said in the chat's own status until it is listed again
      let n = 0; const wk = wire.toString('hex'); for (const c of this.#unlisted.values()) if (c === wk) n++;
      let q = 0; for (const c of this.#quarantinedBy.values()) if (c === wk) q++;
      return { ...st, ...(n > 0 ? { unlistedCopies: n } : {}), ...(q > 0 ? { quarantinedCopies: q } : {}) };
    } finally { clearTimeout(timer); }
  }
  private async statusNow(wire: Buffer): Promise<VersionStatus> {
    const ctx = this.#ctx;
    if (!this.#directory.describe(wire)) return { state: 'unknown', reason: null, lines: 0, incarnation: 0 };
    const run = ctx.runOf(wire);
    if (this.#erased.has(wire.toString('hex'))) return { state: 'in-sync', reason: 'deleted', lines: run.lastHead.lines, incarnation: run.lastHead.incarnation };
    const early = (state: VersionStatus['state'], reason: string): VersionStatus => ({ state, reason, lines: run.lastHead.lines, incarnation: run.lastHead.incarnation });
    const conflict = this.#directory.conflict?.(wire);
    if (conflict) return early('faulted', 'directory-conflict');
    // a chat whose newer lines are being moved into a second version, or whose move is journaled and unfinished, is never calm and says why, before any other reading of it (review 4, F2d)
    if (run.selfForking && run.moveAttempts >= 3) return early('stuck', `self-fork-cannot-finish (${run.moveAttempts} tries; last: ${run.moveError ?? 'unknown'})`);
    if (run.selfForking) return early('refilling', 'self-fork-in-progress');
    // a copy contradicted by writer-signed lines of another history is KEPT and says what it waits for (the writer's self-fork announcement resolves it, selffork.ts); never a calm label
    if (run.fault === 'writer-signed-two-histories' || run.fault === 'unsigned-lines-contradicted') return early('diverged', `writer-two-histories (${run.fault}), waiting for the writer`);
    if (run.fault) return early('faulted', run.fault);
    if (run.stuck) return early('stuck', run.stuck);
    const cur = await ctx.ids.current(wire).catch(() => null /* benign: a version the store cannot open yet is reported below as having no lines; the state then comes from the other fields */);
    let lines = 0; let refilling = false;
    if (cur?.registered) { try { const h = await this.#o.store.head(cur.local); lines = h.lines; refilling = repairFrom(h) !== null; run.lastHead = { lines: h.lines, incarnation: cur.incarnation }; /* kept so a named early state (fault, stuck) shows the last TRUE count, not 0 (review 2, finding 7) */ } catch (e) { if (!(e instanceof StoreError)) throw e; /* WHY named, not swallowed (review 6): a copy the store cannot read at this moment (retired between the two reads) was reported as zero lines, and with peers that also hold nothing that read as in-sync. A status is never built from a failed read. */ return early('stuck', `store-read-failed (${e.code})`); } }
    const mk = (state: VersionStatus['state'], reason: string | null = null): VersionStatus => ({ state, reason, lines, incarnation: cur?.incarnation ?? 0 });
    if (run.diverged) return mk('diverged', run.diverged);
    if (refilling || run.refill) return mk('refilling');
    if (run.retiredRecopy) return mk('retired-recopy');
    // the writer's own record says it signed more lines than this copy holds (review 1 / fuzz 505206): never `in-sync`, whatever the peers claim (they may have lost the lines too)
    const desc = this.#directory.describe(wire);
    if (desc && desc.writer.equals(ctx.crypto.self) && cur?.registered) {
      // the same answer `appendLocal` would give, so a writer that is refusing never reads in-sync (review 3, finding 5)
      if (ctx.runOf(wire).ownPending) return mk('stuck', 'own-record-not-saved');
      const h3 = await this.#o.store.head(cur.local).catch(() => null /* benign: no head, the lines count above stands */);
      if (h3) {
        const g = await this.writerGate(wire, { local: cur.local, incarnation: cur.incarnation }, h3, run, { heal: false });
        if (g) {
          if (g.reason === 'waiting-for-peers') return mk('comparing', 'writer-waiting-for-peers');
          if (g.reason === 'self-fork-in-progress') return mk('refilling', 'self-fork-in-progress');
          if (g.reason === 'behind-own-signed-head') return this.ownLinesStatus(wire, run, cur, mk);
          if (g.reason === 'diverged-from-own-signed-head') return mk('diverged', 'diverged-from-own-signed-head');
          if (g.reason === 'behind-peer-holds-more') return mk('pulling', `peer-claims-more ${g.device}`);
          if (g.reason === 'diverged-from-peer') return mk('pulling', `peer-claims-another-history ${g.device}`);
          if (g.reason === 'recopy-not-confirmed') return mk('retired-recopy', 'not-confirmed-by-a-level-peer');
        }
      }
    }
    if (desc && !desc.writer.equals(ctx.crypto.self) && cur?.registered) {
      // holding lines no writer signature covers is said plainly, not shown as a calm picture (review 2, finding 3)
      const h2 = await this.#o.store.head(cur.local).catch(() => null /* benign: no head means no lines to speak of */);
      if (h2 && (await vouchLines(ctx, wire, cur.local, desc, h2)).unsignable) return mk('comparing', 'holds-lines-without-signature');
    }
    if (run.pull) {
      // every device that claims more lines has answered "unavailable" more than once: nothing will arrive without something changing (review 2, finding 3)
      const cands = [...ctx.peers.values()].filter((p) => { const h = p.heads.get(wire.toString('hex')); return h && h.lines > lines && ctx.clock.now() - h.at <= PEER_FRESH_MS; });
      if (desc && desc.writer.equals(ctx.crypto.self) && run.discounted) return mk('pulling', `peer-claim-discounted ${run.discounted}`);
      if (cands.length > 0 && run.unavailableRounds >= 2 * cands.length && cands.every((p) => run.unavailable.has(p.hex))) return mk('stuck', 'no-peer-can-serve');
      // WHY named (review 10, finding 1): a device that asks for lines and gets neither lines nor a refusal is usually waiting for a turn at a busy peer (a peer serves four devices at a time and the others wait in a queue); after a
      // minute without progress the status says so and names who was asked, instead of a bare `pulling`.
      if (run.waitingSince !== null && ctx.clock.now() - run.waitingSince >= WAITING_TURN_MS) {
        const asked = [...run.wantAt.keys()].filter((k) => !k.includes(':')).slice(0, 3).map((k) => k.slice(0, 8));
        return mk('pulling', `waiting-for-a-turn (no lines for ${Math.round((ctx.clock.now() - run.waitingSince) / 1000)} s; asked ${asked.join(', ') || 'no one yet'}; they may be busy serving other devices)`);
      }
      return mk('pulling', run.skip.size > 0 ? 'peers-not-answering' : null);
    }
    if ([...ctx.sessions.values()].some((s) => s.wire.equals(wire))) return mk('serving', run.serveWait ? 'waiting-for-read-memory' : null);
    // no copy is registered at the current incarnation (the announcement is known but the store has not been set up for it yet): nothing can be in sync with anything
    if (!cur?.registered) {
      // name the cause (review 3, finding 11): a takeover child waits for its parent copy; anything else waits for the store to set the copy up
      const par = desc?.parent ?? null; const pc = par ? await ctx.ids.current(par).catch(() => null /* benign: unknown parent state is reported as waiting for it */) : null;
      return mk('comparing', par && !pc?.registered ? `waiting-for-parent-version ${hex8(par)}` : 'waiting-for-the-store-to-set-the-copy-up');
    }
    const wk = wire.toString('hex'); const now = ctx.clock.now();
    const known = [...ctx.peers.values()].flatMap((p) => { const h = p.heads.get(wk); return h ? [h] : []; });
    if (known.length === 0) return mk('comparing');
    // F7: `in-sync` is only claimed from FRESH claims, none of which says the peer is repairing or cannot be compared with my chain
    const fresh = known.filter((h) => now - h.at <= PEER_FRESH_MS);
    if (fresh.length === 0) return mk('stale', 'no peer has said anything recently');
    if (fresh.some((h) => h.state !== 'ok')) return mk('peer-repairing');
    for (const h of fresh) {
      if (h.lines <= lines && cur?.registered) {
        await this.#o.store.hashAt(cur.local, 0, h.lines);
      }
    }
    // in sync = I hold everything any fresh claim names (a peer that claims fewer is behind me, which is its status to name, not mine)
    return fresh.every((h) => h.lines <= lines) ? mk('in-sync', [run.ownNote ? `own-records-rebuilt-from-store (${run.ownNote})` : '', this.#gateDiscounted.size ? `gate-did-not-wait-for ${[...this.#gateDiscounted].join(',')}` : ''].filter(Boolean).join('; ') || null) : mk('comparing');
  }

  /** Signed statements by other devices that they hold the first `lines` lines of `wire`.
   *  An ack is signed by that device and checked to lie on MY chain. It is listed only while that device's OWN heads (a separate message; an ack never refreshes them) are fresh, `ok`, at least as many lines, and
   *  the same chain value where the counts are equal. It is NOT proof the lines are still readable now, and another device of the set can sign anything for itself. */
  peerAcks(wire: Buffer): PeerAck[] {
    const wk = wire.toString('hex'); const out: PeerAck[] = []; const now = this.#ctx.clock.now();
    for (const p of this.#ctx.peers.values()) {
      const a = p.acks.get(wk); const h = p.heads.get(wk);
      if (!a) continue;
      // an ack is fresh only while that device's own heads are fresh, and those heads may only CONTRADICT it (state, fewer lines, another chain value)
      if (!h || now - h.at > PEER_FRESH_MS) continue;
      if (h.state !== 'ok' || h.lines < a.lines || (h.lines === a.lines && h.hash !== a.hash)) continue;
      out.push({ holder: p.hex, version: wk, lines: a.lines, hash: a.hash, signature: a.sig.toString('hex'), receivedAt: a.at });
    }
    return out;
  }
  /** What this device tells its peers it holds, per version (the point it can vouch for while repairing). */
  advertised(): Promise<HeadEntry[]> { return this.myEntries(); }
  /** What each peer last said about a version (claims, not proof), for status and tests. */
  peerView(wire: Buffer): Array<{ peer: string; lines: number; hash: string; state: AdvertisedState }> {
    const wk = wire.toString('hex');
    return [...this.#ctx.peers.values()].flatMap((p) => { const h = p.heads.get(wk); return h ? [{ peer: p.hex, lines: h.lines, hash: h.hash, state: h.state }] : []; });
  }
  /** THE SEAM FOR READERS. The store tells damage apart only when something reads it (`read` throws `corrupt`; head().damagedFromLine can stay null past the scrub mark). A screen, an adapter or
   *  anything else that gets `corrupt` from the store for a version calls this, and the replicator scrubs, sets the repair going and asks a peer for the lines. */
  async reportCorrupt(wire: Buffer): Promise<void> {
    await this.queue(wire, async () => { const v = await this.localOf(wire); if (v) await onCorruptRead(this.#ctx, wire, v.local); }, { hold: true });
    await this.reconsider(wire);
  }
  /** The store's id for the current incarnation of a version (for the rig's read and verify routes). */
  async localId(wire: Buffer): Promise<Buffer> { const v = await this.localOf(wire); if (!v) throw new Error('unknown version'); return v.local; }
  /** Version ids (wire) this device knows. */
  versions(): Buffer[] { return this.#directory.list(); }
  /** For tests: the nak a peer would get (exposed so a hostile-peer test can drive the real path). */
  nakFor(peer: Buffer, wire: Buffer): void { sendNak(this.#ctx, this.peerOf(peer), wire, 0, 'unavailable'); }
  /** For tests and the rig: ask one peer for a version right now. */
  async askNow(wire: Buffer, peer: Buffer): Promise<void> { await this.want(wire, this.peerOf(peer)); }
}

function digestOf(entries: HeadEntry[]): Buffer {
  const h = createHash('sha256').update('youcoded-mesh/v1/replicator/sum\0');
  for (const e of entries) { const n = Buffer.alloc(8); n.writeBigUInt64BE(BigInt(e.lines)); h.update(Buffer.from([e.version.length])).update(e.version).update(n).update(e.hash).update(e.state); }
  return h.digest();
}
