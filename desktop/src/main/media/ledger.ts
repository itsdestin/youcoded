// The per-chat media spending ledger, ~/.youcoded/media-spend.json.
// Not NativeHome.mutateJson: it reads a corrupt file as absent, resetting every chat to $0. This FAILS CLOSED.
//  - Every decision is made from the file read INSIDE the lock; the memory copy is display-only.
//  - reserve = limit check + charge row in ONE mutation (parallel calls, or dev and built app sharing the file).
//  - A charge goes reserved -> sent -> settled | released | unconfirmed; only `sent` can be "may have been charged".
//  - Charges and jobs carry an owner; the startup sweep touches only DEAD owners.
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
// Long, so a busy machine or the other app does not refuse a paid request; still bounded and fails closed.
const DEFAULT_LOCK_WAIT_MS = 10_000;
import { mutateFileUnderLock } from '../artifacts/cas-write';

const DEFAULT_LIMIT_USD = 5;
const LIMIT_STEP_USD = 5;
const PRUNE_AFTER_MS = 180 * 86_400_000;
const KEEP_SETTLED = 100; // settled rows kept per chat for display; older ones fold into spentUsd only
const EPS = 1e-9;
// Millionths of a dollar, so float sums never drift.
const money = (n: number) => Math.round(n * 1e6) / 1e6;

export type ChargeState = 'reserved' | 'sent' | 'settled' | 'released' | 'unconfirmed';
// startedAt guards against a reused pid reading a dead owner as alive and stranding its charge.
export interface Owner { instanceId: string; pid: number; startedAt: number }
export interface Charge {
  id: string; estimate: number; cost?: number; state: ChargeState; account: string; owner: Owner; at: number;
}
export interface Job { id: string; chargeId: string; account: string; estimate: number; owner: Owner }
export interface ChatEntry {
  spentUsd: number; limitUsd: number; allowChat: boolean; bounceUuid: string | null;
  charges: Charge[]; jobs: Job[]; lastActiveAt: number;
}
export interface FileRecord {
  path: string; kind: string; chatKey: string;
  // Shown by media:info; optional so older records still read.
  name?: string; maker?: string; costUsd?: number; costComputed?: boolean; madeAt?: string; width?: number; height?: number; mime?: string;
  /** Sound length, shown before the audio loads. */
  durationSec?: number;
  /** The cost is a guess, shown as "about $x". */
  costApproximate?: boolean;
}
interface LedgerFile {
  v: 1; aliases: Record<string, string>; chats: Record<string, ChatEntry>; files: Record<string, FileRecord>;
}

export type ReserveResult =
  | { ok: true; chargeId: string }
  | { ok: false; reason: 'limit'; spentUsd: number; limitUsd: number; openUsd: number };

export interface LedgerOptions {
  homeRoot?: string;
  /** Full path override (tests). */
  file?: string;
  instanceId?: string;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
  /** Ms epoch; null if unknown. */
  pidStartTime?: (pid: number) => Promise<number | null>;
  /** Default now - uptime. */
  startedAt?: number;
  now?: () => number;
  /** Lock wait before refusing. */
  lockWaitMs?: number;
}

function defaultChat(now: number): ChatEntry {
  return { spentUsd: 0, limitUsd: DEFAULT_LIMIT_USD, allowChat: false, bounceUuid: null, charges: [], jobs: [], lastActiveAt: now };
}

function defaultIsPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

/** A future build's file must never be read as corrupt and replaced. */
class NewerVersionError extends Error {}

const STATES: ReadonlySet<string> = new Set(['reserved', 'sent', 'settled', 'released', 'unconfirmed']);
const isMoney = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const validOwner = (o: any): boolean => !!o && typeof o.instanceId === 'string' && typeof o.pid === 'number';

