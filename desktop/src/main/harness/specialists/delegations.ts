/** A chat's helpers: hiring, resuming, steering, stopping, and recording each run's outcome and spend. The host owns
 *  the child sessions and slots. */
import * as path from 'path';
import type { SpecialistRunView, SpecialistsEvent } from '../../../shared/types';
import type { ModelBinding } from '../../../shared/provider-types';
import type { LiveEntry } from '../native-session-host';
import type { NativeHome } from '../../native-home';
import { log } from '../../logger';
import { nativeStoreSlug } from '../../slug-encoding';
import { costForUsage } from '../pricing';
import type { SessionStore } from '../session-store';
import type { SpecialistReservation, SpecialistSpawnOpts, SpecialistManageOutcome, SpecialistResumeOutcome } from '../tools/types';
import { OWNER, RAW_REPORT_CAP_CHARS, toRunView, type DelegationRecord } from './delegation-ledger';
import { runSpecialistTurns, type ChildRunHost, type SpecialistRunResult, type SpecialistRunError } from './child-run';
import type { ParentDeliveries } from './parent-deliveries';
import { formatSpecialistReport, SPECIALIST_REPORT_SPILL_SUBDIR } from './report';
import type { SpecialistCatalog } from './catalog';
import type { SpecialistDefinition } from './registry';
import { SPECIALIST_NOTE_MAX_CHARS, SPECIALIST_IDLE_STALE_MS } from './limits';

/** Retries of a failed outcome write; async, so a busy lock never holds up the Task call. */
const OUTCOME_RETRY_DELAYS_MS: readonly number[] = [500, 2_000, 8_000];

/** Newest records replayed to a screen. */
const SPECIALIST_REPLAY_MAX_RECORDS = 500;

export interface DelegationHost extends ChildRunHost {
  entryReady(entry: LiveEntry): boolean;
  isChildOf(parentId: string, childId: string): boolean;
  createChild(parentId: string, opts: {
    specialist: SpecialistDefinition; prompt: string; workDir: string; parentToolCallId: string; binding?: ModelBinding;
  }): Promise<{ childId: string; title: string }>;
  reopenChild(parent: LiveEntry, args: {
    parentId: string; childId: string; workDir: string; title: string; specialist: SpecialistDefinition;
    binding: ModelBinding; parentToolCallId: string; reservation: SpecialistReservation;
  }): Promise<void>;
  bindReservation(token: SpecialistReservation, childId: string): void;
  releaseReservation(token: SpecialistReservation): void;
  destroy(sessionId: string): Promise<void>;
  interrupt(sessionId: string): boolean;
  emit(event: SpecialistsEvent): void;
  store: SessionStore;
  nativeHome?: NativeHome;
  specialistCatalog: SpecialistCatalog;
  deliveries: ParentDeliveries;
}

export class Delegations {
  /** A field so tests can shorten it. */
  private outcomeRetryDelaysMs: readonly number[] = OUTCOME_RETRY_DELAYS_MS;
  /** Final statuses that could not be written, by childId (see runViewFor). */
  private readonly unwrittenOutcomes = new Map<string, Partial<DelegationRecord>>();

  constructor(private host: DelegationHost) {}

  private report(parentId: string, input: Parameters<typeof formatSpecialistReport>[1]): { text: string; reportPath?: string } {
    return formatSpecialistReport({ nativeHome: this.host.nativeHome, parent: this.host.get(parentId) }, input);
  }

  private runSpecialist(childId: string, prompt: string): Promise<SpecialistRunResult> {
    return runSpecialistTurns(this.host, childId, prompt);
  }

  /** The own-helpers-only gate. Falls back to the ledger for finished ones. Null covers both "no such helper" and
   *  "another chat's", so a refusal leaks neither. */
  private locateOwnChild(
    parentId: string, childId: string,
  ): { live: true; entry: LiveEntry; record?: DelegationRecord } | { live: false; record: DelegationRecord } | null {
    const parentCwd = this.host.get(parentId)?.cwd;
    const record = this.host.ledger && parentCwd ? this.host.ledger.listFor(parentCwd, parentId).find((r) => r.childId === childId) : undefined;
    if (this.host.isChildOf(parentId, childId)) {
      return { live: true, entry: this.host.get(childId)!, record };
    }
    return record ? { live: false, record } : null;
  }

