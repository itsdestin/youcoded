// The storage policy (design 2.2 "How much each device holds", engineering 5.8): one setting per device, "keep everything" or "keep recent chats and fetch the rest on opening".
//
// WHAT "LETTING GO" IS: on a "recent" device, a chat nobody used for 30 days has its BODIES dropped from this device's store (the store keeps the chain values, the control log keeps the title, host
// and notices, so the chat stays listed). Opening it asks the other devices for the lines again; they come back byte for byte or the chat says by name that nobody reachable holds them.
//
// WHAT "USED" MEANS (the one clock): a chat was used at the NEWEST of three times, all stored as plain millisecond stamps on the device that notes them:
//   1. the host's `summary` entry in the control log (`lastLineAt`), the same entry on every device;
//   2. when the newest line of the chat ARRIVED on this device (the store's `lastAppendMs`, never a file's modified time and never a time written inside a line);
//   3. when a person last OPENED the chat on this device (`openChat`).
// Design 5.8 also wants "two agreeing time sources" before an irreversible clock-driven removal; that guard is NOT built here (listed in the report). Until it is, this clock is each device's own.
//
// THE SAFETY RULES (each is one line of `mayLetGo`, each has a test that fails without it):
//   - never the only known copy: a body goes only when an ANCHOR (a "keep everything" device or a keeper) answered, just now, a solicit with a signed "I hold all N lines, chain value H" that lies on MY chain;
//     two "recent" devices vouching for each other never count (design INV-1: both could let go, then the only host is lost);
//   - never a chat this device hosts, never a version this device wrote (a phone's own chat is never cleared from that phone);
//   - never lines nobody acknowledged (the anchor's answer must cover every line, so nothing newer than what it acknowledged goes);
//   - never while the chat is open, still catching up, or got a line in the last few minutes;
//   - never on "keep everything" and never on a keeper;
//   - crash-safe: the store's own `evictBody` writes the let-go record before it unlinks anything; a kill leaves the chat whole or cleanly gone, and a later proof finishes the job.
import path from 'node:path';
import type { ChatStore, EvictionProof } from './store';
import type { Replicator } from './replicator';
import type { LinkFrame } from './link';
import { asMap, onlyKeys, type CborValue } from './crypto/cbor';
import { guard } from './crypto/errors';
import { ensureDir, readFileIfExists, writeFileDurable } from './fs-durable';
import { reportFailure } from '../report-failure';

export type StorageMode = 'everything' | 'recent';
/** "Recent" is the last 30 days (design 2.2). */
export const RECENT_MS = 30 * 24 * 3600 * 1000;
/** A chat that took a line in the last few minutes is being written or caught up: never let go. */
export const QUIET_MS = 10 * 60 * 1000;
export const GROUP_STORAGE = 'store.mode';
export const KIND_STORAGE_MODE = 'storage.mode';

/** Computers and a super-host start on "keep everything", phones on "recent" (the owner's decision, design 2.2). */
export const defaultMode = (platform: string): StorageMode => (platform === 'android' ? 'recent' : 'everything');

export const modeBody = (anchor: boolean, ask: boolean): CborValue => ({ anchor, ask });
export function parseModeBody(body: unknown): { anchor: boolean; ask: boolean } {
  return guard(() => {
    const m = asMap(body, 'storage mode body');
    onlyKeys(m, ['anchor', 'ask'], 'storage mode body');
    if (typeof m.anchor !== 'boolean' || typeof m.ask !== 'boolean') throw new RangeError('storage mode body fields');
    return { anchor: m.anchor, ask: m.ask };
  });
}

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
  /** The most lines a fresh anchor answer (this solicit, on my chain) covers; 0 when none. */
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
  /** The roster's other active devices (hex). */
  others(): string[];
  /** How long a sweep waits for devices to answer ("who is an anchor", then "do you hold it"). */
  waitMs?: number;
  /** Minimum time between automatic sweeps. */
  sweepEveryMs?: number;
}

export interface SweepResult { letGo: string[]; kept: Record<string, string>; fetched: string[] }
export type FetchResult = { status: 'here' | 'restored' } | { status: 'unreachable'; holders: string[] };

export class StoragePolicy {
  readonly #d: PolicyDeps;
  /** Who said they are an anchor (hex -> { anchor, when I heard it }). Memory only: every device repeats it, and a sweep asks first. */
  readonly #anchors = new Map<string, { anchor: boolean; at: number }>();
  readonly #open = new Set<string>();
  #opened: Record<string, number> = {};
  /** The proof the store is about to be shown, so its verifier can say "yes, this is the one I checked". */
  readonly #approved = new Map<string, { through: number; hash: string; holders: Set<string> }>();
  // WHY not -Infinity: a device that has just started has not met anyone yet; the first automatic pass waits one interval
  #lastSweep: number;
  #sweeping: Promise<SweepResult> | null = null;