/** Not our shape = "corrupt", never "empty"; a NaN or negative amount would defeat the limit. */
function validate(j: any, now: number): LedgerFile | null {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  if (typeof j.v === 'number' && j.v !== 1) throw new NewerVersionError('The spending ledger was written by a newer version of the app; refusing to touch it.');
  if (j.v !== 1) return null;
  if (!j.chats || typeof j.chats !== 'object' || Array.isArray(j.chats)) return null;
  for (const e of Object.values<any>(j.chats)) {
    if (!e || !isMoney(e.spentUsd) || !isMoney(e.limitUsd) || !Array.isArray(e.charges)) return null;
    if (!Array.isArray(e.jobs)) e.jobs = [];
    for (const c of e.charges) {
      if (!c || typeof c.id !== 'string' || !isMoney(c.estimate) || !STATES.has(c.state) || !validOwner(c.owner)) return null;
      if (c.cost !== undefined && !isMoney(c.cost)) return null;
    }
    for (const jb of e.jobs) {
      if (!jb || typeof jb.id !== 'string' || typeof jb.chargeId !== 'string' || !isMoney(jb.estimate) || !validOwner(jb.owner)) return null;
    }
    if (typeof e.allowChat !== 'boolean') e.allowChat = false;
    if (typeof e.bounceUuid !== 'string') e.bounceUuid = null;
    // Not 0, which would prune the entry and its spend at once.
    if (typeof e.lastActiveAt !== 'number') e.lastActiveAt = now;
  }
  return { v: 1, aliases: j.aliases && typeof j.aliases === 'object' ? j.aliases : {}, chats: j.chats, files: j.files && typeof j.files === 'object' ? j.files : {} };
}
function tryParse(raw: string, now: number): LedgerFile | null {
  let j: unknown;
  try { j = JSON.parse(raw); } catch { return null; }
  return validate(j, now);
}

function assertMoney(n: number, what: string): void {
  if (!isMoney(n)) throw new Error(`Invalid ${what} amount (${String(n)}); must be a finite number of at least 0.`);
}

/** Linux /proc only; null falls back to the pid check. */
async function defaultPidStartTime(pid: number): Promise<number | null> {
  if (process.platform !== 'linux') return null;
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]); // field 22, starttime
    const btime = Number((await fs.readFile('/proc/stat', 'utf8')).match(/^btime (\d+)/m)?.[1]);
    if (!Number.isFinite(ticks) || !Number.isFinite(btime)) return null;
    return (btime + ticks / 100) * 1000; // CLK_TCK is 100 on every Linux build we ship for
  } catch { return null; }
}
const START_TOLERANCE_MS = 15_000;

export class MediaLedger {
  readonly instanceId: string;
  private readonly file: string;
  private readonly pid: number;
  private readonly alive: (pid: number) => boolean;
  private readonly startTimeOf: (pid: number) => Promise<number | null>;
  private readonly startedAt: number;
  private readonly now: () => number;
  private readonly lockWaitMs: number;
  // Own mutations run in order, so only another process makes us wait on the lock.
  private queue: Promise<unknown> = Promise.resolve();
  // Display-only; null until init(), and calls refuse until then.
  private mem: LedgerFile | null = null;

  constructor(opts: LedgerOptions = {}) {
    this.file = opts.file ?? path.join(opts.homeRoot ?? os.homedir(), '.youcoded', 'media-spend.json');
    this.instanceId = opts.instanceId ?? randomUUID();
    this.pid = opts.pid ?? process.pid;
    this.alive = opts.isPidAlive ?? defaultIsPidAlive;
    this.startTimeOf = opts.pidStartTime ?? defaultPidStartTime;
    this.startedAt = opts.startedAt ?? Date.now() - process.uptime() * 1000;
    this.now = opts.now ?? Date.now;
    this.lockWaitMs = opts.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
  }

  private get owner(): Owner { return { instanceId: this.instanceId, pid: this.pid, startedAt: this.startedAt }; }
  /** Our own instance, or a running pid with the owner's start time. */
  private async ownerAlive(o: Owner): Promise<boolean> {
    if (o.instanceId === this.instanceId) return true;
    if (!this.alive(o.pid)) return false;
    const started = await this.startTimeOf(o.pid);
    return started === null || Math.abs(started - o.startedAt) <= START_TOLERANCE_MS;
  }

  /** Release dead owners' `reserved`; mark their `sent` unconfirmed. */
  private async sweepDead(s: LedgerFile): Promise<boolean> {
    let changed = false;
    const verdicts = new Map<string, boolean>();
    const alive = async (o: Owner) => {
      const k = o.instanceId + ':' + o.pid;
      if (!verdicts.has(k)) verdicts.set(k, await this.ownerAlive(o));
      return verdicts.get(k)!;
    };
    for (const e of Object.values(s.chats)) {
      const jobCharges = new Set(e.jobs.map((j) => j.chargeId));
      for (const c of [...e.charges]) {
        if (await alive(c.owner)) continue;
        // Charges with a video job are settled by whoever adopts it.
        if (jobCharges.has(c.id)) continue;
        if (c.state === 'reserved') { this.drop(e, c.id); changed = true; }
        else if (c.state === 'sent') { c.state = 'unconfirmed'; e.spentUsd = money(e.spentUsd + c.estimate); changed = true; }
      }
    }
    return changed;
  }