  /** The helper's title and brief from the ledger, else the header's title; a brief is never invented. */
  private titleAndDescriptionFor(childId: string, childCwd: string, record?: DelegationRecord): { title: string; description?: string } {
    if (record) return { title: record.title, description: record.description };
    return { title: this.host.store.readHeader(childId, childCwd)?.title ?? childId };
  }

  /** Steers a running own helper. Between turns the text is parked in `missedSteers` (appended under the ledger's lock)
   *  for a resume. The note and the park are one write. */
  steerSpecialist(parentId: string, childId: string, text: string, from: 'user' | 'assistant' = 'assistant'): SpecialistManageOutcome {
    const loc = this.locateOwnChild(parentId, childId);
    if (!loc) return { status: 'not-yours' };
    if (!loc.live) return { status: 'not-running', agentType: loc.record.agentType };
    const { entry, record } = loc;
    // Delivery is not clamped; only the saved copy is.
    const delivered = entry.session.postSteer(text);
    const parentCwd = this.host.get(parentId)?.cwd;
    if (this.host.ledger && parentCwd) {
      // Saved notes are capped here for every caller, since the ledger is rewritten whole. The model's note is
      // shortened with a marker; a person is told instead (steerFromUser).
      const CLAMP_MARK = ' … (cut short — the note was too long to save in full)';
      const recordedText = text.length > SPECIALIST_NOTE_MAX_CHARS
        ? text.slice(0, SPECIALIST_NOTE_MAX_CHARS - CLAMP_MARK.length) + CLAMP_MARK
        : text;
      const note = { text: recordedText, from, at: Date.now() };
      if (delivered) {
        void this.host.ledger.appendNote(parentCwd, parentId, childId, note).catch((err) => {
          log('ERROR', 'NativeSessionHost', 'failed to record a steer note in the ledger', { childId, parentId, error: String(err) });
        });
      } else {
        void this.host.ledger.appendMissedSteers(parentCwd, parentId, childId, [text], note).catch((err) => {
          log('ERROR', 'NativeSessionHost', 'failed to record a missed steer in the ledger', { childId, parentId, error: String(err) });
        });
      }
    }
    const { title, description } = this.titleAndDescriptionFor(childId, entry.cwd, record);
    return { status: 'ok', title, description };
  }

  /** The card's "send a note". Never throws; each refusal is a sentence shown as is. */
  steerFromUser(parentId: string, childId: string, text: string): { ok: true } | { ok: false; error: string } {
    const t = text.trim();
    if (!t) return { ok: false, error: 'The note is empty.' };
    if (t.length > SPECIALIST_NOTE_MAX_CHARS) {
      return {
        ok: false,
        error: `Notes are limited to ${SPECIALIST_NOTE_MAX_CHARS.toLocaleString()} characters — this one is ${t.length.toLocaleString()}.`,
      };
    }
    const outcome = this.steerSpecialist(parentId, childId, t, 'user');
    if (outcome.status === 'not-yours') return { ok: false, error: 'That helper isn’t part of this conversation.' };
    if (outcome.status === 'not-running') return { ok: false, error: 'This helper has already finished, so a note can’t reach it.' };
    return { ok: true };
  }

  /** The card's "stop this helper". */
  interruptFromUser(parentId: string, childId: string): { ok: true } | { ok: false; error: string } {
    const outcome = this.interruptSpecialist(parentId, childId);
    if (outcome.status === 'not-yours') return { ok: false, error: 'That helper isn’t part of this conversation.' };
    if (outcome.status === 'not-running') return { ok: false, error: 'This helper has already finished.' };
    return { ok: true };
  }

  /** Writes 'interrupted' before aborting, so it wins over the run's own failure write. The run tears the helper down
   *  and whoever reserved the slot releases it. */
  interruptSpecialist(parentId: string, childId: string): SpecialistManageOutcome {
    const loc = this.locateOwnChild(parentId, childId);
    if (!loc) return { status: 'not-yours' };
    if (!loc.live) return { status: 'not-running', agentType: loc.record.agentType };
    const { entry, record } = loc;
    const { title, description } = this.titleAndDescriptionFor(childId, entry.cwd, record);
    const parentCwd = this.host.get(parentId)?.cwd;
    if (this.host.ledger && parentCwd) {
      // updateUnlessCompleted: a finished run's report must not be overwritten, or it is never delivered.
      void this.host.ledger.updateUnlessCompleted(parentCwd, parentId, childId, { status: 'interrupted', endedAt: Date.now() })
        .catch((err) => log('ERROR', 'NativeSessionHost', 'failed to record an explicit specialist interrupt in the ledger', { childId, parentId, error: String(err) }));
    }
    this.host.interrupt(childId);
    return { status: 'ok', title, description };
  }