  constructor(deps: PolicyDeps) { this.#d = deps; this.#lastSweep = deps.clock.now(); }

  /** Load the "last opened here" stamps. */
  async start(): Promise<void> {
    const raw = await readFileIfExists(path.join(this.#d.dir, 'storage-state.json'));
    if (!raw) return;
    try { const j = JSON.parse(raw.toString('utf8')) as { opened?: Record<string, unknown> }; for (const [k, v] of Object.entries(j.opened ?? {})) if (typeof v === 'number') this.#opened[k] = v; }
    catch (cause) { reportFailure({ what: 'read the storage state file (chats count as not opened here, so nothing is let go early by it)', cause, where: 'mesh.storage' }); }
  }

  // ---------------------------------------------------------------- telling the others whether this device is an anchor
  /** An anchor never lets a chat go: a keeper, or a device on "keep everything". */
  isAnchor(): boolean { return this.#d.keeper || this.#d.mode() === 'everything'; }
  announce(ask = false): void { this.#d.link.sendLive({ group: GROUP_STORAGE, kind: KIND_STORAGE_MODE, body: modeBody(this.isAnchor(), ask) }); }
  /** A mode frame from another device (the service already checked the signer is on the roster). */
  onFrame(f: LinkFrame): void {
    if (f.header.kind !== KIND_STORAGE_MODE) return;
    const from = Buffer.from(f.header.from).toString('hex');
    if (!this.#d.isMember(from)) return;
    const b = parseModeBody(f.body);
    this.#anchors.set(from, { anchor: b.anchor, at: this.#d.clock.now() });
    // a device that is deciding asks "who is an anchor right now": answer to the asker only
    if (b.ask) this.#d.link.sendLive({ group: GROUP_STORAGE, kind: KIND_STORAGE_MODE, body: modeBody(this.isAnchor(), false), to: Buffer.from(from, 'hex') });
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
    await ensureDir(this.#d.dir);
    await writeFileDurable(path.join(this.#d.dir, 'storage-state.json'), Buffer.from(JSON.stringify({ opened: this.#opened })));
  }
  noteClosed(chatId: string): void { this.#open.delete(chatId); }
  isOpen(chatId: string): boolean { return this.#open.has(chatId); }

  /** Bring a chat's lines back if this device let them go. 'unreachable' names the devices that last said they hold it (they may simply be off). */
  async fetchChat(chat: ChatFacts): Promise<FetchResult> {
    let restored = false; const holders = new Set<string>();
    for (const v of chat.versions) {
      const wire = Buffer.from(v, 'hex');
      const r = await this.#d.rep.fetchBodies(wire);
      if (r === 'restored') restored = true;
      if (r === 'unreachable') {
        // who to name: every other device that has EVER told this device it holds the chat (heads are claims; the notice only says where to look)
        for (const p of this.#d.rep.peerView(wire)) if (p.state === 'ok') holders.add(this.#d.nameOf(p.peer));
        if (holders.size === 0) for (const o of this.#d.others()) holders.add(this.#d.nameOf(o));
        return { status: 'unreachable', holders: [...holders].sort() };
      }
    }
    return { status: restored ? 'restored' : 'here' };
  }

  // ---------------------------------------------------------------- the sweep
  /** Called from a timer: a sweep at most every `sweepEveryMs`. Never throws. */
  maybeSweep(): void {
    const now = this.#d.clock.now();
    if (this.#sweeping || now - this.#lastSweep < (this.#d.sweepEveryMs ?? 6 * 3600 * 1000)) return;
    this.#sweeping = this.sweep().finally(() => { this.#sweeping = null; });
    this.#sweeping.catch((cause) => reportFailure({ what: 'tidy this device\'s old chats (it tries again later; nothing was let go that was not proven held elsewhere)', cause, where: 'mesh.storage' }));
  }

  /** One pass over every chat. On "keep everything" (or a keeper) it does nothing at all. */
  async sweep(): Promise<SweepResult> {
    const out: SweepResult = { letGo: [], kept: {}, fetched: [] };
    const d = this.#d;
    this.#lastSweep = d.clock.now();
    if (d.keeper || d.mode() !== 'recent') return out;
    const sleep = (ms: number): Promise<void> => new Promise((res) => { d.clock.setTimeout(res, ms); });
    const wait = d.waitMs ?? 2_000;
    const chats = await d.chats();
    const now = d.clock.now();
    const lastUsed = async (c: ChatFacts): Promise<{ used: number | null; arrived: number | null }> => {
      let arrived: number | null = null;
      for (const v of c.versions) { const loc = await d.rep.localId(Buffer.from(v, 'hex')).catch(() => null /* benign: not set up here yet; it has no lines to arrive */); if (!loc) continue; const s = await d.store.summary(loc); if (s.lastAppendMs !== null) arrived = Math.max(arrived ?? 0, s.lastAppendMs); }
      const stamps = [c.summaryLastLineAt, arrived, this.#opened[c.chatId] ?? null].filter((x): x is number => x !== null);
      return { used: stamps.length ? Math.max(...stamps) : null, arrived };
    };
    // 1. a chat that is recent again but was let go comes back (design 2.2: a recent chat is whole). Only chats used since the 30 days began.
    const old: Array<{ c: ChatFacts; arrived: number | null; used: number | null }> = [];
    for (const c of chats) {
      if (c.deleted) continue;
      const lu = await lastUsed(c);
      let letGoHere = false;
      for (const v of c.versions) { const loc = await d.rep.localId(Buffer.from(v, 'hex')).catch(() => null /* benign: see above */); if (loc && (await d.store.head(loc)).evictedLines > 0) letGoHere = true; }
      if (letGoHere && lu.used !== null && now - lu.used <= RECENT_MS) { const r = await this.fetchChat(c); if (r.status === 'restored') out.fetched.push(c.chatId); continue; }
      if (!letGoHere) old.push({ c, ...lu });
    }
    // WHY named here: a chat that is old but hosted here or open is kept for that reason, and the sweep says so (nothing is asked of the other devices for it)
    const candidates: typeof old = [];
    for (const x of old) {
      if (x.used === null || now - x.used <= RECENT_MS) continue;
      if (x.c.hostedHere) out.kept[x.c.chatId] = 'hosted-here'; else if (this.isOpen(x.c.chatId)) out.kept[x.c.chatId] = 'open'; else candidates.push(x);
    }
    if (candidates.length === 0) return out;
    // 2. who is an anchor RIGHT NOW (a remembered answer may be from before they changed their setting)
    const askedAt = d.clock.now();
    this.announce(true);
    await sleep(wait);
    // 3. ask the devices to confirm what they hold of every candidate version, then wait for the signed answers
    const solicitedAt = d.clock.now();
    for (const x of candidates) for (const v of x.c.versions) await d.rep.solicitAcks(Buffer.from(v, 'hex')).catch((cause) => reportFailure({ what: 'ask the other devices what they hold of an old chat', cause, where: 'mesh.storage' }));
    await sleep(wait);
    // 4. decide, chat by chat; ALL versions of a chat or none
    for (const { c, arrived, used } of candidates) {
      const plan: Array<{ wire: Buffer; local: Buffer; lines: number; hash: string; holders: Array<{ holder: string; lines: number; hash: string; signature: string }> }> = [];
      let why: string | null = null;
      for (const v of c.versions) {
        const wire = Buffer.from(v, 'hex');
        const local = await d.rep.localId(wire).catch(() => null /* benign: no local copy, nothing to let go */);
        if (!local) { why = 'no-local-copy'; break; }
        const head = await d.store.head(local);
        const desc = d.rep.describe(wire);
        const st = await d.rep.status(wire);
        // an anchor's signed answer to THIS solicit, on my chain, that covers every line, from a device that said in this sweep that it is an anchor
        const good = d.rep.peerAcks(wire).filter((a) => a.round > 0 && a.receivedAt >= solicitedAt && a.lines === head.lines && a.hash === head.hash && (() => { const m = this.#anchors.get(a.holder); return !!m && m.anchor && m.at >= askedAt; })());
        const verdict = mayLetGo({ mode: d.mode(), keeper: d.keeper, hostedHere: c.hostedHere, wroteHere: !!desc && desc.writer.toString('hex') === d.self, openNow: this.isOpen(c.chatId), state: st.state, nowMs: d.clock.now(), lastUsedMs: used, lastLineArrivedMs: arrived, alreadyLetGo: head.evictedLines > 0, headLines: head.lines, anchorLines: good.length ? head.lines : 0 });
        if (!verdict.ok) { why = verdict.why; break; }
        plan.push({ wire, local, lines: head.lines, hash: head.hash, holders: good.map((a) => ({ holder: a.holder, lines: a.lines, hash: a.hash, signature: a.signature })) });
      }
      if (why !== null || plan.length === 0) { out.kept[c.chatId] = why ?? 'nothing'; continue; }
      let all = true;
      for (const p of plan) {
        // as one queued step on the chat, with the facts that can change in a moment looked at AGAIN inside it: still not open, nothing new arrived
        const done = await d.rep.withVersion(p.wire, async (local) => {
          if (this.isOpen(c.chatId)) return 'open';
          const head = await d.store.head(local);
          if (head.lines !== p.lines || head.hash !== p.hash) return 'changed';
          const key = local.toString('hex');
          this.#approved.set(key, { through: p.lines, hash: p.hash, holders: new Set(p.holders.map((h) => h.holder)) });
          try { await d.store.evictBody(local, { kind: 'holders-confirmed', version: key, through: p.lines, hash: p.hash, acks: p.holders.map((h) => ({ holder: h.holder, version: key, lines: h.lines, hash: h.hash, signature: h.signature })) }); return 'ok'; }
          finally { this.#approved.delete(key); }
        });
        if (done !== 'ok') { all = false; out.kept[c.chatId] = done; break; }
      }
      if (all) { out.letGo.push(c.chatId); d.rep.advertiseNow(); }
    }
    return out;
  }
}