  /** Load, sweep, prune. Must succeed before any paid call. */
  async init(): Promise<void> {
    await this.run(async (s) => {
      const now = this.now();
      let changed = await this.sweepDead(s);
      for (const [key, e] of Object.entries(s.chats)) {
        const pending = e.jobs.length > 0 || e.charges.some((c) => c.state === 'reserved' || c.state === 'sent' || c.state === 'unconfirmed');
        if (!pending && now - e.lastActiveAt > PRUNE_AFTER_MS) {
          delete s.chats[key];
          // An alias to a pruned entry would dangle.
          for (const [a, k] of Object.entries(s.aliases)) if (k === key) delete s.aliases[a];
          changed = true;
        }
      }
      return { write: changed, result: undefined };
    }, false);
  }

  private drop(e: ChatEntry, id: string) { e.charges = e.charges.filter((c) => c.id !== id); }

  /** The one place the file is touched: parse (else .bak, else throw), run `fn`, back up before writing. */
  private run<T>(fn: (s: LedgerFile) => { write: boolean; result: T } | Promise<{ write: boolean; result: T }>, requireLoaded = true): Promise<T> {
    // Chain whether the previous call succeeded or failed.
    const next = this.queue.then(() => this.runLocked(fn, requireLoaded), () => this.runLocked(fn, requireLoaded));
    this.queue = next.catch(() => undefined); // benign: the failure is reported to the caller of this step; the queue only needs to keep going
    return next;
  }

  private async runLocked<T>(fn: (s: LedgerFile) => { write: boolean; result: T } | Promise<{ write: boolean; result: T }>, requireLoaded = true): Promise<T> {
    if (requireLoaded && !this.mem) throw new Error('The spending ledger is not loaded yet; no paid call can start.');
    let out: { result: T; state: LedgerFile } | undefined;
    const bak = this.file + '.bak';
    const ok = await mutateFileUnderLock(this.file, async (raw) => {
      out = undefined; // per-attempt: a retried attempt must not reuse an old verdict
      const now = this.now();
      let state: LedgerFile | null = null;
      let fromBak = false;
      if (raw !== null) state = tryParse(raw, now);
      if (state === null && (raw !== null || await fs.access(bak).then(() => true, () => false))) {
        // Corrupt or vanished: .bak is the last good copy.
        let b: string | null = null;
        try { b = await fs.readFile(bak, 'utf8'); } catch { /* benign: none */ }
        state = b === null ? null : tryParse(b, now);
        fromBak = state !== null;
        if (state === null) throw new Error('The spending ledger is unreadable and has no good backup; refusing paid calls rather than guessing.');
        // Keep the corrupt file for diagnosis.
        if (raw !== null) await this.atomicSide(`${this.file}.corrupt-${now}`, raw);
      }
      if (state === null) state = { v: 1, aliases: {}, chats: {}, files: {} };
      const r = await fn(state);
      out = { result: r.result, state };
      if (!r.write) return null;
      // Never overwrite a good .bak with text found corrupt.
      if (raw !== null && !fromBak) await this.atomicSide(bak, raw);
      return JSON.stringify(state);
    }, undefined, { maxWaitMs: this.lockWaitMs });
    if (!ok) throw new Error('Could not take the spending ledger lock; refusing the call.');
    this.mem = out!.state;
    return out!.result;
  }

  /** Temp + rename. */
  private async atomicSide(target: string, text: string): Promise<void> {
    const tmp = `${target}.${process.pid}.tmp`; // per-process name: dev and built apps share this folder
    await fs.writeFile(tmp, text);
    await fs.rename(tmp, target);
  }

  // ---- display-only reads (memory copy) ----
  view(chatKey: string): ChatEntry {
    const e = this.mem?.chats[chatKey];
    return e ? structuredClone(e) : defaultChat(this.now());
  }
  aliases(): Record<string, string> { return { ...(this.mem?.aliases ?? {}) }; }
  fileInfo(mediaId: string): FileRecord | undefined { const f = this.mem?.files[mediaId]; return f ? { ...f } : undefined; }

  /** No creation: a bogus key leaves no junk. */
  private existing(s: LedgerFile, key: string): ChatEntry {
    const e = s.chats[key];
    if (!e) throw new Error(`No spending record for chat ${key}.`);
    e.lastActiveAt = this.now();
    return e;
  }
  /** Only for calls that add real state. */
  private ensure(s: LedgerFile, key: string): ChatEntry {
    const e = (s.chats[key] ??= defaultChat(this.now()));
    e.lastActiveAt = this.now();
    return e;
  }
  private find(e: ChatEntry, id: string): Charge {
    const c = e.charges.find((x) => x.id === id);
    if (!c) throw new Error(`No such charge ${id}.`);
    return c;
  }
  private openOf(e: ChatEntry): number {
    return e.charges.filter((c) => c.state === 'reserved' || c.state === 'sent').reduce((a, c) => a + c.estimate, 0);
  }