  /** Resumes a finished or interrupted own helper from its own transcript, against today's roster. Reuses its one
   *  ledger row (lookups assume one per child). */
  async resumeSpecialist(parentId: string, opts: {
    childId: string; prompt: string; background?: boolean; parentToolCallId: string; reservation: SpecialistReservation;
  }): Promise<SpecialistResumeOutcome> {
    const parent = this.host.get(parentId);
    if (!parent) throw new Error(`Cannot resume a specialist: parent session ${parentId} is not live.`);
    if (!this.host.entryReady(parent)) throw new Error('The parent conversation has not finished starting.');

    const loc = this.locateOwnChild(parentId, opts.childId);
    if (!loc) return { status: 'not-yours' };
    if (loc.live) return { status: 'still-running' };
    const { record } = loc;
    const workDir = record.workDir;
    const header = await this.host.store.readHeaderAsync(opts.childId, workDir);
    if (!header) throw new Error(`Cannot resume specialist ${opts.childId}: its transcript could not be read.`);
    const agentType = header.agentType ?? record.agentType;
    // Resolved against the parent's folder roster.
    const specialist = this.host.specialistCatalog.roster(parent.cwd).resolve(agentType);
    if (!specialist) throw new Error(`Cannot resume specialist ${opts.childId}: its specialist type "${agentType}" is no longer available (it may have been removed from the roster).`);

    // Security: consent was for the definition as it was at hire, and a resume shows no card, so a changed definition
    // is refused. Rows with no fingerprint pass.
    if (record.definitionFingerprint && specialist.fingerprint
        && record.definitionFingerprint !== specialist.fingerprint) {
      return { status: 'definition-changed', agentType };
    }

    const binding = header.binding;
    const title = header.title ?? record.title;
    await this.host.reopenChild(parent, {
      parentId, childId: opts.childId, workDir, title, specialist, binding,
      parentToolCallId: opts.parentToolCallId, reservation: opts.reservation,
    });

    // Parked steers join the new brief. Taken and marked running under one lock, after wiring; the ledger keeps the
    // packet for rollback, so never restore a stale snapshot.
    this.unwrittenOutcomes.delete(opts.childId);
    let missedSteers: string[];
    if (this.host.ledger && parent.cwd) {
      try {
        missedSteers = await this.host.ledger.takeMissedSteers(parent.cwd, parentId, opts.childId, {
          status: 'running', startedAt: Date.now(), endedAt: undefined, failureText: undefined,
          delivered: false, background: !!opts.background,
          // The row is shared with the last run, so its per-run fields are cleared with explicit `undefined`. A
          // leftover `injectionAttempted` would block this run's report forever.
          injectionAttempted: undefined, reportPath: undefined, rawReport: undefined,
          steps: undefined, stale: undefined, claimedBy: undefined, claimedAt: undefined,
          // parentToolCallId stays (the original card); live activity goes to the resume call's card.
          runNumber: (record.runNumber ?? 1) + 1,
          activeToolCallId: opts.parentToolCallId,
          resumedAt: Date.now(),
        });
      } catch (err) {
        // No turn started, so only the live session is torn down; the ledger recovers the steers.
        try { await this.host.destroy(opts.childId); } catch (destroyErr) {
          log('ERROR', 'NativeSessionHost', 'specialist teardown failed after a resume ledger-flip failure', { childId: opts.childId, parentId, error: String(destroyErr) });
        }
        throw err;
      }
    } else {
      missedSteers = record.missedSteers ?? [];
    }

    const steerLines = missedSteers.map((s) => `<steer>\n${s}\n</steer>`);
    const prompt = steerLines.length > 0 ? `${steerLines.join('\n')}\n\n${opts.prompt}` : opts.prompt;

    const spawnOptsLike: SpecialistSpawnOpts = {
      specialist, binding, prompt, workDir, parentToolCallId: opts.parentToolCallId,
      token: opts.reservation, description: record.description,
    };

    if (opts.background) {
      this.runBackgroundDelegation(parentId, opts.childId, title, spawnOptsLike, opts.reservation);
      return { status: 'ok-background', childId: opts.childId, title };
    }

    const run = await this.runDelegation(parentId, opts.childId, title, spawnOptsLike);
    const { text: report, reportPath } = this.report(parentId, { parentId, childId: opts.childId, specialist, title, body: run.report });
    if (this.host.ledger && parent.cwd) {
      if (reportPath) {
        try {
          await this.host.ledger.update(parent.cwd, parentId, opts.childId, { reportPath });
        } catch (ledgerErr) {
          log('ERROR', 'NativeSessionHost', 'failed to record a truncation-time spill path for a resumed specialist — the report is still returned to the caller', { childId: opts.childId, parentId, error: String(ledgerErr) });
        }
      }
      try {
        await this.host.ledger.confirmDelivered(parent.cwd, parentId, opts.childId);
      } catch (ledgerErr) {
        log('ERROR', 'NativeSessionHost', 'failed to mark a resumed specialist delivered in the ledger — the report is still returned to the caller', { childId: opts.childId, parentId, error: String(ledgerErr) });
      }
    }
    return { status: 'ok', childId: opts.childId, report };
  }

