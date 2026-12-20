// The storage policy (design 2.2 "How much each device holds", engineering 5.8): one setting per device, "keep everything" or "keep recent chats and fetch the rest on opening".
//
// WHAT "LETTING GO" IS: on a "recent" device, a chat nobody used for 30 days has its BODIES dropped from this device's store (the store keeps the chain values, the control log keeps the title, host
// and notices, so the chat stays listed). Opening it asks the other devices for the lines again; they come back byte for byte or the chat says by name that nobody reachable holds them.
//
// WHAT "USED" MEANS (the one clock): a chat was used at the NEWEST of three times, all stored as plain millisecond stamps on the device that notes them:
//   1. the host's `summary` entry in the control log (`lastLineAt`), the same entry on every device;
//   2. when the newest line of the chat ARRIVED on this device (the store's `lastAppendMs`, never a file's modified time and never a time written inside a line);
//   3. when a person last OPENED the chat on this device (`openChat`).
//
// THE CLOCK GUARD (design 5.2, "two agreeing time sources"): nothing is let go unless (a) this device's clock has not jumped (more than a day forward or an hour back between two looks, and then not
// until it has run normally for an hour) and (b) at least one other device's clock, as it said in its fresh answer to this sweep, agrees with this one within an hour. A clock that looks wrong makes the
// sweep refuse by name. NOT built: the design's third part, a count of days the app actually ran.
//
// THE PROOF OF A HOLDER (storage review F1, F2): a body goes only when an ANCHOR (a "keep everything" device or a keeper) proves it holds readable copies, with three answers that each echo a fresh random
// number (nonce) this sweep made and each come from a current member:
//   1. its "I am an anchor right now" answer to this sweep's ask;
//   2. its signed ack to this sweep's solicit (the round is echoed), which it gives only after re-reading all the bytes of that chat against its chain (replicator/receive.ts sendAck; a damaged copy answers 0 lines);
//   3. the SHA-256 of a RANDOM range of lines of the chat, mixed with a nonce, which equals the same hash over this device's own copy.
// An old or replayed answer carries an old nonce or round and counts for nothing, whenever it arrives.
//
// THE SAFETY RULES (each is a line of `mayLetGo`, each has a test that fails without it): never the only known copy; never a chat this device hosts or wrote; never lines nobody acknowledged; never while the chat is
// open, held by a takeover, still catching up, or written in the last minutes; never on "keep everything" or a keeper; never a chat too big to fetch back in bounded memory. The facts are looked at AGAIN
// inside the chat's queued step, including "hosted here" at that moment (F3).
import path from 'node:path';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { ChatStore, EvictionProof } from './store';
import type { Replicator } from './replicator';
import type { LinkFrame } from './link';
import { asBytes, asMap, asUint, onlyKeys, type CborValue } from './crypto/cbor';
import { guard } from './crypto/errors';
import { ensureDir, readFileIfExists, writeFileDurable } from './fs-durable';
import { reportFailure } from '../report-failure';

export type StorageMode = 'everything' | 'recent';
/** "Recent" is the last 30 days (design 2.2). */
export const RECENT_MS = 30 * 24 * 3600 * 1000;
/** A chat that took a line in the last few minutes is being written or caught up: never let go. */
export const QUIET_MS = 10 * 60 * 1000;
/** The most a fetch holds in memory: a chat bigger than this is never let go (and a fetch of one refuses by name). */
export const MAX_FETCH_BYTES = 256 * 1024 * 1024;
/** How many lines one range proof reads at most (what a device is asked to hash for another). */
const PROOF_LINES = 64;
export const GROUP_STORAGE = 'store.mode';
const KIND_STORAGE_MODE = 'storage.mode';
const KIND_STORAGE_PROOF = 'storage.proof';
const HOUR = 3600 * 1000; const DAY = 24 * HOUR;
const CLOCK_TICK_FORWARD_MS = DAY;
const CLOCK_TICK_BACK_MS = HOUR;
export const CLOCK_SETTLE_MS = HOUR;
export const CLOCK_PEER_TOLERANCE_MS = HOUR;

/** Computers and a super-host start on "keep everything", phones on "recent" (the owner's decision, design 2.2). */
export const defaultMode = (platform: string): StorageMode => (platform === 'android' ? 'recent' : 'everything');