  async reserve(chatKey: string, estimate: number, account: string): Promise<ReserveResult> {
    // NaN and negatives would sail past the limit comparison.
    assertMoney(estimate, 'estimate');
    return this.run<ReserveResult>(async (s) => {
      const verdict = () => {
        const e = s.chats[chatKey] ?? defaultChat(this.now());
        const open = this.openOf(e);
        return { e, open, over: e.spentUsd + open + estimate > e.limitUsd + EPS };
      };
      let v = verdict();
      let swept = false;
      // The open charge's owner may have died since init: sweep once before refusing.
      if (v.over && v.open > 0) { swept = await this.sweepDead(s); if (swept) v = verdict(); }
      if (v.over) {
        return { write: swept, result: { ok: false as const, reason: 'limit' as const, spentUsd: v.e.spentUsd, limitUsd: v.e.limitUsd, openUsd: money(v.open) } };
      }
      const c = this.ensure(s, chatKey);
      const charge: Charge = { id: 'ch_' + randomUUID(), estimate: money(estimate), state: 'reserved', account, owner: this.owner, at: this.now() };
      c.charges.push(charge);
      return { write: true, result: { ok: true as const, chargeId: charge.id } };
    });
  }

  private transition(chatKey: string, id: string, from: ChargeState[], apply: (e: ChatEntry, c: Charge) => void): Promise<void> {
    return this.run((s) => {
      const e = this.existing(s, chatKey);
      const c = this.find(e, id);
      if (!from.includes(c.state)) throw new Error(`Charge ${id} is ${c.state}; expected ${from.join(' or ')}.`);
      apply(e, c);
      return { write: true, result: undefined };
    });
  }
  /** Written just before the request leaves, so a crash after is "unconfirmed". */
  markSent(chatKey: string, id: string) { return this.transition(chatKey, id, ['reserved'], (_e, c) => { c.state = 'sent'; }); }
  async settle(chatKey: string, id: string, cost: number): Promise<void> {
    assertMoney(cost, 'cost');
    return this.transition(chatKey, id, ['sent'], (e, c) => {
      c.state = 'settled'; c.cost = money(cost); e.spentUsd = money(e.spentUsd + cost);
      const settled = e.charges.filter((x) => x.state === 'settled');
      for (const old of settled.slice(0, Math.max(0, settled.length - KEEP_SETTLED))) this.drop(e, old.id);
    });
  }
  /** Nothing was billed. Releasing a `sent` charge needs the service to say so: no sweep, timeout or crash path may do it. */
  release(chatKey: string, id: string) { return this.transition(chatKey, id, ['reserved', 'sent'], (e, c) => this.drop(e, c.id)); }
  /** Counts at its estimate. */
  markUnconfirmed(chatKey: string, id: string) {
    return this.transition(chatKey, id, ['sent'], (e, c) => { c.state = 'unconfirmed'; e.spentUsd = money(e.spentUsd + c.estimate); });
  }
  clearUnconfirmed(chatKey: string, id: string) {
    return this.transition(chatKey, id, ['unconfirmed'], (e, c) => { e.spentUsd = money(Math.max(0, e.spentUsd - c.estimate)); this.drop(e, c.id); });
  }

  setAllowChat(chatKey: string, allow: boolean): Promise<void> {
    return this.run((s) => {
      if (!allow && !s.chats[chatKey]) return { write: false, result: undefined }; // nothing to turn off
      this.ensure(s, chatKey).allowChat = allow;
      return { write: true, result: undefined };
    });
  }
  /** The limit card's choices: the next ten $5 multiples above max(spent + open, limit). */
  limitOptions(chatKey: string): number[] {
    const e = this.view(chatKey);
    const base = Math.max(e.spentUsd + this.openOf(e), e.limitUsd);
    const first = (Math.floor(base / LIMIT_STEP_USD + EPS) + 1) * LIMIT_STEP_USD;
    return Array.from({ length: 10 }, (_, i) => first + i * LIMIT_STEP_USD);
  }
  /** Security: accepts only a value from `offered`, the list main stored with the ask, never a renderer's. */
  setLimit(chatKey: string, newLimit: number, offered: readonly number[]): Promise<void> {
    return this.run((s) => {
      if (!offered.includes(newLimit)) throw new Error('That limit was not offered.');
      if (!Number.isInteger(newLimit) || newLimit % LIMIT_STEP_USD !== 0) throw new Error(`A limit must be a whole-dollar $${LIMIT_STEP_USD} step.`);
      const e = this.ensure(s, chatKey);
      if (newLimit <= e.spentUsd + EPS || newLimit <= e.limitUsd + EPS) throw new Error('The new limit must be above the spend and the current limit.');
      e.limitUsd = newLimit;
      return { write: true, result: undefined };
    });
  }
  /** The Full Auto bounce's human-message id. */
  setBounce(chatKey: string, uuid: string | null): Promise<void> {
    return this.run((s) => {
      if (uuid === null && !s.chats[chatKey]) return { write: false, result: undefined };
      this.ensure(s, chatKey).bounceUuid = uuid;
      return { write: true, result: undefined };
    });
  }