  /** Records the hire. If the write throws, nothing else owns the new child yet, so tear it down. */
  private async recordDelegationStart(
    parentId: string, childId: string, title: string, opts: SpecialistSpawnOpts, background: boolean,
  ): Promise<void> {
    const parentCwd = this.host.get(parentId)?.cwd;
    if (!this.host.ledger || !parentCwd) return;
    try {
      // A crash after this still leaves a 'running' row.
      await this.host.ledger.recordStart(parentCwd, parentId, {
        childId,
        parentToolCallId: opts.parentToolCallId,
        agentType: opts.specialist.id,
        // So a resume can refuse a changed definition.
        definitionFingerprint: opts.specialist.fingerprint,
        title,
        workDir: opts.workDir,
        // The parent's own brief, repeated in the report's preamble.
        description: opts.description,
        background,
        status: 'running',
        startedAt: Date.now(),
        delivered: false,
        owner: OWNER,
        missedSteers: [],
        model: opts.model,
      });
    } catch (err) {
      try {
        await this.host.destroy(childId);
      } catch (destroyErr) {
        log('ERROR', 'NativeSessionHost', 'specialist teardown failed after a recordStart failure', { childId, parentId, error: String(destroyErr) });
      }
      throw err;
    }
  }

  /** Runs a child to completion, records the outcome, and always tears it down. Releasing the slot and marking delivery
   *  belong to the caller. */
  private async runDelegation(
    parentId: string, childId: string, title: string, opts: SpecialistSpawnOpts,
  ): Promise<SpecialistRunResult> {
    const parentCwd = this.host.get(parentId)?.cwd;
    try {
      const run = await this.runSpecialist(childId, opts.prompt);
      // The child's spend is the parent's, priced by the child's model. Before teardown, while its price is readable.
      this.reportSpecialistSpend(parentId, childId, opts.parentToolCallId, run.usage);
      // Steers that never applied are only readable before teardown.
      const missedSteers = this.host.get(childId)?.session.drainUnappliedSteers() ?? [];
      let reportPath: string | undefined;
      // The ledger caps the report on every write, so an oversized one is spilled to disk first.
      if (this.host.nativeHome && parentCwd && run.report.length > RAW_REPORT_CAP_CHARS) {
        try {
          reportPath = this.host.nativeHome.writeSessionArtifact(nativeStoreSlug(parentCwd), path.join(SPECIALIST_REPORT_SPILL_SUBDIR, `${childId}.report.md`), run.report);
        } catch (spillErr) {
          log('ERROR', 'NativeSessionHost', 'failed to spill an oversized specialist report to disk — the ledger copy will be capped', { childId, parentId, error: String(spillErr) });
        }
      }
      if (this.host.ledger && parentCwd) {
        // Log-only: bookkeeping never discards a report. Missed steers are appended in the same write, so both commit
        // or neither.
        const completion: Partial<DelegationRecord> = {
          status: 'completed', endedAt: Date.now(), steps: run.steps, rawReport: run.report,
          ...(reportPath ? { reportPath } : {}),
        };
        try {
          await this.host.ledger.update(parentCwd, parentId, childId, completion, missedSteers);
        } catch (ledgerErr) {
          log('ERROR', 'NativeSessionHost', 'failed to record specialist completion (including any steers missed during this run) in the ledger — the report is still returned to the caller', { childId, parentId, error: String(ledgerErr) });
          // Never leave the card spinning.
          this.recoverOutcomeWrite(parentCwd, parentId, childId, completion, missedSteers, false);
        }
      }
      return run;
    } catch (err: any) {
      // A failed run still cost money; report it while the child is live.
      const spentBeforeFailing = (err as SpecialistRunError)?.specialistUsage;
      if (spentBeforeFailing) this.reportSpecialistSpend(parentId, childId, opts.parentToolCallId, spentBeforeFailing);
      const missedSteers = this.host.get(childId)?.session.drainUnappliedSteers() ?? [];
      if (this.host.ledger && parentCwd) {
        // updateIfRunning, so a teardown's 'interrupted' is not overwritten by its symptom. A user Stop is
        // 'interrupted', not 'failed'.
        const outcome: Partial<DelegationRecord> = (err as SpecialistRunError)?.stoppedByUser
          ? { status: 'interrupted', endedAt: Date.now() }
          : {
            status: 'failed', endedAt: Date.now(), failureText: err?.message ?? String(err),
          };
        try {
          await this.host.ledger.updateIfRunning(parentCwd, parentId, childId, outcome, missedSteers);
        } catch (ledgerErr) {
          log('ERROR', 'NativeSessionHost', 'failed to record specialist failure (including any steers missed during this run) in the ledger', { childId, parentId, error: String(ledgerErr) });
          this.recoverOutcomeWrite(parentCwd, parentId, childId, outcome, missedSteers, true);
        }
      }
      throw err;
    } finally {
      // The child is torn down on every path; a teardown error is logged, never thrown over the result.
      try {
        await this.host.destroy(childId);
      } catch (err) {
        log('ERROR', 'NativeSessionHost', 'specialist teardown failed after the run finished', { childId, parentId, error: String(err) });
      }
    }
  }

