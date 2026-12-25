// The durable, per-parent record of every specialist delegation: one sidecar JSON
// per parent session, written only through NativeHome.mutateJson (dev and built app
// can share one home dir). Background reports must survive a restart.
//
// A CLAIM IS A LEASE, NOT A DELIVERY: claimUndelivered() only stamps claimedBy;
// delivered stays false until the injected turn has actually run. A dead owner's
// lease never blocks redelivery.
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { NativeHome } from '../../native-home';
import { log } from '../../logger';
// nativeStoreSlug, never ccProjectSlug: an app-private sidecar takes the frozen
// native-store slug like every file under sessions/ (slug-encoding.ts).
import { nativeStoreSlug } from '../../slug-encoding';
import { SPECIALIST_NOTE_MAX_CHARS } from './limits';
import type { SpecialistNote, SpecialistRunView } from '../../../shared/types';

export type OwnerStamp = { pid: number; instanceId: string };

export interface DelegationRecord {
  childId: string;
  parentToolCallId: string;
  agentType: string;
  title: string;
  workDir: string;
  description: string;
  background: boolean;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  /** Interrupted by a close, quit or crash, not by a Stop: only these are reported to the assistant on reopen. */
  cutOff?: boolean;
  startedAt: number;
  endedAt?: number;
  steps?: number;
  /** Unformatted body, capped at RAW_REPORT_CAP_CHARS. */
  rawReport?: string;
  /** Spill file, written when the body exceeds the ledger cap or a delivery budget. */
  reportPath?: string;
  /** For 'failed': the real thrown message, never a guessed cause. */
  failureText?: string;
  /** Flipped only after the injected turn has actually run. */
  delivered: boolean;
  /** Stamped strictly BEFORE runNotice(). Tells a claim that never reached the parent
  *  (safe to retry) from one already shown whose confirm write failed. */
  injectionAttempted?: boolean;
  /** Delivery lease: does not mean delivered, or that the holder is alive. */
  claimedBy?: OwnerStamp;
  claimedAt?: number;
  /** Exact delivery lease, distinct across generations in one process. Optional on disk. */
  deliveryClaimId?: string;
  /** Receipt for a resume's atomic steer take; never authority to restore a whole old row. */
  missedSteerTakeId?: string;
  owner: OwnerStamp;
  missedSteers: string[];
  stale?: boolean;
  /** Mid-run steers, in order. May be absent on disk: treat as empty. */
  notes?: SpecialistNote[];
  /** Which model actually ran it, once resolved. */
  model?: SpecialistRunView['model'];
  /** Hash of the definition file the child was spawned from, i.e. what the user saw
  *  and consented to. Must be recorded: a task_id resume rebuilds the child from the
  *  LIVE file, so an edited read-only helper would otherwise resume write-capable
  *  with no card. Absent (built-in, older rows) means nothing to check. */
  definitionFingerprint?: string;
  /** 1 for the original hire, +1 per task_id resume. Absent = 1. */
  runNumber?: number;
  /** The Task call carrying the live run (the resume call after a resume).
   *  Absent = parentToolCallId. */
  activeToolCallId?: string;
  /** When the newest run started, for a resume. */
  resumedAt?: number;
}

// The ledger is rewritten whole on every change, so report bodies are capped here.
// The full text survives in the child's transcript and at reportPath.
export const RAW_REPORT_CAP_CHARS = 64_000;

// Parked (undelivered) steers live in the same file, so bound both each entry's
// length and the count. Oldest are dropped: 50 undrained means the child is not
// coming back. Clamped on write only; oversized rows on disk stay readable.
export const MISSED_STEERS_MAX_ENTRIES = 50;

/** Applies both `missedSteers` bounds. Call only INSIDE a mutate callback. */
function boundMissedSteers(existing: string[], added: string[]): string[] {
  return [...existing, ...added.map((s) => s.slice(0, SPECIALIST_NOTE_MAX_CHARS))]
    .slice(-MISSED_STEERS_MAX_ENTRIES);
}

const FILE_VERSION = 1 as const;
interface LedgerFile { v: 1; delegations: DelegationRecord[] }
const EMPTY: LedgerFile = { v: FILE_VERSION, delegations: [] };

// This process's identity: instanceId recognizes ourselves without a syscall,
// pid is the fallback for other processes.
export const OWNER: OwnerStamp = { pid: process.pid, instanceId: randomUUID() };