  /** Must be awaited: a lost alias lets /clear start a second $5. */
  setAlias(claudeId: string, chatKey: string): Promise<void> {
    return this.run((s) => { s.aliases[claudeId] = chatKey; return { write: true, result: undefined }; });
  }
  /** Never pruned, so old results still open. */
  recordFile(mediaId: string, rec: FileRecord): Promise<void> {
    return this.run((s) => { s.files[mediaId] = { ...rec }; return { write: true, result: undefined }; });
  }

  // ---- video jobs ----
  async putJob(chatKey: string, job: Omit<Job, 'owner'>): Promise<void> {
    assertMoney(job.estimate, 'estimate');
    return this.run((s) => {
      const e = this.existing(s, chatKey);
      e.jobs = e.jobs.filter((j) => j.id !== job.id).concat({ ...job, owner: this.owner });
      return { write: true, result: undefined };
    });
  }
  removeJob(chatKey: string, jobId: string): Promise<void> {
    return this.run((s) => { const e = this.existing(s, chatKey); e.jobs = e.jobs.filter((j) => j.id !== jobId); return { write: true, result: undefined }; });
  }
  /** Take over dead owners' jobs and their charges. */
  adoptOrphanJobs(): Promise<Job[]> {
    return this.run(async (s) => {
      const adopted: Job[] = [];
      for (const e of Object.values(s.chats)) {
        for (const j of e.jobs) {
          if (await this.ownerAlive(j.owner)) continue;
          j.owner = this.owner;
          const c = e.charges.find((x) => x.id === j.chargeId);
          if (c) c.owner = this.owner;
          adopted.push({ ...j });
        }
      }
      return { write: adopted.length > 0, result: adopted };
    });
  }
}

// Chat key resolution, pure.
export interface ResolveInput {
  /** 'spawn' = session starting; 'session-start' = Claude Code's hook reported a conversation id. */
  event: 'spawn' | 'session-start';
  claudeId?: string;
  /** Claude Code's SessionStart `source`: startup | resume | clear | compact. */
  source?: string;
  currentKey?: string | null;
  aliases: Record<string, string>;
  /** The /clear test when `source` is missing. */
  transcriptEmpty?: boolean;
}
export interface ResolveResult {
  chatKey: string | null;
  /** Write (awaited) before relying on the key. */
  alias?: { claudeId: string; chatKey: string };
  warning?: string;
}

export function resolveChatKey(i: ResolveInput): ResolveResult {
  const id = i.claudeId;
  // No key yet: the call refuses.
  if (i.event === 'spawn') return { chatKey: id ? (i.aliases[id] ?? id) : (i.currentKey ?? null) };
  if (!id) return { chatKey: i.currentKey ?? null };
  // First id seen becomes the key (or its alias target).
  if (!i.currentKey) return { chatKey: i.aliases[id] ?? id };
  if (id === i.currentKey || i.aliases[id] === i.currentKey) return { chatKey: i.currentKey };
  const link = { claudeId: id, chatKey: i.currentKey };
  if (i.source === 'clear') return { chatKey: i.currentKey, alias: link };
  if (i.source === 'resume') return { chatKey: i.currentKey }; // in-session /resume: no inheritance
  if (i.source === 'startup' || i.source === 'compact') return { chatKey: i.currentKey };
  // Missing/unknown source: only an empty new transcript is provably a /clear.
  if (i.transcriptEmpty) return { chatKey: i.currentKey, alias: link };
  return { chatKey: i.currentKey, warning: `SessionStart with unknown source "${i.source ?? ''}" and a non-empty transcript; not aliased.` };
}