  /** A final status that could not be written is pushed to screens from memory and retried. If every retry fails, the
   *  next restart marks the row interrupted. */
  private recoverOutcomeWrite(
    parentCwd: string, parentId: string, childId: string, patch: Partial<DelegationRecord>,
    appendSteers: string[], onlyIfRunning: boolean,
  ): void {
    const ledger = this.host.ledger;
    if (!ledger) return;
    this.unwrittenOutcomes.set(childId, patch);
    try {
      const base = ledger.listFor(parentCwd, parentId).find((r) => r.childId === childId);
      if (base) this.host.emit({ kind: 'run', sessionId: parentId, run: toRunView({ ...base, ...patch }, { held: !!this.host.get(parentId)?.holdDeliveries }) } satisfies SpecialistsEvent);
    } catch (readErr) {
      log('WARN', 'NativeSessionHost', 'could not read the ledger to push an in-memory outcome', { childId, parentId, error: String(readErr) });
    }
    const delays = this.outcomeRetryDelaysMs;
    const attempt = (n: number): void => {
      if (n >= delays.length) {
        log('ERROR', 'NativeSessionHost', 'gave up recording a specialist outcome in the ledger after retries — the card shows the in-memory outcome', { childId, parentId });
        return;
      }
      const t = setTimeout(() => {
        void (async () => {
          try {
            // An attempt may have committed before throwing.
            const cur = ledger.listFor(parentCwd, parentId).find((r) => r.childId === childId);
            if (!cur || cur.status !== 'running') return;
            if (onlyIfRunning) await ledger.updateIfRunning(parentCwd, parentId, childId, patch, appendSteers);
            else await ledger.update(parentCwd, parentId, childId, patch, appendSteers);
          } catch {
            attempt(n + 1);
          }
        })();
      }, delays[n]);
      t.unref();
    };
    attempt(0);
  }