/**
* Is the process that stamped `owner` still around? Own instanceId, else
* `process.kill(pid, 0)`. PID reuse is an accepted risk: worst case is one stale
* `running` row, never a lost report.
*/
export function isOwnerAlive(owner: OwnerStamp): boolean {
  if (owner.instanceId === OWNER.instanceId) return true;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Fired after a write that changed records; `changed` is only the touched ones. */
export type LedgerChangeListener = (parentCwd: string, parentId: string, changed: DelegationRecord[]) => void;

export class DelegationLedger {
  // A failed rollback still proves nothing was injected. Keep that proof until a
  // later locked write; never retry arbitrary attempted reports.
  private unstartedRollbacks = new Map<string, Map<string, { claimId: string | undefined; cancelled: boolean }>>();
  private rejectedSteerTakes = new Map<string, Map<string, { childId: string; steers: string[] }>>();
  // Constructor-only, so no write can happen before the listener is set.
  constructor(private home: NativeHome, private onChange?: LedgerChangeListener) {}

  private relPath(parentCwd: string, parentId: string): string {
    return path.join('sessions', nativeStoreSlug(parentCwd), `${parentId}.delegations.json`);
  }

  /** A missing, corrupt or wrong-shape file reads as empty; the next write heals it. */
  private coerce(cur: unknown): LedgerFile {
    return cur && Array.isArray((cur as LedgerFile).delegations) ? (cur as LedgerFile) : EMPTY;
  }

  /** Every write funnels through here so the change listener sees each one.
  *  Changed = records whose object identity differs. */
  private async mutate(parentCwd: string, parentId: string, fn: (data: LedgerFile) => LedgerFile): Promise<void> {
    let before: DelegationRecord[] = []; let after: DelegationRecord[] | undefined;
    const key = this.relPath(parentCwd, parentId);
    const pending = new Map(this.unstartedRollbacks.get(key));
    const rejectedTakes = new Map(this.rejectedSteerTakes.get(key));
    await this.home.mutateJson(key, (cur) => {
      let data = this.coerce(cur); before = data.delegations;
      if (pending.size) data = { ...data, delegations: data.delegations.map(record => {
        const rollback = pending.get(JSON.stringify([record.childId, record.deliveryClaimId]));
        if (!rollback || record.delivered || record.claimedBy?.instanceId !== OWNER.instanceId || record.deliveryClaimId !== rollback.claimId) return record;
        rollback.cancelled = true;
        return { ...record, injectionAttempted: undefined, claimedBy: undefined, claimedAt: undefined, deliveryClaimId: undefined };
      }) };
      if (rejectedTakes.size) data = { ...data, delegations: data.delegations.map(record => {
        const take = record.missedSteerTakeId ? rejectedTakes.get(record.missedSteerTakeId) : undefined;
        if (!take || take.childId !== record.childId) return record;
        // Roll back the packet only: keep steers another writer appended and never
        // overwrite its newer run. The usual newest-steers cap still applies.
        return { ...record, missedSteers: boundMissedSteers(take.steers, record.missedSteers), missedSteerTakeId: undefined,
          ...(record.status === 'running' && record.owner.instanceId === OWNER.instanceId ? { status: 'interrupted' as const, endedAt: Date.now() } : {}) };
      }) };
      const next = fn(data); after = next.delegations; return next;
    });
    // Commit-then-throw keeps the intent; exact claim identity makes replay safe if
    // another ledger claimed a newer generation meanwhile.
    const current = this.unstartedRollbacks.get(key);
    for (const [childId, intent] of pending) if (current?.get(childId) === intent) current.delete(childId);
    if (current?.size === 0) this.unstartedRollbacks.delete(key);
    const takes = this.rejectedSteerTakes.get(key);
    for (const [token, take] of rejectedTakes) if (takes?.get(token) === take) takes.delete(token);
    if (takes?.size === 0) this.rejectedSteerTakes.delete(key);
    if (!after || !this.onChange) return;
    const changed = after.filter((d, i) => before[i] !== d);
    if (changed.length > 0) {
      // A failing subscriber is not a failed disk commit: never make callers repeat a
      // destructive take.
      try { this.onChange(parentCwd, parentId, changed); }
      catch (error) { log('WARN', 'DelegationLedger', 'ledger notification failed after successful write', { parentId, error: String(error) }); }
    }
  }

  async recordStart(parentCwd: string, parentId: string, rec: DelegationRecord): Promise<void> {
    await this.mutate(parentCwd, parentId, (data) => {
      return { v: FILE_VERSION, delegations: [...data.delegations, rec] };
    });
  }

  /**
  * `appendSteers` goes in the SAME write as `patch`: two writes could leave the
  * record completed with its steers lost. A rejection can still follow a commit
  * (lock cleanup), so never assume disk is unchanged after a throw.
  */
  async update(parentCwd: string, parentId: string, childId: string, patch: Partial<DelegationRecord>, appendSteers: string[] = []): Promise<void> {
    // Capped at completion, the only place a full report body arrives.
    const cappedPatch: Partial<DelegationRecord> =
      patch.rawReport !== undefined && patch.rawReport.length > RAW_REPORT_CAP_CHARS
        ? { ...patch, rawReport: patch.rawReport.slice(0, RAW_REPORT_CAP_CHARS) }
        : patch;
    await this.mutate(parentCwd, parentId, (data) => {
      return {
        v: FILE_VERSION,
        delegations: data.delegations.map((d) => {
          if (d.childId !== childId) return d;
          const merged = { ...d, ...cappedPatch };
          return appendSteers.length > 0 ? { ...merged, missedSteers: boundMissedSteers(d.missedSteers, appendSteers) } : merged;
        }),
      };
    });
  }

  listFor(parentCwd: string, parentId: string): DelegationRecord[] {
    return this.coerce(this.home.readJson(this.relPath(parentCwd, parentId))).delegations;
  }

  /**
  * update() applied only while status is still 'running'. A parent teardown writes
  * 'interrupted' while the child's abort writes 'failed'; 'interrupted' is the cause
  * and must win in either order, so only the failure write is conditional.
  * `appendSteers` is applied regardless of status: a drained steer is real.
  */
  async updateIfRunning(parentCwd: string, parentId: string, childId: string, patch: Partial<DelegationRecord>, appendSteers: string[] = []): Promise<void> {
    await this.mutate(parentCwd, parentId, (data) => {
      return {
        v: FILE_VERSION,
        delegations: data.delegations.map((d) => {
          if (d.childId !== childId) return d;
          const patched = d.status === 'running' ? { ...d, ...patch } : d;
          return appendSteers.length > 0 ? { ...patched, missedSteers: boundMissedSteers(d.missedSteers, appendSteers) } : patched;
        }),
      };
    });
  }

  /**
  * Append to `missedSteers` from the value read INSIDE the lock, so concurrent
  * writers only ever add. `note` (the user-facing record of a parked steer) goes in
  * the same write. Calling with `[]` is a harmless merge.
  */
  async appendMissedSteers(parentCwd: string, parentId: string, childId: string, steers: string[], note?: SpecialistNote): Promise<void> {
    if (steers.length === 0) return;
    await this.mutate(parentCwd, parentId, (data) => {
      return {
        v: FILE_VERSION,
        delegations: data.delegations.map((d) => {
          if (d.childId !== childId) return d;
          const withSteers = { ...d, missedSteers: boundMissedSteers(d.missedSteers, steers) };
          return note ? { ...withSteers, notes: [...(d.notes ?? []), note] } : withSteers;
        }),
      };
    });
  }

  /** Note for a steer that was delivered live (nothing parked). */
  async appendNote(parentCwd: string, parentId: string, childId: string, note: SpecialistNote): Promise<void> {
    await this.mutate(parentCwd, parentId, (data) => {
      return {
        v: FILE_VERSION,
        delegations: data.delegations.map((d) => (d.childId === childId ? { ...d, notes: [...(d.notes ?? []), note] } : d)),
      };
    });
  }

  /**
  * Read and clear `missedSteers` (and apply `patch`, e.g. status back to 'running')
  * in ONE write: a separate clear would wipe a steer landing in between, and a
  * separate status write could throw after the steers were already gone. The take
  * token lets a resume that never started restore its packet. Same-process recovery
  * only, not crash-proof.
  */
  async takeMissedSteers(parentCwd: string, parentId: string, childId: string, patch: Partial<DelegationRecord> = {}): Promise<string[]> {
    const token = randomUUID();
    let taken: string[] = [];
    try {
      await this.mutate(parentCwd, parentId, data => ({ ...data, delegations: data.delegations.map(record => {
        if (record.childId !== childId) return record;
        taken = [...record.missedSteers];
        return { ...record, ...patch, missedSteers: [], missedSteerTakeId: token };
      }) }));
      return taken;
    } catch (error) {
      // runDelegation has not begun, so only this exact packet is safe to restore.
      const key = this.relPath(parentCwd, parentId);
      const pending = this.rejectedSteerTakes.get(key) ?? new Map();
      pending.set(token, { childId, steers: taken });
      this.rejectedSteerTakes.set(key, pending);
      try { await this.mutate(parentCwd, parentId, data => data); }
      catch (rollbackError) { log('WARN', 'DelegationLedger', 'resume steer rollback pending for a later write', { parentId, childId, error: String(rollbackError) }); }
      throw error;
    }
  }

  /**
  * update() skipped only when the record is already 'completed'. For teardown's
  * 'interrupted' writes: one landing just after completion would strand the report,
  * since delivery never looks at 'interrupted'. 'failed' is deliberately not guarded
  * (there it is only a symptom of the teardown).
  */
  async updateUnlessCompleted(parentCwd: string, parentId: string, childId: string, patch: Partial<DelegationRecord>): Promise<void> {
    await this.mutate(parentCwd, parentId, (data) => {
      return {
        v: FILE_VERSION,
        delegations: data.delegations.map((d) => (d.childId === childId && d.status !== 'completed' ? { ...d, ...patch } : d)),
      };
    });
  }

  async claimUndelivered(parentCwd: string, parentId: string): Promise<DelegationRecord | null> {
    let claimed: DelegationRecord | null = null;
    await this.mutate(parentCwd, parentId, (data) => {
      // Eligible: completed or failed, undelivered, never injection-attempted, and the
      // lease is free: unclaimed, held by a dead owner, or stamped by THIS process (a
      // claim write can commit and still throw, leaving a lease nobody can release; only
      // one delivery pass per parent runs at a time).
      // `!d.injectionAttempted` gates all three: once runNotice() may have run,
      // reclaiming would show the same report twice.
      // `d.background`: a foreground outcome is already the Task tool result, yet a
      // failed one stays delivered:false forever. Gate here so no caller can
      // deliver it again.
      const eligible = data.delegations.filter(
        (d) => d.background && (d.status === 'completed' || d.status === 'failed') && !d.delivered && !d.injectionAttempted &&
          (!d.claimedBy || d.claimedBy.instanceId === OWNER.instanceId || !isOwnerAlive(d.claimedBy))
      );
      if (eligible.length === 0) return data;
      const target = eligible.reduce((oldest, d) => (d.startedAt < oldest.startedAt ? d : oldest));
      // Stamps the lease only; confirmDelivered alone may set delivered.
      claimed = { ...target, claimedBy: OWNER, claimedAt: Date.now(), deliveryClaimId: randomUUID() };
      return {
        v: FILE_VERSION,
        delegations: data.delegations.map((d) => (d.childId === target.childId ? claimed! : d)),
      };
    });
    return claimed;
  }

  /** Call strictly BEFORE runNotice(). If this write throws, the caller logs and
  *  delivers anyway: a lost report is worse than a duplicate. Known residual: if it
  *  truly did not land and confirmDelivered also fails, the report repeats once. */
  async markInjectionAttempted(parentCwd: string, parentId: string, childId: string, runNumber?: number): Promise<void> {
    if (runNumber !== undefined) await this.updateForRun(parentCwd, parentId, childId, runNumber, { injectionAttempted: true });
    else await this.update(parentCwd, parentId, childId, { injectionAttempted: true });
  }

  /** update() only if the row is still this run (a resume reuses it). Compared inside
   *  the lock, so an old delivery can never mark its replacement delivered. */
  async updateForRun(parentCwd: string, parentId: string, childId: string, runNumber: number, patch: Partial<DelegationRecord>): Promise<void> {
    await this.mutate(parentCwd, parentId, data => ({
      v: FILE_VERSION,
      delegations: data.delegations.map(d => d.childId === childId && (d.runNumber ?? 1) === runNumber ? { ...d, ...patch } : d),
    }));
  }

  async confirmDelivered(parentCwd: string, parentId: string, childId: string, runNumber?: number): Promise<void> {
    // Only now is it true the report was delivered, and only for the run that was injected.
    if (runNumber !== undefined) await this.updateForRun(parentCwd, parentId, childId, runNumber, { delivered: true });
    else await this.update(parentCwd, parentId, childId, { delivered: true });
  }

  /** Call ONLY before runNotice/spliceNotice: no model/history injection may have begun. */
  async cancelUnstartedInjection(parentCwd: string, parentId: string, childId: string, claimId?: string): Promise<boolean> {
    const key = this.relPath(parentCwd, parentId);
    const pending = this.unstartedRollbacks.get(key) ?? new Map();
    const intent = { claimId, cancelled: false };
    pending.set(JSON.stringify([childId, claimId]), intent);
    this.unstartedRollbacks.set(key, pending);
    await this.mutate(parentCwd, parentId, data => data);
    return intent.cancelled;
  }

  /** Cleanup uses a snapshot only as a comparison token, never as write authority. */
  async reconcileOwner(parentCwd: string, parentId: string, snapshot: DelegationRecord): Promise<void> {
    await this.mutate(parentCwd, parentId, data => ({ ...data, delegations: data.delegations.map(record => {
      if (record.childId !== snapshot.childId) return record;
      let next = record;
      // WHY: another process may have resumed/reclaimed between the read and this lock.
      if (snapshot.status === 'running' && record.status === 'running' && record.owner.instanceId === snapshot.owner.instanceId
        && record.startedAt === snapshot.startedAt && !isOwnerAlive(record.owner)) next = { ...next, status: 'interrupted', endedAt: Date.now(), cutOff: true };
      if (snapshot.claimedBy && record.claimedBy?.instanceId === snapshot.claimedBy.instanceId
        && record.deliveryClaimId === snapshot.deliveryClaimId && !isOwnerAlive(record.claimedBy)) {
        next = { ...next, claimedBy: undefined, claimedAt: undefined, deliveryClaimId: undefined };
      }
      return next;
    }) }));
  }

  async releaseClaim(parentCwd: string, parentId: string, childId: string, expectedClaimId?: string): Promise<void> {
    // Explicit undefined so the patch overwrites the lease on disk (stringify drops it).
    await this.mutate(parentCwd, parentId, data => ({ ...data, delegations: data.delegations.map(record =>
      record.childId !== childId || (expectedClaimId !== undefined && record.deliveryClaimId !== expectedClaimId) ? record
        : { ...record, claimedBy: undefined, claimedAt: undefined, deliveryClaimId: undefined }) }));
  }
}

/** The renderer's view of a record, without delivery bookkeeping. Fields are picked
*  explicitly so the omitted set is visible. */
/**
* Monotonic `seq` stamp, global so ties within a millisecond cannot drop an update.
* Time-seeded: a phone or window still connected across a restart keeps its old
* stamps, and a counter from 0 would freeze its cards.
*/
let runViewSeq = Date.now() * 1000;
function nextRunViewSeq(): number {
  runViewSeq = Math.max(runViewSeq + 1, Date.now() * 1000);
  return runViewSeq;
}

/** `held`: the parent's deliveries are held after a Stop; only affects `reportPending`. */
export function toRunView(rec: DelegationRecord, opts: { held?: boolean } = {}): SpecialistRunView {
  const runNumber = rec.runNumber ?? 1;
  // Until confirmDelivered, the assistant has not read a background report.
  const reportPending = rec.background && !rec.delivered && (rec.status === 'completed' || rec.status === 'failed')
    ? (opts.held ? 'held-after-stop' as const : 'waiting-for-turn' as const)
    : undefined;
  return {
    seq: nextRunViewSeq(),
    childId: rec.childId,
    parentToolCallId: rec.parentToolCallId,
    agentType: rec.agentType,
    title: rec.title,
    description: rec.description,
    background: rec.background,
    status: rec.status,
    startedAt: rec.startedAt,
    endedAt: rec.endedAt,
    steps: rec.steps,
    stale: rec.stale,
    model: rec.model,
    notes: rec.notes,
    runNumber,
    activeToolCallId: rec.activeToolCallId ?? rec.parentToolCallId,
    resumedAt: rec.resumedAt,
    // After a resume the original card's report is from an earlier run, unless a
    // background run's report was folded onto that card.
    reportStale: runNumber > 1 && !(rec.background && rec.delivered),
    reportPending,
  };
}