// ---------------------------------------------------------------- frames
export interface ModeBody { anchor: boolean; nonce: Buffer | null; reply: boolean; at: number }
const modeBody = (b: ModeBody): CborValue => ({ anchor: b.anchor, nonce: b.nonce, reply: b.reply, at: b.at });
function parseModeBody(body: unknown): ModeBody {
  return guard(() => {
    const m = asMap(body, 'storage mode body');
    onlyKeys(m, ['anchor', 'nonce', 'reply', 'at'], 'storage mode body');
    if (typeof m.anchor !== 'boolean' || typeof m.reply !== 'boolean') throw new RangeError('storage mode body fields');
    return { anchor: m.anchor, reply: m.reply, nonce: m.nonce === null ? null : asBytes(m.nonce, 'nonce', 16), at: asUint(m.at, 'at') };
  });
}
export interface ProofBody { nonce: Buffer; version: Buffer; reply: boolean; a: number; b: number; lines: number; hash: Buffer | null }
const proofBody = (p: ProofBody): CborValue => ({ nonce: p.nonce, version: p.version, reply: p.reply, a: p.a, b: p.b, lines: p.lines, hash: p.hash });
function parseProofBody(body: unknown): ProofBody {
  return guard(() => {
    const m = asMap(body, 'storage proof body');
    onlyKeys(m, ['nonce', 'version', 'reply', 'a', 'b', 'lines', 'hash'], 'storage proof body');
    if (typeof m.reply !== 'boolean') throw new RangeError('storage proof body fields');
    const a = asUint(m.a, 'a'); const b = asUint(m.b, 'b');
    if (b < a || b - a > PROOF_LINES) throw new RangeError('storage proof range');
    return { nonce: asBytes(m.nonce, 'nonce', 16), version: asBytes(m.version, 'version'), reply: m.reply, a, b, lines: asUint(m.lines, 'lines'), hash: m.hash === null ? null : asBytes(m.hash, 'hash', 32) };
  });
}
/** What both sides compute over lines [a, b) of a chat: the nonce first, so an answer to another request can never match. */
export const rangeHash = (nonce: Buffer, lines: readonly Buffer[]): Buffer => { const h = createHash('sha256').update('youcoded-mesh/v1/storage-proof\0').update(nonce); for (const l of lines) h.update(l); return h.digest(); };

// ---------------------------------------------------------------- the clock guard
/** Watches this device's own clock between looks (called from the service's timer). Pure apart from its own memory. */
export class ClockGuard {
  #last: number | null = null; #why: string | null = null; #stableSince = 0;
  tick(now: number): void {
    if (this.#last !== null) {
      const d = now - this.#last;
      if (d > CLOCK_TICK_FORWARD_MS || d < -CLOCK_TICK_BACK_MS) { this.#why = `clock-jumped (${d > 0 ? 'forward' : 'back'} ${Math.round(Math.abs(d) / HOUR)} hours between two looks)`; this.#stableSince = now; }
      else if (this.#why && now - this.#stableSince >= CLOCK_SETTLE_MS) { this.#why = null; }
    }
    this.#last = now;
  }
  /** null: the clock looks right; otherwise the reason it does not. */
  verdict(): string | null { return this.#why; }
}
/** At least one other device's clock, as it said in a fresh answer, is within the tolerance of this one. */
export const peersAgree = (peerAts: readonly number[], nowMs: number): boolean => peerAts.some((t) => Math.abs(t - nowMs) <= CLOCK_PEER_TOLERANCE_MS);

// ---------------------------------------------------------------- the rules
/** Everything the rules need to know about ONE version of a chat, gathered by the caller at the moment of deciding. */
export interface LetGoFacts {
  mode: StorageMode;
  keeper: boolean;
  /** This device hosts the chat now (control log), or wrote this version. */
  hostedHere: boolean;
  wroteHere: boolean;
  openNow: boolean;
  /** The replicator's word for the copy: only 'in-sync' may be let go. */
  state: string;
  nowMs: number;
  lastUsedMs: number | null;
  lastLineArrivedMs: number | null;
  alreadyLetGo: boolean;
  headLines: number;
  bodyBytes: number;
  /** The most lines a fresh anchor proof (this sweep, on my chain, bytes checked) covers; 0 when none. */
  anchorLines: number;
}
export type Verdict = { ok: true } | { ok: false; why: string };

/** The whole decision, pure. Order = most basic first, so the reason named is the most basic one that applies. */
export function mayLetGo(f: LetGoFacts): Verdict {
  const no = (why: string): Verdict => ({ ok: false, why });
  if (f.keeper) return no('keeper');
  if (f.mode !== 'recent') return no('keep-everything');
  if (f.hostedHere) return no('hosted-here');
  if (f.wroteHere) return no('written-here');
  if (f.alreadyLetGo) return no('already-let-go');
  if (f.headLines === 0) return no('empty');
  if (f.openNow) return no('open');
  if (f.state !== 'in-sync') return no(`not-in-sync (${f.state})`);
  if (f.lastLineArrivedMs !== null && f.nowMs - f.lastLineArrivedMs < QUIET_MS) return no('written-recently');
  if (f.lastUsedMs === null) return no('last-used-unknown');
  if (f.nowMs - f.lastUsedMs <= RECENT_MS) return no('used-in-last-30-days');
  if (f.bodyBytes > MAX_FETCH_BYTES) return no(`too-big-to-fetch-back (${Math.round(f.bodyBytes / 1048576)} MiB, limit ${MAX_FETCH_BYTES / 1048576} MiB)`);
  if (f.anchorLines < f.headLines) return no('no-anchor-holds-every-line');
  return { ok: true };
}

/** What the service tells the policy about a chat (the policy never reads the control log or the roster itself). */
export interface ChatFacts { chatId: string; versions: string[]; hostedHere: boolean; summaryLastLineAt: number | null; deleted: boolean }

export interface PolicyDeps {
  dir: string;
  self: string;
  clock: { now(): number; setTimeout(fn: () => void, ms: number): { cancel(): void } };
  rep: Replicator;
  store: ChatStore;
  link: { sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer }): boolean };
  /** Is this device on the roster (a frame's signer). */
  isMember(hex: string): boolean;
  nameOf(hex: string): string;
  mode(): StorageMode;
  keeper: boolean;
  chats(): Promise<ChatFacts[]>;
  /** Does this device host the chat RIGHT NOW (the control decision as it stands at this moment)? */
  hostedNow(chatId: string): Promise<boolean>;
  /** The roster's other active devices (hex). */
  others(): string[];
  /** How long a sweep waits for devices to answer. */
  waitMs?: number;
  /** Minimum time between automatic sweeps. */
  sweepEveryMs?: number;
}

export interface SweepResult { letGo: string[]; kept: Record<string, string>; fetched: string[]; /** set when the whole sweep refused to let anything go, by name */ refused?: string }
export type FetchResult = { status: 'here' | 'restored' } | { status: 'unreachable'; holders: string[] } | { status: 'too-big'; limit: number };
/** A chat this device let go that it cannot get back right now, by name (design 5.8, the "only on that device" state). */
export interface StrandedChat { chatId: string; state: 'only-on-removed-device' | 'holder-unreachable'; names: string[] }
interface Relied { holders: Array<{ hex: string; name: string }>; at: number }

export class StoragePolicy {
  readonly #d: PolicyDeps;
  readonly #open = new Set<string>();
  /** Chats held by a takeover in progress: counted like open ones. */
  readonly #holds = new Map<string, number>();
  #opened: Record<string, number> = {};
  /** Chats let go, and whose word it was (hex and the NAME as the roster had it then: a removed device is gone from the roster). */
  #relied: Record<string, Relied> = {};
  readonly #stranded = new Map<string, Omit<StrandedChat, 'chatId'>>();
  /** Devices that said they stopped being anchors (cleared when they say they are again). */
  readonly #notAnchor = new Set<string>();
  /** Open requests: nonce hex -> answers by sender. Only a nonce made here is ever listened for. */
  readonly #modeWaits = new Map<string, Map<string, { anchor: boolean; at: number }>>();
  readonly #proofWaits = new Map<string, Map<string, ProofBody>>();
  /** The proof the store is about to be shown, so its verifier can say "yes, this is the one I checked". */
  readonly #approved = new Map<string, { through: number; hash: string; holders: Set<string> }>();
  readonly #clockGuard = new ClockGuard();
  #lastSweep: number;
  #sweeping: Promise<SweepResult> | null = null;
  #lastOthers = '';
  #onlyHere = 0; #onlyHereAt = -Infinity; #reevaluating: Promise<void> | null = null;