  /** Adds a run's spend to the parent, on success and failure. Call while the child is live. */
  private reportSpecialistSpend(
    parentId: string,
    childId: string,
    parentToolCallId: string,
    usage: SpecialistRunResult['usage'],
  ): void {
    try {
      const parentSession = this.host.get(parentId)?.session;
      const childSession = this.host.get(childId)?.session;
      if (parentSession && childSession) {
        const { pricing, free } = childSession.priceCard;
        parentSession.emitSubagentUsage({
          // Free wins over any catalog rate, and is reported as no cost, not $0.
          usage: { ...usage, costUsd: free ? null : costForUsage(usage, pricing), free },
          model: childSession.binding.modelId,
          parentAgentToolUseId: parentToolCallId,
          agentId: childId,
        });
      } else {
        // Never drop spend silently; say which session was missing.
        const missing = !parentSession && !childSession ? 'neither session was still live'
          : !parentSession ? 'the parent session was no longer live'
          : 'the specialist session was no longer live';
        log('ERROR', 'NativeSessionHost', `could not report a specialist's spend to its parent (${missing}) — the parent's session totals will be short by this run`, { childId, parentId });
      }
    } catch (usageErr) {
      log('ERROR', 'NativeSessionHost', 'failed to report a specialist\'s spend to its parent — the parent\'s session totals will be short by this run', { childId, parentId, error: String(usageErr) });
    }
  }

  /** The foreground hire: create the child, run it, cap and label its report. The caller has already reserved the slot. */
  async spawnSpecialist(parentId: string, opts: SpecialistSpawnOpts): Promise<{ childId: string; report: string }> {
    const { childId, title } = await this.host.createChild(parentId, opts);
    // Swaps the writer placeholder for the child's id; the Task tool releases.
    this.host.bindReservation(opts.token, childId);
    await this.recordDelegationStart(parentId, childId, title, opts, false);
    const run = await this.runDelegation(parentId, childId, title, opts);
    const { text: report, reportPath } = this.report(parentId, { parentId, childId, specialist: opts.specialist, title, body: run.report });
    const parentCwd = this.host.get(parentId)?.cwd;
    if (this.host.ledger && parentCwd) {
      if (reportPath) {
        try {
          await this.host.ledger.update(parentCwd, parentId, childId, { reportPath });
        } catch (ledgerErr) {
          log('ERROR', 'NativeSessionHost', 'failed to record a truncation-time spill path in the ledger — the report is still returned to the caller', { childId, parentId, error: String(ledgerErr) });
        }
      }
      // The tool result is the delivery, so confirm it.
      try {
        await this.host.ledger.confirmDelivered(parentCwd, parentId, childId);
      } catch (ledgerErr) {
        log('ERROR', 'NativeSessionHost', 'failed to mark a foreground specialist delivered in the ledger — the report is still returned to the caller', { childId, parentId, error: String(ledgerErr) });
      }
    }
    return { childId, report };
  }

  /** Starts a background helper and returns once it exists. The detached run then owns the reservation; only a thrown
   *  launch leaves it with the caller. */
  async spawnSpecialistBackground(
    parentId: string, opts: SpecialistSpawnOpts,
  ): Promise<{ childId: string; title: string }> {
    const { childId, title } = await this.host.createChild(parentId, opts);
    this.host.bindReservation(opts.token, childId);
    await this.recordDelegationStart(parentId, childId, title, opts, true);
    this.runBackgroundDelegation(parentId, childId, title, opts, opts.token);
    return { childId, title };
  }

  /** The detached run, for new and resumed helpers: run, keep the outcome until the ledger is read back, release the
   *  slot, wake delivery. Must never reject. */
  private runBackgroundDelegation(
    parentId: string, childId: string, title: string, opts: SpecialistSpawnOpts, reservation: SpecialistReservation,
  ): void {
    // Read now: the parent may be gone when the run ends.
    const parentCwd = this.host.get(parentId)?.cwd;
    const startedAt = Date.now();
    void this.runDelegation(parentId, childId, title, opts)
      .then(
        (run) => {
          // Keep the outcome before reading back: a write or read can fail after committing.
          if (this.host.ledger && parentCwd) {
            this.host.deliveries.stashFallbackIfParentAlive(parentId, childId, {
              childId, parentToolCallId: opts.parentToolCallId, agentType: opts.specialist.id, title,
              workDir: opts.workDir, description: opts.description, background: true,
              status: 'completed', startedAt, endedAt: Date.now(), steps: run.steps, rawReport: run.report,
              delivered: false, owner: OWNER, missedSteers: [],
            });
          }
        },
        (err: any) => {
          // Kept without reading storage; reconciled at idle.
          log('ERROR', 'NativeSessionHost', 'background specialist run failed', { childId, parentId, error: String(err?.message ?? err) });
          if (this.host.ledger && parentCwd) {
            this.host.deliveries.stashFallbackIfParentAlive(parentId, childId, {
              childId, parentToolCallId: opts.parentToolCallId, agentType: opts.specialist.id, title,
              workDir: opts.workDir, description: opts.description, background: true,
              status: 'failed', startedAt, endedAt: Date.now(), failureText: err?.message ?? String(err),
              delivered: false, owner: OWNER, missedSteers: [],
            });
          }
        },
      )
      .finally(() => {
        // The chain is `void`-fired, so nothing in finally may throw.
        try { this.host.releaseReservation(reservation); } catch (err) {
          log('ERROR', 'NativeSessionHost', 'failed to release a background specialist reservation', { childId, parentId, error: String(err) });
        }
        try { this.host.deliveries.queueDelivery(parentId); } catch (err) {
          log('ERROR', 'NativeSessionHost', 'failed to queue a background specialist delivery', { childId, parentId, error: String(err) });
        }
      });
  }

  /** The text behind Task's `list: true`: a line per undelivered helper, or null. No step count for a running one
   *  (steps are written at completion); stale time is a floor. Only 'interrupted' promises no report. */
  buildSpecialistStatus(sessionId: string, cwd: string): string | null {
    if (!this.host.ledger) return null;
    const lines = this.host.ledger.listFor(cwd, sessionId)
      .filter((r) => !r.delivered)
      .map((r) => {
        switch (r.status) {
          case 'running': {
            const elapsedS = Math.max(0, Math.round((Date.now() - r.startedAt) / 1000));
            // So the assistant points at the card instead of redoing the step.
            const staleNote = this.host.isWaitingOnUser(r.childId)
              ? ', waiting for the user to approve a request'
              : r.stale ? `, may be stuck — no activity for at least ${Math.round(SPECIALIST_IDLE_STALE_MS / 60_000)}m` : '';
            return `${r.title} (${r.agentType}): running — ${elapsedS}s${staleNote}`;
          }
          case 'completed':
            return `${r.title} (${r.agentType}): finished — report delivery pending`;
          case 'failed':
            return `${r.title} (${r.agentType}): failed${r.failureText ? ` — ${r.failureText}` : ''} — report delivery pending`;
          case 'interrupted':
            return `${r.title} (${r.agentType}): interrupted — no report will arrive`;
          default: {
            // A new status fails tsc here.
            const _exhaustive: never = r.status;
            return `${r.title} (${r.agentType}): ${_exhaustive}`;
          }
        }
      });
    return lines.length > 0 ? lines.join('\n') : null;
  }

  /** The run records of a live chat's helpers, replayed to a reloaded screen: a card's status is its record. Capped
   *  to the newest. */
  specialistRunsFor(sessionId: string): SpecialistRunView[] {
    const entry = this.host.get(sessionId);
    if (!entry || !this.host.ledger) return [];
    // The newest ones: the ledger outgrows the spawn budget.
    return this.host.ledger.listFor(entry.cwd, sessionId)
      .slice(-SPECIALIST_REPLAY_MAX_RECORDS)
      .map((rec) => this.runViewFor(sessionId, rec));
  }

  /** Re-pushes unread finished helpers' cards, so "held" follows a Stop. */
  pushUndeliveredReports(sessionId: string, records: DelegationRecord[]): void {
    for (const rec of records) {
      if (rec.background && !rec.delivered && (rec.status === 'completed' || rec.status === 'failed')) {
        this.host.emit({ kind: 'run', sessionId, run: this.runViewFor(sessionId, rec) } satisfies SpecialistsEvent);
      }
    }
  }

  /** The card's view of a record, plus whether delivery is held. */
  runViewFor(parentId: string, rec: DelegationRecord): SpecialistRunView {
    // An unwritten outcome beats a stale 'running' row until disk shows a final status.
    const unwritten = this.unwrittenOutcomes.get(rec.childId);
    if (unwritten) {
      if (rec.status === 'running') rec = { ...rec, ...unwritten };
      else this.unwrittenOutcomes.delete(rec.childId);
    }
    return toRunView(rec, { held: !!this.host.get(parentId)?.holdDeliveries });
  }
}