  // WHY the guard is given a first look at once: a jump before the first timer tick must still be seen as a jump
  constructor(deps: PolicyDeps) { this.#d = deps; this.#lastSweep = deps.clock.now(); this.#clockGuard.tick(deps.clock.now()); this.#lastOthers = [...deps.others()].sort().join(','); }

  /** Load the saved state. */
  async start(): Promise<void> {
    const raw = await readFileIfExists(path.join(this.#d.dir, 'storage-state.json'));
    if (!raw) return;
    try {
      const j = JSON.parse(raw.toString('utf8')) as { opened?: Record<string, unknown>; relied?: Record<string, { holders?: Array<{ hex?: unknown; name?: unknown }>; at?: unknown }> };
      for (const [k, v] of Object.entries(j.opened ?? {})) if (typeof v === 'number') this.#opened[k] = v;
      for (const [k, v] of Object.entries(j.relied ?? {})) if (v && Array.isArray(v.holders)) this.#relied[k] = { at: typeof v.at === 'number' ? v.at : 0, holders: v.holders.filter((h) => typeof h.hex === 'string' && typeof h.name === 'string').map((h) => ({ hex: h.hex as string, name: h.name as string })) };
    } catch (cause) { reportFailure({ what: 'read the storage state file (chats count as not opened here, so nothing is let go early by it)', cause, where: 'mesh.storage' }); }
  }
  private async saveState(): Promise<void> {
    await ensureDir(this.#d.dir);
    await writeFileDurable(path.join(this.#d.dir, 'storage-state.json'), Buffer.from(JSON.stringify({ opened: this.#opened, relied: this.#relied })));
  }

  // ---------------------------------------------------------------- frames
  /** An anchor never lets a chat go: a keeper, or a device on "keep everything". */
  isAnchor(): boolean { return this.#d.keeper || this.#d.mode() === 'everything'; }
  private send(kind: string, body: CborValue, to?: Buffer): void { this.#d.link.sendLive({ group: GROUP_STORAGE, kind, body, ...(to ? { to } : {}) }); }
  /** Tell the others this device's mode changed (no nonce: only a hint that makes them look at what they rely on; never counted as proof). */
  announce(): void { this.send(KIND_STORAGE_MODE, modeBody({ anchor: this.isAnchor(), nonce: null, reply: false, at: this.#d.clock.now() })); }
  /** A storage frame from another device (the service already checked the signer is on the roster). */
  onFrame(f: LinkFrame): Promise<void> {
    const from = Buffer.from(f.header.from).toString('hex');
    if (!this.#d.isMember(from)) return Promise.resolve();
    if (f.header.kind === KIND_STORAGE_MODE) return this.onMode(from, parseModeBody(f.body));
    if (f.header.kind === KIND_STORAGE_PROOF) return this.onProof(from, parseProofBody(f.body));
    return Promise.resolve();
  }
  private async onMode(from: string, b: ModeBody): Promise<void> {
    const now = this.#d.clock.now();
    if (b.reply) { if (b.nonce) this.#modeWaits.get(b.nonce.toString('hex'))?.set(from, { anchor: b.anchor, at: b.at }); return; }
    if (b.nonce) { this.send(KIND_STORAGE_MODE, modeBody({ anchor: this.isAnchor(), nonce: b.nonce, reply: true, at: now }), Buffer.from(from, 'hex')); return; }
    // an unasked announcement: a hint only
    if (b.anchor) this.#notAnchor.delete(from); else { this.#notAnchor.add(from); this.reevaluateSoon(`${from} is no longer a keep-everything device`); }
  }
  /** Answer "hash this range of that chat for me": the hash over MY bytes (each line checked against the chain by the store as it is read), or none if this copy cannot read them. */
  private async onProof(from: string, p: ProofBody): Promise<void> {
    const to = Buffer.from(from, 'hex');
    if (!p.reply) {
      let lines = 0; let hash: Buffer | null = null;
      try {
        const local = await this.#d.rep.localId(p.version);
        const head = await this.#d.store.head(local);
        if (head.evictedLines === 0 && p.b <= head.lines) {
          lines = head.lines;
          const got = await this.#d.store.read(local, 0, p.a, p.b);
          if (got !== 'evicted') hash = rangeHash(p.nonce, got);
        }
      } catch (cause) {
        // a damaged read is named, never swallowed: the copy says "no hash" and the replicator's damage path takes over
        hash = null; lines = 0;
        void this.#d.rep.reportCorrupt(p.version).catch((e: unknown) => reportFailure({ what: 'repair a chat copy a proof request found damaged', cause: e, where: 'mesh.storage' }));
        reportFailure({ what: 'read a chat range to prove it to another device (answered "no hash")', cause, where: 'mesh.storage' });
      }
      this.send(KIND_STORAGE_PROOF, proofBody({ ...p, reply: true, lines, hash }), to);
      return;
    }
    this.#proofWaits.get(p.nonce.toString('hex'))?.set(from, p);
  }

  // ---------------------------------------------------------------- what the store's verifier is told
  /** Passed to the store as its proof verifier: genuine only if THIS policy checked and approved exactly this proof a moment ago. */
  readonly verifyProof = (proof: EvictionProof): boolean => {
    const a = this.#approved.get(proof.version);
    return !!a && a.through === proof.through && a.hash === proof.hash && proof.acks.every((k) => a.holders.has(k.holder));
  };

  // ---------------------------------------------------------------- open and use
  /** A person opened this chat here: it counts as used now, and it is never let go while open. */
  async noteOpened(chatId: string): Promise<void> {
    this.#open.add(chatId);
    this.#opened[chatId] = this.#d.clock.now();
    await this.saveState();
  }
  noteClosed(chatId: string): void { this.#open.delete(chatId); }
  /** A takeover is under way for this chat: it is not let go meanwhile (F3/F4). */
  hold(chatId: string): void { this.#holds.set(chatId, (this.#holds.get(chatId) ?? 0) + 1); }
  release(chatId: string): void { const n = (this.#holds.get(chatId) ?? 0) - 1; if (n <= 0) this.#holds.delete(chatId); else this.#holds.set(chatId, n); }
  isOpen(chatId: string): boolean { return this.#open.has(chatId) || this.#holds.has(chatId); }

  /** Bring a chat's lines back if this device let them go. 'unreachable' names the devices that last said they hold it (they may simply be off). */
  async fetchChat(chat: ChatFacts): Promise<FetchResult> {
    let restored = false;
    for (const v of chat.versions) {
      const wire = Buffer.from(v, 'hex');
      const r = await this.#d.rep.fetchBodies(wire, { maxBytes: MAX_FETCH_BYTES });
      if (r === 'restored') restored = true;
      if (r === 'too-big') return { status: 'too-big', limit: MAX_FETCH_BYTES };
      if (r === 'unreachable') {
        // who to name: the devices this one let the chat go on the word of (their names as kept), else every device that has told it they hold the chat, else every other device
        const holders = new Set<string>();
        for (const h of this.#relied[chat.chatId]?.holders ?? []) holders.add(h.name);
        if (holders.size === 0) for (const p of this.#d.rep.peerView(wire)) if (p.state === 'ok') holders.add(this.#d.nameOf(p.peer));
        if (holders.size === 0) for (const o of this.#d.others()) holders.add(this.#d.nameOf(o));
        return { status: 'unreachable', holders: [...holders].sort() };
      }
    }
    if (restored && this.#relied[chat.chatId]) { delete this.#relied[chat.chatId]; this.#stranded.delete(chat.chatId); await this.saveState(); }
    return { status: restored ? 'restored' : 'here' };
  }

  // ---------------------------------------------------------------- asking the others (all answers nonce-bound)
  private sleep(ms: number): Promise<void> { return new Promise((res) => { this.#d.clock.setTimeout(res, ms); }); }
  private get wait(): number { return this.#d.waitMs ?? 2_000; }
  /** How many more `wait`s a slow answer may take after the first (see `waitForAnswers`). */
  private static readonly EXTRA_WAITS = 3;
  /**
   * Sleep one `wait`, then keep sleeping (up to EXTRA_WAITS more) while `missing()` says a device that SAID it is an anchor has not yet answered this sweep's ask.
   * WHY (found with a loaded machine, evidence: the solicited device received the ask at once but its answer left exactly one `wait` later): a device that is alive but slow (a phone that is
   * swapping, a disk busy re-reading the chat to vouch for it) answered just AFTER the fixed 2 s, so the sweep judged "nobody holds every line" and let nothing go until its next pass six hours
   * later. That was safe but pointless; waiting a little longer for a device already known to be an anchor loses nothing: the answers are still nonce/round-bound and a device that never answers
   * costs only these few extra seconds of a background pass. A device that is off simply is not in `missing()`.
   */
  private async waitForAnswers(missing: () => boolean): Promise<void> {
    await this.sleep(this.wait);
    for (let i = 0; i < StoragePolicy.EXTRA_WAITS && missing(); i++) await this.sleep(this.wait);
  }
  /** "Are you an anchor right now?" with a fresh nonce; the answers of current members that echo it. */
  private async askAnchors(): Promise<Map<string, { anchor: boolean; at: number }>> {
    const nonce = randomBytes(16); const k = nonce.toString('hex'); const got = new Map<string, { anchor: boolean; at: number }>();
    this.#modeWaits.set(k, got);
    try {
      this.send(KIND_STORAGE_MODE, modeBody({ anchor: this.isAnchor(), nonce, reply: false, at: this.#d.clock.now() }));
      await this.sleep(this.wait);
    } finally { this.#modeWaits.delete(k); }
    const members = new Set(this.#d.others());
    return new Map([...got].filter(([hex]) => members.has(hex)));
  }
  /** For each request: the holders whose hash over a RANDOM range (a fresh nonce each) equals the hash over my own bytes of it. One wait for all. */
  private async proveRanges(reqs: Array<{ wire: Buffer; local: Buffer; lines: number; holders: string[] }>): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    const live: Array<{ k: string; req: (typeof reqs)[number]; nonce: Buffer; a: number; b: number; mine: Buffer; got: Map<string, ProofBody> }> = [];
    try {
      for (const req of reqs) {
        const span = Math.min(req.lines, PROOF_LINES); const a = randomInt(0, req.lines - span + 1); const b = a + span;
        const nonce = randomBytes(16); const k = nonce.toString('hex');
        const mine = await this.#d.store.read(req.local, 0, a, b);
        if (mine === 'evicted') continue;
        const got = new Map<string, ProofBody>(); this.#proofWaits.set(k, got);
        live.push({ k, req, nonce, a, b, mine: rangeHash(nonce, mine), got });
        for (const h of req.holders) this.send(KIND_STORAGE_PROOF, proofBody({ nonce, version: req.wire, reply: false, a, b, lines: req.lines, hash: null }), Buffer.from(h, 'hex'));
      }
      if (live.length) await this.waitForAnswers(() => live.some((x) => x.req.holders.some((h) => !x.got.has(h))));
      const members = new Set(this.#d.others());
      for (const x of live) {
        const ok = new Set<string>();
        for (const [hex, r] of x.got) if (members.has(hex) && r.version.equals(x.req.wire) && r.a === x.a && r.b === x.b && r.lines >= x.req.lines && r.hash !== null && r.hash.equals(x.mine)) ok.add(hex);
        out.set(x.req.wire.toString('hex'), ok);
      }
    } finally { for (const x of live) this.#proofWaits.delete(x.k); }
    return out;
  }

  // ---------------------------------------------------------------- the sweep
  /** Called from the service's timer: look at this device's own clock, and start a sweep at most every `sweepEveryMs`. Never throws. */
  tick(): void {
    const now = this.#d.clock.now();
    this.#clockGuard.tick(now);
    if (!this.#sweeping && now - this.#lastSweep >= (this.#d.sweepEveryMs ?? 6 * 3600 * 1000)) {
      this.#sweeping = this.sweep().finally(() => { this.#sweeping = null; });
      this.#sweeping.catch((cause) => reportFailure({ what: 'tidy this device\'s old chats (it tries again later; nothing was let go that was not proven held elsewhere)', cause, where: 'mesh.storage' }));
    }
    if (now - this.#onlyHereAt >= 60_000) { this.#onlyHereAt = now; this.refreshOnlyHere().catch((cause) => reportFailure({ what: 'count the chats held only on this device', cause, where: 'mesh.storage' })); }
  }

  /** One pass over every chat. On "keep everything" (or a keeper) it does nothing at all. */
  async sweep(): Promise<SweepResult> {
    const out: SweepResult = { letGo: [], kept: {}, fetched: [] };
    const d = this.#d;
    this.#lastSweep = d.clock.now();
    if (d.keeper || d.mode() !== 'recent') return out;
    // WHY a look here too: a jump is seen by the next timer tick, but a sweep may be the first thing to look after one
    this.#clockGuard.tick(d.clock.now());
    const bad = this.#clockGuard.verdict();
    if (bad) { out.refused = bad; return out; }
    const chats = await d.chats();
    const now = d.clock.now();
    const lastUsed = async (c: ChatFacts): Promise<{ used: number | null; arrived: number | null }> => {
      let arrived: number | null = null;
      for (const v of c.versions) { const loc = await d.rep.localId(Buffer.from(v, 'hex')).catch(() => null /* benign: not set up here yet; it has no lines to arrive */); if (!loc) continue; const s = await d.store.summary(loc); if (s.lastAppendMs !== null) arrived = Math.max(arrived ?? 0, s.lastAppendMs); }
      const stamps = [c.summaryLastLineAt, arrived, this.#opened[c.chatId] ?? null].filter((x): x is number => x !== null);
      return { used: stamps.length ? Math.max(...stamps) : null, arrived };
    };
    // 1. a chat that is recent again but was let go comes back (design 2.2: a recent chat is whole)
    const old: Array<{ c: ChatFacts; arrived: number | null; used: number | null }> = [];
    for (const c of chats) {
      if (c.deleted) continue;
      const lu = await lastUsed(c);
      let letGoHere = false;
      for (const v of c.versions) { const loc = await d.rep.localId(Buffer.from(v, 'hex')).catch(() => null /* benign: see above */); if (loc && (await d.store.head(loc)).evictedLines > 0) letGoHere = true; }
      if (letGoHere && lu.used !== null && now - lu.used <= RECENT_MS) { const r = await this.fetchChat(c); if (r.status === 'restored') out.fetched.push(c.chatId); continue; }
      if (!letGoHere) old.push({ c, ...lu });
    }
    const candidates: typeof old = [];
    for (const x of old) {
      if (x.used === null || now - x.used <= RECENT_MS) continue;
      if (x.c.hostedHere) out.kept[x.c.chatId] = 'hosted-here'; else if (this.isOpen(x.c.chatId)) out.kept[x.c.chatId] = 'open'; else candidates.push(x);
    }
    const reliedEvicted = Object.keys(this.#relied).filter((id) => chats.some((c) => c.chatId === id));
    if (candidates.length === 0 && reliedEvicted.length === 0) return out;
    // 2. who is an anchor RIGHT NOW (this sweep's nonce), and do the clocks agree
    const anchors = await this.askAnchors();
    if (candidates.length > 0 && !peersAgree([...anchors.values()].map((a) => a.at), d.clock.now())) {
      if (anchors.size > 0) out.refused = 'clock-disagrees-with-peers (this device\'s clock is more than an hour from every other device\'s)';
      for (const x of candidates) out.kept[x.c.chatId] = out.refused ?? 'no-anchor-holds-every-line';
      candidates.length = 0;
    }
    // 3. solicit what every candidate version (and every version let go on someone's word) is held as; the answer must name THIS round
    const rounds = new Map<string, number>();
    const versionsOf = (c: ChatFacts): string[] => c.versions;
    for (const x of candidates) for (const v of versionsOf(x.c)) rounds.set(v, await d.rep.solicitAcks(Buffer.from(v, 'hex')).catch((cause) => { reportFailure({ what: 'ask the other devices what they hold of an old chat', cause, where: 'mesh.storage' }); return -1; }));
    for (const id of reliedEvicted) { const c = chats.find((y) => y.chatId === id) as ChatFacts; for (const v of c.versions) if (!rounds.has(v)) rounds.set(v, await d.rep.solicitAcks(Buffer.from(v, 'hex')).catch(() => -1 /* benign: counted as no answer below */)); }
    // (an anchor that said "I am an anchor right now" owes an ack for every candidate version of this sweep)
    const anchorHexes = [...anchors].filter(([, a]) => a.anchor).map(([h]) => h);
    await this.waitForAnswers(() => candidates.some((x) => x.c.versions.some((v) => anchorHexes.some((h) => !d.rep.peerAcks(Buffer.from(v, 'hex')).some((a) => a.holder === h && a.round === rounds.get(v))))));
    // 4. the holders that answered with the right round, for every line, from an anchor of this sweep; then the byte-range proof against my own copy
    const ackers = (wire: Buffer, head: { lines: number; hash: string }, anchorsOnly: boolean): string[] => d.rep.peerAcks(wire).filter((a) => a.round === rounds.get(wire.toString('hex')) && a.round > 0 && a.lines === head.lines && a.hash === head.hash && (!anchorsOnly || anchors.get(a.holder)?.anchor === true)).map((a) => a.holder);
    const reqs: Array<{ wire: Buffer; local: Buffer; lines: number; holders: string[] }> = [];
    const cand = new Map<string, { head: Awaited<ReturnType<ChatStore['head']>>; local: Buffer }>();
    for (const x of candidates) for (const v of x.c.versions) {
      const wire = Buffer.from(v, 'hex'); const local = await d.rep.localId(wire).catch(() => null /* benign: no local copy, nothing to let go */); if (!local) continue;
      const head = await d.store.head(local); cand.set(v, { head, local });
      const hs = ackers(wire, head, true);
      if (hs.length && head.evictedLines === 0 && head.lines > 0) reqs.push({ wire, local, lines: head.lines, holders: hs });
    }
    const proven = await this.proveRanges(reqs);
    // what was let go on someone's word and is not confirmed now is listed by name
    for (const id of reliedEvicted) {
      const c = chats.find((y) => y.chatId === id) as ChatFacts; const rel = this.#relied[id]; let confirmed = true;
      for (const v of c.versions) { const wire = Buffer.from(v, 'hex'); const local = await d.rep.localId(wire).catch(() => null /* benign: nothing local to compare */); if (!local) continue; const head = await d.store.head(local); if (head.evictedLines === 0) continue; if (!ackers(wire, head, false).some((h) => rel.holders.some((r) => r.hex === h))) confirmed = false; }
      if (confirmed) this.#stranded.delete(id); else this.#stranded.set(id, this.strandedState(rel));
    }
    // 5. decide, chat by chat; ALL versions of a chat or none
    for (const { c, arrived, used } of candidates) {
      const plan: Array<{ wire: Buffer; local: Buffer; lines: number; hash: string; holders: Array<{ holder: string; lines: number; hash: string; signature: string }> }> = [];
      let why: string | null = null;
      for (const v of c.versions) {
        const wire = Buffer.from(v, 'hex'); const got = cand.get(v);
        if (!got) { why = 'no-local-copy'; break; }
        const { head, local } = got;
        const desc = d.rep.describe(wire);
        const st = await d.rep.status(wire);
        const okHolders = proven.get(v) ?? new Set<string>();
        const good = d.rep.peerAcks(wire).filter((a) => a.round === rounds.get(v) && okHolders.has(a.holder) && a.lines === head.lines && a.hash === head.hash);
        const verdict = mayLetGo({ mode: d.mode(), keeper: d.keeper, hostedHere: c.hostedHere, wroteHere: !!desc && desc.writer.toString('hex') === d.self, openNow: this.isOpen(c.chatId), state: st.state, nowMs: d.clock.now(), lastUsedMs: used, lastLineArrivedMs: arrived, alreadyLetGo: head.evictedLines > 0, headLines: head.lines, bodyBytes: head.bodyBytes, anchorLines: good.length ? head.lines : 0 });
        if (!verdict.ok) { why = verdict.why; break; }
        plan.push({ wire, local, lines: head.lines, hash: head.hash, holders: good.map((a) => ({ holder: a.holder, lines: a.lines, hash: a.hash, signature: a.signature })) });
      }
      if (why !== null || plan.length === 0) { out.kept[c.chatId] = why ?? 'nothing'; continue; }
      let all = true;
      for (const p of plan) {
        // as one queued step on the chat, with EVERY fact that can change in a moment looked at AGAIN inside it (F3): open or held, hosted here (control decision now), wrote here, state, head, the clock
        const done = await d.rep.withVersion(p.wire, async (local) => {
          const head = await d.store.head(local);
          if (head.lines !== p.lines || head.hash !== p.hash) return 'changed';
          const desc = d.rep.describe(p.wire); const st = await d.rep.status(p.wire);
          const again = mayLetGo({ mode: d.mode(), keeper: d.keeper, hostedHere: await d.hostedNow(c.chatId), wroteHere: !!desc && desc.writer.toString('hex') === d.self, openNow: this.isOpen(c.chatId), state: st.state, nowMs: d.clock.now(), lastUsedMs: used, lastLineArrivedMs: arrived, alreadyLetGo: head.evictedLines > 0, headLines: head.lines, bodyBytes: head.bodyBytes, anchorLines: p.lines });
          if (!again.ok) return again.why;
          const clockNow = this.#clockGuard.verdict(); if (clockNow) return clockNow;
          const key = local.toString('hex');
          this.#approved.set(key, { through: p.lines, hash: p.hash, holders: new Set(p.holders.map((h) => h.holder)) });
          try { await d.store.evictBody(local, { kind: 'holders-confirmed', version: key, through: p.lines, hash: p.hash, acks: p.holders.map((h) => ({ holder: h.holder, version: key, lines: h.lines, hash: h.hash, signature: h.signature })) }); return 'ok'; }
          finally { this.#approved.delete(key); }
        });
        if (done !== 'ok') { all = false; out.kept[c.chatId] = done; break; }
      }
      if (all) {
        out.letGo.push(c.chatId);
        // remember whose word it was, with the names as the roster has them now
        const holders = new Map<string, string>(); for (const p of plan) for (const h of p.holders) holders.set(h.holder, d.nameOf(h.holder));
        this.#relied[c.chatId] = { holders: [...holders].map(([hex, name]) => ({ hex, name })), at: d.clock.now() };
        await this.saveState();
        d.rep.advertiseNow();
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- when the device a chat was let go on disappears (F5)
  private strandedState(rel: Relied): Omit<StrandedChat, 'chatId'> {
    const active = new Set(this.#d.others());
    return { state: rel.holders.every((h) => !active.has(h.hex)) ? 'only-on-removed-device' : 'holder-unreachable', names: rel.holders.map((h) => h.name) };
  }
  /** The roster changed (a device was removed) or a device stopped being an anchor: look at every chat let go on its word. */
  rosterChanged(): void {
    // WHY only on a real change: the service calls this at every timer tick; the work is for a different set of devices than last time
    const sig = [...this.#d.others()].sort().join(',');
    if (sig === this.#lastOthers) return;
    this.#lastOthers = sig;
    this.reevaluateSoon('the device list changed');
  }
  private reevaluateSoon(why: string): void {
    if (this.#reevaluating) return;
    this.#reevaluating = this.reevaluate().finally(() => { this.#reevaluating = null; });
    this.#reevaluating.catch((cause) => reportFailure({ what: `look again at the chats this device let go (${why}; it tries again at the next change)`, cause, where: 'mesh.storage' }));
  }
  /** Fetch back, from any device still holding them, the chats let go on the word of a device that is now removed or no longer an anchor; the ones nobody reachable holds are listed by name. */
  async reevaluate(): Promise<void> {
    const d = this.#d; const active = new Set(d.others());
    if (Object.keys(this.#relied).length === 0) return;
    const chats = await d.chats();
    for (const [chatId, rel] of Object.entries(this.#relied)) {
      const c = chats.find((x) => x.chatId === chatId); if (!c) continue;
      let letGo = false;
      for (const v of c.versions) { const loc = await d.rep.localId(Buffer.from(v, 'hex')).catch(() => null /* benign: nothing local */); if (loc && (await d.store.head(loc)).evictedLines > 0) letGo = true; }
      if (!letGo) { delete this.#relied[chatId]; this.#stranded.delete(chatId); continue; }
      const lost = rel.holders.filter((h) => !active.has(h.hex) || this.#notAnchor.has(h.hex));
      if (lost.length === 0) continue;
      const r = await this.fetchChat(c);
      if (r.status === 'restored' || r.status === 'here') { this.#stranded.delete(chatId); continue; }
      this.#stranded.set(chatId, this.strandedState(rel));
    }
    await this.saveState();
  }
  /** Super-host phase 2: a device that has just taken the role fetches back every chat it had let go (it now holds everything). Chats nobody reachable holds stay listed as stranded, as with any fetch.
   *  Returns how many chats it looked at; never throws for one chat's failure (that chat is listed, the rest go on). */
  async catchUpAll(): Promise<number> {
    const d = this.#d; let looked = 0;
    for (const c of await d.chats()) {
      let letGo = false;
      for (const v of c.versions) { const loc = await d.rep.localId(Buffer.from(v, 'hex')).catch(() => null /* benign: nothing local */); if (loc && (await d.store.head(loc)).evictedLines > 0) letGo = true; }
      if (!letGo) continue;
      looked++;
      await this.fetchChat(c).catch((cause) => reportFailure({ what: 'fetch back one chat this device had let go', cause, where: 'mesh.storage' }));
    }
    return looked;
  }
  /** Chats this device let go that it cannot get back right now, with the names of the devices they were let go on. */
  stranded(): StrandedChat[] { return [...this.#stranded].map(([chatId, s]) => ({ ...s, chatId })); }

  /** Before removing a device: the chats whose only known full holder would be that device (`stranded`, ids), and the ones where that cannot be told (`unknown`). Fresh, nonce-bound proofs where a device can give one. */
  async strandedByRemoval(deviceHex: string): Promise<{ count: number; chats: string[]; unknown: string[] }> {
    const d = this.#d; const out = { count: 0, chats: [] as string[], unknown: [] as string[] };
    const chats = await d.chats();
    const pending: Array<{ c: ChatFacts; checks: Array<{ wire: Buffer; head: { lines: number; hash: string }; others: string[] }> }> = [];
    for (const c of chats) {
      if (c.deleted) continue;
      let implicated = false; let heldFullyHere = c.versions.length > 0; const checks: Array<{ wire: Buffer; head: { lines: number; hash: string }; others: string[] }> = [];
      for (const v of c.versions) {
        const wire = Buffer.from(v, 'hex'); const local = await d.rep.localId(wire).catch(() => null /* benign: no local copy */);
        if (!local) { heldFullyHere = false; continue; }
        const head = await d.store.head(local);
        if (head.evictedLines === 0) continue;
        heldFullyHere = false;
        const claimed = d.rep.holdersKnown(wire, head.lines);
        if (claimed.includes(deviceHex) || (this.#relied[c.chatId]?.holders ?? []).some((h) => h.hex === deviceHex)) implicated = true;
        checks.push({ wire, head, others: claimed.filter((h) => h !== deviceHex) });
      }
      if (heldFullyHere || !implicated) continue;
      pending.push({ c, checks });
    }
    // ask the other claimed holders for a fresh, byte-checked answer (a solicit round each); nobody left to ask = stranded
    const rounds = new Map<string, number>();
    for (const p of pending) for (const k of p.checks) if (k.others.length) rounds.set(k.wire.toString('hex'), await d.rep.solicitAcks(k.wire));
    if (rounds.size) await this.sleep(this.wait);
    for (const p of pending) {
      let stranded = false; let unknown = false;
      for (const k of p.checks) {
        if (k.others.length === 0) { stranded = true; continue; }
        const ok = d.rep.peerAcks(k.wire).some((a) => a.round === rounds.get(k.wire.toString('hex')) && a.lines === k.head.lines && a.hash === k.head.hash && k.others.includes(a.holder));
        if (!ok) unknown = true;
      }
      if (stranded) out.chats.push(p.c.chatId); else if (unknown) out.unknown.push(p.c.chatId);
    }
    out.count = out.chats.length;
    return out;
  }

  /** How many chats this device holds in full that no other device is known to hold ("N chats exist only on this device", design 5.8). Refreshed by the timer. */
  heldOnlyHere(): number { return this.#onlyHere; }
  async refreshOnlyHere(): Promise<void> {
    const d = this.#d; let n = 0;
    for (const c of await d.chats()) {
      if (c.deleted || c.versions.length === 0) continue;
      let only = true;
      for (const v of c.versions) {
        const wire = Buffer.from(v, 'hex'); const local = await d.rep.localId(wire).catch(() => null /* benign: no local copy */);
        if (!local) { only = false; break; }
        const head = await d.store.head(local);
        if (head.evictedLines > 0 || head.lines === 0 || d.rep.holdersKnown(wire, head.lines).length > 0) { only = false; break; }
      }
      if (only) n++;
    }
    this.#onlyHere = n;
  }
}
