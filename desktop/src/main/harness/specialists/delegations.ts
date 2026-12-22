/**
 * A conversation's helpers once they exist: hiring, resuming, steering and stopping them,
 * and recording each run's outcome and spend. The host owns the child sessions and the slots.
 */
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

/** Pauses between retries of a failed run-OUTCOME ledger write (audit B7):
 *  three bounded retries, async, so a busy lock never wedges the Task call. */
const OUTCOME_RETRY_DELAYS_MS: readonly number[] = [500, 2_000, 8_000];

/** Upper bound on ledger records replayed to a screen (newest kept). */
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
  /** Pauses between outcome-write retries; an instance field only so a test can
   *  shorten them. */
  private outcomeRetryDelaysMs: readonly number[] = OUTCOME_RETRY_DELAYS_MS;
  /** Final statuses that could not be written (B7), by childId — see runViewFor. */
  private readonly unwrittenOutcomes = new Map<string, Partial<DelegationRecord>>();

  constructor(private host: DelegationHost) {}

  private report(parentId: string, input: Parameters<typeof formatSpecialistReport>[1]): { text: string; reportPath?: string } {
    return formatSpecialistReport({ nativeHome: this.host.nativeHome, parent: this.host.get(parentId) }, input);
  }

  private runSpecialist(childId: string, prompt: string): Promise<SpecialistRunResult> {
    return runSpecialistTurns(this.host, childId, prompt);
  }

  /** Task 6 — the own-children-only check the whole task_id management
   *  surface (steerSpecialist/interruptSpecialist/resumeSpecialist) is built
   *  on. `childrenOf` only ever holds a parent's CURRENTLY LIVE children
   *  (destroy() removes an entry the moment it tears one down), so a hit
   *  there is authoritative for "running". A miss falls back to the ledger —
   *  the durable record of every delegation this parent ever made, which
   *  outlives the child's own teardown — so a FINISHED own child is still
   *  found (and returned `live: false`) rather than read as foreign. `null`
   *  covers BOTH "no such child anywhere" and "belongs to a different
   *  parent" identically on purpose: every caller must refuse the same way
   *  either way, or the refusal itself would leak which case it was (spec §5
   *  own-children-only). */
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

  /** Task 6 — the specialist's own name/brief, needed so a steer/interrupt
   *  result can NAME who was affected rather than reciting a bare task_id
   *  back at the model. Ledger-first (it carries both `title` AND the
   *  parent's real delegated `description` — recordStart stamps both at
   *  spawn time); falls back to the persisted header's `title` alone when no
   *  ledger record is available (a host built with no NativeHome, or a race
   *  the ledger lookup lost) — `description` genuinely isn't recoverable
   *  without the ledger, so this never invents one. */
  private titleAndDescriptionFor(childId: string, childCwd: string, record?: DelegationRecord): { title: string; description?: string } {
    if (record) return { title: record.title, description: record.description };
    return { title: this.host.store.readHeader(childId, childCwd)?.title ?? childId };
  }

  /** Task 6 — steer a RUNNING own child (`task_id` management surface).
   *  'not-yours' refuses identically whether `childId` belongs to a
   *  different parent or doesn't exist at all (see locateOwnChild). A live
   *  child that ISN'T currently mid-turn (postSteer returns false — the gap
   *  between one turn ending and a possible retry/nudge turn starting) still
   *  returns 'ok': the miss is recorded to the ledger's `missedSteers`
   *  instead of being silently lost, so a later resumeSpecialist call can
   *  fold it into the resumed brief (see runDelegation's own drain for the
   *  child-torn-down case this doesn't cover — that one is genuinely gone,
   *  by design; this one is a real between-turns miss). Best-effort when no
   *  ledger is wired: the steer attempt itself (postSteer) still happens
   *  either way, only the "record the miss so it isn't lost forever" half
   *  needs the ledger.
   *
   *  Fix (external review — the clobber race): this used to read `record`
   *  (a snapshot `locateOwnChild` took OUTSIDE any lock) and compute
   *  `[...record.missedSteers, text]` itself, then fire that fixed array off
   *  as an update() patch. If the child's run completed in the same narrow
   *  window, runDelegation's own completion write (its `missedSteers` drained
   *  from a completely different source — the session's live pendingSteers
   *  queue) could land AFTER this one and silently overwrite it back to
   *  whatever it drained, erasing the steer this method just recorded.
   *  appendMissedSteers reads-and-appends from INSIDE the ledger's own lock,
   *  so two concurrent writers to the same record's `missedSteers` commute
   *  instead of one clobbering the other — see its own WHY.
   *
   *  `from` (plan 1c, default 'assistant' so the Task tool's own task_id
   *  steer call — which never names a `from` — keeps its existing behavior
   *  unchanged): the note is recorded when it is ACCEPTED, whichever way it
   *  travels, so the card learns of it from the run record the ledger emits
   *  (spec §2) rather than a separate message type. A LIVE delivery is one
   *  ledger write (appendNote); a PARKED steer's note rides in the SAME write
   *  as the parked steer itself (appendMissedSteers' own `note` param) — the
   *  global "one ledger write per related change" rule, so a throw between
   *  two writes can never park the steer while dropping the note the user
   *  saw, or the reverse. */
  steerSpecialist(parentId: string, childId: string, text: string, from: 'user' | 'assistant' = 'assistant'): SpecialistManageOutcome {
    const loc = this.locateOwnChild(parentId, childId);
    if (!loc) return { status: 'not-yours' };
    if (!loc.live) return { status: 'not-running', agentType: loc.record.agentType };
    const { entry, record } = loc;
    // `text` (unclamped) is what the helper actually receives — delivery and
    // ledger-recording are separate concerns, and clamping delivery would
    // silently cut what the helper was told to do, which nobody asked for.
    const delivered = entry.session.postSteer(text);
    const parentCwd = this.host.get(parentId)?.cwd;
    if (this.host.ledger && parentCwd) {
      // Review finding fix: the Global Constraints' flat 2,000-char
      // note cap was only checked in steerFromUser (the human's send-a-note
      // box). The model's own task_id steer call reaches this method
      // directly via `from: 'assistant'` with nothing bounding it, and EVERY
      // accepted steer is now a permanent ledger entry (read-modify-write
      // WHOLE on every access, spec Task 5) — so a model that writes a huge
      // steer grows that file without limit, forever, the same cost class
      // RAW_REPORT_CAP_CHARS already guards on the report side. The cap is
      // applied HERE, inside steerSpecialist itself, so it holds no matter
      // which caller reaches this method.
      //
      // Reject vs. clamp differ ON PURPOSE by `from`: a user who typed too
      // much gets told so (steerFromUser's own error, above this method) and
      // can shorten it and resend — silently cutting their words would be
      // confusing. A model can't "retype" a rejected steer without another
      // round trip that itself risks looping, and the delivered text (what
      // the helper actually acts on) is never touched anyway — only the
      // saved copy is shortened, with a visible marker so nobody mistakes a
      // clamped note for the model's whole message.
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

  /** Task 5 — the user-facing "send a note" surface (mid-run steer
   *  from the card, not the model's own task_id steer). Never throws: every
   *  refusal is a plain-English string the renderer shows verbatim, so it
   *  must read as a sentence a non-developer would understand, never a status
   *  code or a guessed cause (error-message-standards.md). Validation runs
   *  BEFORE steerSpecialist so an empty/oversized note never reaches the
   *  ledger at all — trimmed here once, and the trimmed text is what actually
   *  gets recorded (steerSpecialist sees `t`, not the raw `text`). */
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

  /** Task 5 — the user-facing "stop this helper" surface, the same
   *  outcome-to-plain-English mapping as steerFromUser above (see its own
   *  comment for why this never throws). No length/emptiness to validate —
   *  interruptSpecialist itself has no input beyond the child to act on. */
  interruptFromUser(parentId: string, childId: string): { ok: true } | { ok: false; error: string } {
    const outcome = this.interruptSpecialist(parentId, childId);
    if (outcome.status === 'not-yours') return { ok: false, error: 'That helper isn’t part of this conversation.' };
    if (outcome.status === 'not-running') return { ok: false, error: 'This helper has already finished.' };
    return { ok: true };
  }

  /** Task 6 — cancel a RUNNING own child outright (`task_id` management
   *  surface, `interrupt: true`). Writes `status: 'interrupted'` to the
   *  ledger BEFORE aborting the stream — the same "interrupted wins" ordering
   *  destroyChildrenOf already relies on for a whole-parent teardown
   *  (updateIfRunning, in runDelegation's own catch, is a no-op once status
   *  has left 'running'), applied here to one explicit task_id cancel
   *  instead. interrupt(childId) then aborts the child's in-flight stream —
   *  runDelegation's own `finally` tears the child down once that abort
   *  propagates; this method does not destroy it directly, and does not
   *  release the reservation either (that ownership stays with whichever
   *  caller — spawnSpecialist's `finally`, or spawnSpecialistBackground/
   *  resumeSpecialist's own detached chain — reserved it). */
  interruptSpecialist(parentId: string, childId: string): SpecialistManageOutcome {
    const loc = this.locateOwnChild(parentId, childId);
    if (!loc) return { status: 'not-yours' };
    if (!loc.live) return { status: 'not-running', agentType: loc.record.agentType };
    const { entry, record } = loc;
    const { title, description } = this.titleAndDescriptionFor(childId, entry.cwd, record);
    const parentCwd = this.host.get(parentId)?.cwd;
    if (this.host.ledger && parentCwd) {
      // Fix (Critical 3, final review): updateUnlessCompleted, not update() —
      // this write is fire-and-forget (no await below), so it can still be
      // in flight when runDelegation's OWN completion write lands first (the
      // child finishes on its own in the gap between this call starting and
      // its ledger write actually committing). A 'completed' record already
      // has a real report waiting on claimUndelivered; update() would
      // silently clobber it to 'interrupted', which claimUndelivered never
      // looks at, stranding the report forever. See updateUnlessCompleted's
      // own comment for why 'failed' stays unprotected (interrupted must
      // still win over a merely-symptomatic failure).
      void this.host.ledger.updateUnlessCompleted(parentCwd, parentId, childId, { status: 'interrupted', endedAt: Date.now() })
        .catch((err) => log('ERROR', 'NativeSessionHost', 'failed to record an explicit specialist interrupt in the ledger', { childId, parentId, error: String(err) }));
    }
    this.host.interrupt(childId);
    return { status: 'ok', title, description };
  }

  /** Task 6 — resume a FINISHED or INTERRUPTED own child (`task_id`
   *  management surface). Cold rebuild, mirroring createChild minus the
   *  header create: read the persisted header (never rewritten — it's still
   *  the pre-resume header written at the original spawn), re-resolve
   *  `agentType` against the CURRENT specialist registry (a specialist
   *  removed from the roster since this child was spawned throws a typed
   *  error naming it, same as an unknown id would), rebuild the
   *  HarnessSession via buildSpecialistSession (the exact construction
   *  createChild uses), then seedHistory from the child's OWN transcript
   *  (spec §2.5 — cold state, never live in-memory state carried across).
   *
   *  `opts.reservation` MUST already be bound to nothing (tools/task.ts calls
   *  `reserve()` fresh for a resume, exactly like a new spawn) — bindReservation
   *  below claims it for this childId. The ledger's EXISTING record for this
   *  childId is flipped back to 'running' rather than recordStart-ing a
   *  second row (this.host.ledger's own lookups assume one row per childId — a
   *  second row would make every later `.find(r => r.childId === childId)`
   *  ambiguous); `description`/`agentType`/`workDir`/`title` all stay exactly
   *  as the ORIGINAL delegation recorded them, because a resume is a
   *  CONTINUATION of that same delegation, not a new one. */
  async resumeSpecialist(parentId: string, opts: {
    childId: string; prompt: string; background?: boolean; parentToolCallId: string; reservation: SpecialistReservation;
  }): Promise<SpecialistResumeOutcome> {
    const parent = this.host.get(parentId);
    // Belt-and-suspenders (mirrors createChild's own "no live parent" throw):
    // the Task tool can only ever call this against a live parent (it's the
    // session driving the tool call), so this should be unreachable in
    // production — but "shouldn't happen" still needs a real answer here
    // rather than a crash a few lines down on `parent.cwd`.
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
    // Task 4 — resolved against the PARENT's own per-cwd roster
    // (never the bare built-in lookup): the parent's cwd is where its
    // specialists folders live, and ensureFresh(parent.cwd) has already run
    // at least once by the time any session is live (create()/resume() both
    // await it before wiring).
    const specialist = this.host.specialistCatalog.roster(parent.cwd).resolve(agentType);
    if (!specialist) throw new Error(`Cannot resume specialist ${opts.childId}: its specialist type "${agentType}" is no longer available (it may have been removed from the roster).`);

    // D2 fix (2026-08-26, review Critical) — a resume rebuilds the child from
    // the specialist as it is RIGHT NOW (buildSpecialistSession below reads
    // specialist.allowedTools / charter / systemPrompt), while the consent the
    // user gave was for the file as it was at spawn. A resume call carries no
    // work_dir, so it has no permission subject, so no card can be shown for
    // it — under auto-edit the pattern-less Task allow answers first. That made
    // resume a way to run an edited definition with no consent at all. Compare
    // fingerprints and refuse instead. Both sides absent (built-ins, and rows
    // written before this field existed) means "no claim to check" — never a
    // mismatch, or every pre-existing hire would become unresumable.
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

    // A steer posted while this child was still running but missed its
    // window (steerSpecialist's own between-turns case, or one drained
    // unapplied at the very end of the ORIGINAL run — see runDelegation's own
    // drain) folds into the resumed brief as <steer> lines, the same wire
    // format postSteer itself uses — the child reads a course-correction it
    // missed identically whether it arrives live or at resume.
    //
    // WHY: take the packet and flip status under one lock, after wiring the
    // child so newly posted steers enter this resumed brief. A rejected take
    // does NOT prove the clear failed to commit. The ledger must retain its
    // exact packet for token-checked unstarted rollback; this host has not
    // called runDelegation yet and must never restore a stale record snapshot.
    // Without a ledger, only the existing pre-lock snapshot is available.
    // A new run starts: any earlier unwritten outcome (B7) no longer applies.
    this.unwrittenOutcomes.delete(opts.childId);
    let missedSteers: string[];
    if (this.host.ledger && parent.cwd) {
      try {
        missedSteers = await this.host.ledger.takeMissedSteers(parent.cwd, parentId, opts.childId, {
          status: 'running', startedAt: Date.now(), endedAt: undefined, failureText: undefined,
          delivered: false, background: !!opts.background,
          // Fix (Critical 2, final review): this patch merges onto the SAME
          // ledger row RUN 1 left behind (resume never recordStart's a second
          // row — see this method's own header comment) — every field RUN 1's
          // completion write stamped that only makes sense for THAT run must
          // be reset here, or RUN 2 silently inherits it:
          //  - injectionAttempted is the loss-bearing one. Left true (RUN 1
          //    delivered successfully, so fix pass 5's marker is stamped),
          //    claimUndelivered's `!d.injectionAttempted` bar
          //    (delegation-ledger.ts) can never pass again for this childId —
          //    RUN 2's real completion is claimed by nobody, ever: not the
          //    ledger lane, not the in-memory fallback (never stashed, since
          //    RUN 2's own completion write succeeds), not reconcile, not a
          //    restart. The status block repeats "report delivery pending"
          //    forever, falsely.
          //  - reportPath/rawReport, if RUN 1 spilled an oversized body,
          //    survive untouched; if RUN 2's shorter report never spills
          //    again, delivery reads the STALE file and hands the parent RUN
          //    1's body labeled as RUN 2's report.
          //  - steps is read straight into the delivery preamble — also RUN
          //    1's, not RUN 2's, until reset.
          //  - claimedBy/claimedAt/stale are RUN 1's stale lease/idle
          //    bookkeeping; a lease held over from a run that already
          //    confirmDelivered'd has no meaning for a run that hasn't
          //    started yet, and STALE must not carry over onto a session that
          //    just went active again.
          // Explicit `undefined` (not omitted) so the patch merge
          // (`{...d, ...patch}` in delegation-ledger.ts) actually overwrites
          // whatever RUN 1 left on disk — same convention releaseClaim() uses
          // for the identical reason (delegation-ledger.ts's own comment).
          injectionAttempted: undefined, reportPath: undefined, rawReport: undefined,
          steps: undefined, stale: undefined, claimedBy: undefined, claimedAt: undefined,
          // Audit 2026-10-22 B2/B3: say plainly that this is a NEW run of the
          // same helper and which card carries it. `parentToolCallId` is left
          // alone (it is the card's identity and where a background report is
          // folded); the live activity and asks go to the resume call's card,
          // so that is what `activeToolCallId` names.
          runNumber: (record.runNumber ?? 1) + 1,
          activeToolCallId: opts.parentToolCallId,
          resumedAt: Date.now(),
        });
      } catch (err) {
        // No child turn has started, so tear down only this live construction.
        // The ledger owns recovery of the rejected take's exact steer packet,
        // including commit-then-throw; teardown is not proof of storage rollback.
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
    // Merge note (Tasks 6 + 10): formatSpecialistReport returns { text, reportPath }
    // since Task 10 — a truncated report spills its full body to a file. The
    // resumed-child path records that path the same way the fresh-spawn path
    // does, so a resumed run's footer points at a file the ledger knows about.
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

  /** recordStart + Task 2's leak guard, shared by the foreground and
   *  background spawn paths below (the only thing that differs between them
   *  is the `background` flag on the record itself). If recordStart itself
   *  throws (mutateJson can throw on lock exhaustion), nothing else has taken
   *  ownership of the just-minted child yet — runDelegation, which owns
   *  teardown from here on, was never entered — so this tears it down itself
   *  before rethrowing (Task 2 review round 2, Finding 2's leak guard,
   *  preserved exactly, just relocated). No-ops (and never throws) when no
   *  ledger is wired, matching every other ledger call site in this file. */
  private async recordDelegationStart(
    parentId: string, childId: string, title: string, opts: SpecialistSpawnOpts, background: boolean,
  ): Promise<void> {
    const parentCwd = this.host.get(parentId)?.cwd;
    if (!this.host.ledger || !parentCwd) return;
    try {
      // Stamp the delegation into the durable ledger the moment the child
      // exists (childId + title known). A crash right after this line still
      // leaves a 'running' row a later pass can see — never silently losing
      // track of a delegation that genuinely started.
      await this.host.ledger.recordStart(parentCwd, parentId, {
        childId,
        parentToolCallId: opts.parentToolCallId,
        agentType: opts.specialist.id,
        // D2 fix: pin WHICH VERSION of the definition file was consented to,
        // so a later resume can refuse if the file has changed underneath it.
        definitionFingerprint: opts.specialist.fingerprint,
        title,
        workDir: opts.workDir,
        // Task 4: the Task tool's own per-call `description` argument — the
        // parent's real brief, not the specialist's static registered blurb
        // (which is all this could fall back to before SpecialistSpawnOpts
        // carried it). A background completion's preamble interpolates this
        // to remind the parent what it delegated; the static blurb would make
        // that interpolation useless.
        description: opts.description,
        background,
        status: 'running',
        startedAt: Date.now(),
        delivered: false,
        owner: OWNER,
        missedSteers: [],
        // Task 5 — whatever task.ts resolved this run's model to
        // (or undefined, for a bare test/one-off construction that never
        // wires ctx.binding). Stamped at spawn time so it's on the record
        // from the child's very first ledger row, not backfilled later.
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

  /** Run one specialist child's delegation to completion: drive the run
   *  (runSpecialist), record its outcome in the ledger, and tear the child
   *  down — always, success or failure (Task 2's leak guard, Task 7's run
   *  loop). Shared by the foreground path (spawnSpecialist awaits this
   *  directly) and the background path (spawnSpecialistBackground lets this
   *  run un-awaited). It never releases the caller's reservation:
   *  release ownership belongs to
   *  whichever caller reserved it (tools/task.ts for foreground,
   *  spawnSpecialistBackground's own `.finally` for background).
   *
   *  Ledger writes intentionally do NOT set `delivered` — recordStart already
   *  left it `false`, and it is the CALLER's job to decide when this run's
   *  result actually reached the parent: spawnSpecialist confirms delivery
   *  immediately (the tool result IS the delivery), while the background path
   *  leaves it for the idle-boundary delivery loop's confirmDelivered() to
   *  flip once the injected turn has actually run. */
  private async runDelegation(
    parentId: string, childId: string, title: string, opts: SpecialistSpawnOpts,
  ): Promise<SpecialistRunResult> {
    const parentCwd = this.host.get(parentId)?.cwd;
    try {
      // PRODUCE THE REPORT FIRST (Task 6 review handoff note 1): once the run
      // has finished, `run` is a value this method owns, so a bookkeeping
      // failure below can no longer discard work the child genuinely produced.
      const run = await this.runSpecialist(childId, opts.prompt);
      // The child's spend is the parent's spend. runSpecialist has
      // summed `usage` across the child's turns since plan 1b — until now it
      // was returned and thrown away, which is why a session that delegated all
      // its work reported almost nothing.
      //
      // Priced with the CHILD's own price card, which can name a different
      // model from the parent's (specialists/delegated-models.ts): a free local
      // parent that delegates to a metered specialist really is spending money
      // and has to say so, and the reverse — a metered parent delegating to a
      // local specialist — is why `free` rides along too.
      //
      // Reported HERE, before the ledger write and before the `finally`
      // teardown, because the child must still be in `this.live` for its price
      // card to be readable.
      this.reportSpecialistSpend(parentId, childId, opts.parentToolCallId, run.usage);
      // WHY drain HERE, not at turn start (folded Task 3 concern): pendingSteers
      // is not reset per-turn by design (harness-session.ts), so anything left
      // in the CHILD's queue at this point is a steer that arrived too late to
      // ever apply — the child is about to be torn down in this method's own
      // finally, so this is the LAST moment it's readable. Draining it here
      // (rather than leaving it silently discarded) is what lets a future
      // reader of `missedSteers` know a steer was genuinely lost, not just
      // that none was ever sent.
      const missedSteers = this.host.get(childId)?.session.drainUnappliedSteers() ?? [];
      let reportPath: string | undefined;
      // Completion-time spill for oversized bodies (external review
      // 2026-08-12): DelegationLedger.update() caps rawReport at
      // RAW_REPORT_CAP_CHARS on EVERY write — for a background run nothing
      // else ever sees the uncapped body again (the child is torn down right
      // below), so the FULL body must be spilled to disk BEFORE that cap
      // silently discards it, not later when a delivery-time formatter might
      // want to read it back. Log-only on failure: a spill failure must not
      // discard the report or fail the run — the ledger still gets the capped
      // copy either way.
      if (this.host.nativeHome && parentCwd && run.report.length > RAW_REPORT_CAP_CHARS) {
        try {
          reportPath = this.host.nativeHome.writeSessionArtifact(nativeStoreSlug(parentCwd), path.join(SPECIALIST_REPORT_SPILL_SUBDIR, `${childId}.report.md`), run.report);
        } catch (spillErr) {
          log('ERROR', 'NativeSessionHost', 'failed to spill an oversized specialist report to disk — the ledger copy will be capped', { childId, parentId, error: String(spillErr) });
        }
      }
      if (this.host.ledger && parentCwd) {
        // Fix (review round 2, Finding 1), preserved: its own try/catch,
        // log-only, never fatal — a bookkeeping failure on the way out must
        // never discard the report or relabel this run a failure.
        //
        // Fix (external review — the clobber race): `missedSteers` used to
        // ride inside this SAME patch as a blind overwrite — but this run's
        // `missedSteers` is drained from the CHILD's own live pendingSteers
        // queue (see the WHY above), a source that never saw a steer
        // steerSpecialist recorded to the ledger directly while this child
        // was between turns. If that recording landed first and this write
        // landed after, `missedSteers: []` here would erase it. append (not
        // overwrite) so this write can only ADD what it genuinely drained,
        // never discard what another writer already recorded.
        //
        // Fix pass 2 (external review — the split-write gap): `update()` and
        // the append USED to be two separate awaited calls, i.e. two
        // independent lock acquisitions. If the first (status) landed and
        // the second (append) then threw, the record was durably 'completed'
        // while this run's own drained steers were silently dropped —
        // log-only below, never retried: a NEW steer-loss mode introduced by
        // the very fix meant to stop steer loss. Passing `missedSteers` as
        // `update()`'s own `appendSteers` argument folds both into ONE
        // mutateJson call (see update()'s own WHY) — they now commit
        // together or, on a lock failure, neither commits, same as before
        // this field existed.
        const completion: Partial<DelegationRecord> = {
          status: 'completed', endedAt: Date.now(), steps: run.steps, rawReport: run.report,
          ...(reportPath ? { reportPath } : {}),
        };
        try {
          await this.host.ledger.update(parentCwd, parentId, childId, completion, missedSteers);
        } catch (ledgerErr) {
          log('ERROR', 'NativeSessionHost', 'failed to record specialist completion (including any steers missed during this run) in the ledger — the report is still returned to the caller', { childId, parentId, error: String(ledgerErr) });
          // B7: never leave the card spinning, and keep trying in the background.
          this.recoverOutcomeWrite(parentCwd, parentId, childId, completion, missedSteers, false);
        }
      }
      return run;
    } catch (err: any) {
      // The run failed, but whatever it spent getting there was still billed.
      // FIRST, while the child is still live for its price card to be read —
      // the `finally` below tears it down. runSpecialist carries its
      // accumulator out on the error precisely so this line has something to
      // report; a run that threw before any step reported tokens carries
      // nothing, and nothing is what gets reported.
      const spentBeforeFailing = (err as SpecialistRunError)?.specialistUsage;
      if (spentBeforeFailing) this.reportSpecialistSpend(parentId, childId, opts.parentToolCallId, spentBeforeFailing);
      const missedSteers = this.host.get(childId)?.session.drainUnappliedSteers() ?? [];
      if (this.host.ledger && parentCwd) {
        // Fix (review round 2, Finding 4), preserved: updateIfRunning (not
        // update) — a teardown-driven 'interrupted' write (destroyChildrenOf)
        // may already have landed on this record by the time this catch runs.
        // 'interrupted' names the true cause; this catch's 'failed' is only
        // that cause's symptom, so it must not clobber a record that already
        // reached a terminal status. Own try/catch: a failure here must not
        // replace the real error `err` this catch has to rethrow.
        // Fix pass 2 (external review — the split-write gap), same fix as
        // the success path above: `missedSteers` used to ride a SEPARATE
        // awaited `appendMissedSteers()` call after this one — two lock
        // acquisitions, so a throw on the second silently dropped a steer
        // this run's own catch had just drained, even though the status
        // write right before it had already landed. Passed as
        // `updateIfRunning`'s own `appendSteers` argument, both are now one
        // mutateJson call: they commit together or, on failure, neither
        // does (see updateIfRunning's own WHY for why the append half still
        // isn't gated on `status === 'running'` the way the patch half is).
        // B1: a run that ended because the user pressed Stop is "interrupted"
        // (the card says Stopped), not "failed" — failureText stays unset so
        // nothing reads as an error.
        const outcome: Partial<DelegationRecord> = (err as SpecialistRunError)?.stoppedByUser
          ? { status: 'interrupted', endedAt: Date.now() }
          : {
            // Specific and accurate (error-message-standards.md): the real
            // thrown message, never a guessed cause.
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
      // Fix 1 (review round 1), preserved: LEAK GUARD. The child is a
      // one-shot worker — its report is the only thing that outlives it (its
      // transcript stays on disk) — so it is torn down on EVERY exit path.
      // SWALLOW-AND-LOG, never rethrow: a throw out of `finally` would either
      // discard a report the child already produced, or bury the real failure
      // reason under a teardown error.
      try {
        await this.host.destroy(childId);
      } catch (err) {
        log('ERROR', 'NativeSessionHost', 'specialist teardown failed after the run finished', { childId, parentId, error: String(err) });
      }
    }
  }

  /** Audit 2026-10-22 B7. A run's final status write (completed / failed /
   *  interrupted) failed — typically a busy file lock. Before this, it was only
   *  logged: the ledger kept saying 'running', so the helper's card spun until the
   *  app restarted. Two things now happen, neither blocking the caller:
   *   1. the screens are told the TRUE status at once, from memory (the same
   *      event a successful write would have produced), so nothing spins;
   *   2. the write is retried a bounded number of times (async, unref'd timers),
   *      stopping early once the record already shows a finished status.
   *  If every retry fails the in-memory push above is all that is left, and the
   *  next restart's reconcile marks the stale 'running' row interrupted. */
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
            // A retry must not re-append steers or overwrite a newer status when an
            // earlier attempt actually committed before it threw.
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

  /** Report one delegated run's spend to the parent that paid for it.
   *
   *  Called from BOTH of runDelegation's exits. It used to be inlined on the
   *  success path only, so a specialist that was STOPPED or hit a provider
   *  error reported nothing — the whole bill for a run that may have worked for
   *  several turns went uncounted, and the parent's Cost chip was quietly short
   *  with nothing to trace it to (Destin, 2026-09-16). The codebase already
   *  treated that loss as unacceptable for the much rarer teardown race below,
   *  which logs an ERROR about it.
   *
   *  Must run while the child is still in `this.live` — its price card is read
   *  here. Log-only throughout, the same contract every other bookkeeping call
   *  in runDelegation follows: a failed usage report must never discard the
   *  report the child actually produced, nor replace the error a failed run has
   *  to rethrow. */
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
          // `free` WINS over any rate card (Task 23 item 1 — the specialist
          // twin of the same fix Task 22 made for turn-complete in
          // harness-session.ts). The two facts come from independent
          // sources: `free` from the provider TYPE, the number from the
          // catalog, which keys on the model id and has no idea where the
          // model runs. A specialist delegated to a local model whose id
          // happens to carry a published rate would otherwise report
          // {"costUsd": 0.027, "free": true} — a run billed AND free. Free
          // means free, and free is reported as null, never as a $0.00 bill.
          usage: { ...usage, costUsd: free ? null : costForUsage(usage, pricing), free },
          model: childSession.binding.modelId,
          parentAgentToolUseId: parentToolCallId,
          agentId: childId,
        });
      } else {
        // Task 23 item 2. This `if` used to have no `else`, so a teardown
        // race that removed either session between the run finishing and its
        // spend being priced dropped a whole delegated run's tokens and cost
        // with ZERO log output — the parent's totals silently went short and
        // nothing anywhere said so. A cost figure that is quietly short is
        // worse than one that is visibly missing: the user has no way to know
        // not to trust it.
        //
        // The message states ONLY what was just looked up and found absent —
        // never a guessed cause (docs/error-message-standards.md). We know
        // which half was missing; we do NOT know why, so we don't say.
        const missing = !parentSession && !childSession ? 'neither session was still live'
          : !parentSession ? 'the parent session was no longer live'
          : 'the specialist session was no longer live';
        log('ERROR', 'NativeSessionHost', `could not report a specialist's spend to its parent (${missing}) — the parent's session totals will be short by this run`, { childId, parentId });
      }
    } catch (usageErr) {
      log('ERROR', 'NativeSessionHost', 'failed to report a specialist\'s spend to its parent — the parent\'s session totals will be short by this run', { childId, parentId, error: String(usageErr) });
    }
  }

  /** Mint a specialist child, run it to completion, and return its report
   *  (Task 6's gate + bookkeeping, Task 7's run loop; Task 4 split the run
   *  itself out into runDelegation, shared with the background path below).
   *
   *  The whole foreground delegation flow lives here: createChild mints the
   *  cold-started child, runDelegation delivers `opts.prompt` as its
   *  first user turn and returns its last message, and this method wraps that
   *  message with a header + transcript pointer after capping it against the
   *  parent's remaining headroom. The Task tool (tools/task.ts) is what the
   *  MODEL calls; it has already resolved the specialist and reserved the slot
   *  (Task 1, plan 1b: via reserveSpecialist — this method BINDS that
   *  reservation to the real childId once one exists, it does not make one)
   *  before reaching here, and it renders a throw from this method as an
   *  `isError` tool result rather than a dangling call. */
  // Task 14: opts.binding (part of the shared SpecialistSpawnOpts type, see
  // tools/types.ts) is passed straight through to createChild below.
  async spawnSpecialist(parentId: string, opts: SpecialistSpawnOpts): Promise<{ childId: string; report: string }> {
    const { childId, title } = await this.host.createChild(parentId, opts);
    // Task 1: the writer lock (if this reservation asked for one)
    // was already SET synchronously by reserveSpecialist, before tools/task.ts
    // ever awaited this call — this just swaps the RESERVED_WRITER placeholder
    // for the real childId now that one exists. Ownership of the RELEASE moved
    // to tools/task.ts's `finally` (services.release(token)); this method no
    // longer sets OR clears the lock itself, only binds it (single owner: the
    // tool reserves, this binds, the tool releases).
    this.host.bindReservation(opts.token, childId);
    await this.recordDelegationStart(parentId, childId, title, opts, false);
    const run = await this.runDelegation(parentId, childId, title, opts);
    // Minor (external review 2026-08-13): deliberately NOT plumbing
    // runDelegation's own reportPath (if it already spilled run.report for
    // exceeding RAW_REPORT_CAP_CHARS, a few lines up its own call stack) in
    // here — when that AND the specialist's much smaller report budget both
    // trip, this writes the identical full body to the identical path a
    // second time. Harmless (deterministic overwrite, same bytes) and the
    // rare case, so left as an accepted inefficiency rather than threading an
    // extra return value through runDelegation for it.
    const { text: report, reportPath } = this.report(parentId, { parentId, childId, specialist: opts.specialist, title, body: run.report });
    const parentCwd = this.host.get(parentId)?.cwd;
    if (this.host.ledger && parentCwd) {
      // Task 10: the ledger's reportPath should reflect a truncation-time
      // spill the same way it already reflects runDelegation's own
      // completion-time one — best-effort, log-only: a bookkeeping failure
      // here must never discard the report already produced above.
      if (reportPath) {
        try {
          await this.host.ledger.update(parentCwd, parentId, childId, { reportPath });
        } catch (ledgerErr) {
          log('ERROR', 'NativeSessionHost', 'failed to record a truncation-time spill path in the ledger — the report is still returned to the caller', { childId, parentId, error: String(ledgerErr) });
        }
      }
      // Foreground delivery IS the tool result returned right below — confirm
      // it through the SAME ledger call the background delivery loop uses
      // (confirmDelivered), rather than leaving a 'completed' row that reads
      // as still-undelivered forever. Own try/catch, log-only: a bookkeeping
      // failure here must never discard the report already produced above.
      try {
        await this.host.ledger.confirmDelivered(parentCwd, parentId, childId);
      } catch (ledgerErr) {
        log('ERROR', 'NativeSessionHost', 'failed to mark a foreground specialist delivered in the ledger — the report is still returned to the caller', { childId, parentId, error: String(ledgerErr) });
      }
    }
    return { childId, report };
  }

  /** Task 4 — background execution. Mints the child and records its 'running'
   *  ledger row SYNCHRONOUSLY with respect to the caller (both awaited here),
   *  then hands the actual run to runDelegation UN-AWAITED — this method
   *  returns the instant the child exists, not once it finishes.
   *
   *  Ownership of `opts.token` (the reservation) and of driving the run to a
   *  terminal ledger state BOTH transfer to the detached chain below the
   *  moment this method returns successfully: tools/task.ts does NOT release
   *  in its own `finally` on this path (see its own comment) — only a THROWN
   *  launch (this method itself rejecting, before the chain below ever
   *  starts) leaves ownership with the caller, which is exactly the case
   *  recordDelegationStart's own leak guard covers.
   *
   *  The chain below must NEVER produce an unhandled rejection: runDelegation
   *  can reject (a failed run), so both branches of `.then` are mandatory,
   *  not optional. */
  async spawnSpecialistBackground(
    parentId: string, opts: SpecialistSpawnOpts,
  ): Promise<{ childId: string; title: string }> {
    const { childId, title } = await this.host.createChild(parentId, opts);
    this.host.bindReservation(opts.token, childId);
    await this.recordDelegationStart(parentId, childId, title, opts, true);
    this.runBackgroundDelegation(parentId, childId, title, opts, opts.token);
    return { childId, title };
  }

  /** The detached run chain shared by spawnSpecialistBackground (a BRAND NEW
   *  child, Task 4) and resumeSpecialist's own `background: true` branch (an
   *  EXISTING child, Task 6) — everything AFTER the child exists and its
   *  ledger row is 'running' is identical between the two: drive the run
   *  un-awaited, retain its outcome in memory pending durable readback at
   *  the idle boundary, then release the reservation and kick delivery. Fire-and-forget by
   *  design (the caller has already returned its launch ack by the time this
   *  chain settles) — see spawnSpecialistBackground's own class-level WHY for
   *  why the chain below must never produce an unhandled rejection. */
  private runBackgroundDelegation(
    parentId: string, childId: string, title: string, opts: SpecialistSpawnOpts, reservation: SpecialistReservation,
  ): void {
    // Captured HERE, synchronously, while the parent session is known live —
    // by the time the handlers below run (after the child's whole turn has
    // played out), the parent may have gone idle, ended its own turn, or even
    // been torn down, so `this.host.get(parentId)` is no longer a reliable
    // source for the cwd its ledger record lives under (Task 4 fix-pass,
    // finding 2).
    const parentCwd = this.host.get(parentId)?.cwd;
    // The specialist's own static fields, captured HERE (not read back from
    // the ledger later) — everything the eventual fallback record needs
    // besides the run outcome itself is already in scope as plain local
    // variables, so no extra read is needed to build one.
    const startedAt = Date.now();
    void this.runDelegation(parentId, childId, title, opts)
      .then(
        (run) => {
          // WHY: retain the actual outcome BEFORE readback. Both the write
          // acknowledgement and read can fail after a successful commit;
          // takeInMemoryFallback reconciles against durable state later.
          // No detached-handler storage reads means no read rejection can
          // escape this chain or discard the only copy of the report.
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
          // runDelegation's own catch already attempted a 'failed' write
          // (updateIfRunning, log-only on failure) before rethrowing this
          // same error. Retain it without reading storage, exactly like a
          // successful report; durable-state reconciliation happens at idle.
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
        // Belt-and-suspenders against an unhandled-rejection risk: a
        // `.finally` callback that itself throws makes the chain's OWN
        // resulting promise reject, and nothing downstream awaits or catches
        // it (this whole chain is `void`-fired). Neither call is expected to
        // throw (both are synchronous Map/Set bookkeeping), but "not
        // expected to" is exactly the standard this method exists to raise
        // past — see the class-level WHY on this same chain. Both branches
        // above already catch their own ledger-write failures internally, so
        // this chain's overall promise cannot reject on their account either.
        try { this.host.releaseReservation(reservation); } catch (err) {
          log('ERROR', 'NativeSessionHost', 'failed to release a background specialist reservation', { childId, parentId, error: String(err) });
        }
        try { this.host.deliveries.queueDelivery(parentId); } catch (err) {
          log('ERROR', 'NativeSessionHost', 'failed to queue a background specialist delivery', { childId, parentId, error: String(err) });
        }
      });
  }

  /** Task 5: one line per NON-DELIVERED delegation for `sessionId`
   *  (its parent), or null when there's nothing to report. "Zero cost" here
   *  is about the MODEL's context window, not disk I/O: a null return injects
   *  nothing, so a session that never delegates never pays a status line —
   *  but reaching that null still costs one `listFor` read of the delegation
   *  sidecar (native-home.ts readJson's fast ENOENT path) on every turn, same
   *  as resume()'s reconcileDelegations and getHistory()'s card-replay merge
   *  (Task 9) each pay one more such read per call for the identical reason:
   *  correctness requires checking, and checking a missing sidecar is cheap
   *  but not free. A record with `delivered: true` never appears: its report
   *  already rode into the parent's history, so restating it here would be
   *  stale noise, not a status.
   *
   *  Fix pass, Finding 1: NO step count on the running line. `steps` is only
   *  ever written by the ledger's write path AT COMPLETION (see
   *  spawnSpecialist's `update(...steps: run.steps...)`) — recordStart never
   *  sets it, so a RUNNING record's `steps` is ALWAYS undefined; there is no
   *  live, per-child step counter surfaced anywhere a status line could read
   *  from without reaching into spawnSpecialist/createChild's own bookkeeping
   *  (out of scope here — a different in-flight lane owns those methods). The
   *  old `step ${r.steps ?? 0}` therefore rendered a permanently-wrong
   *  "step 0" for the ENTIRE life of every running child — a known-wrong
   *  number, not an approximation, and the never-mislead-the-model rule does
   *  not allow reporting it. Elapsed time (which IS live and real) is
   *  reported instead; nothing invented fills the gap.
   *
   *  `stale` likewise only ever surfaces the ledger's own boolean (Task 7 sets
   *  it) — this method never re-derives staleness. Fix pass, Finding 2: the
   *  "no activity for {m}m" minute count is worded as a FLOOR ("at least"),
   *  not a measurement — the ledger stores no last-activity TIMESTAMP, only
   *  the boolean, so there is no exact duration to surface, and the actual
   *  threshold that fired can be the 5m in-tool one, not the 2m idle one this
   *  reports. What IS true by construction (setStale below) is that `stale`
   *  never flips true before SPECIALIST_IDLE_STALE_MS has elapsed with no
   *  activity, so "at least" is always accurate even when it understates.
   *
   *  Fix pass, Finding 3 (original): 'interrupted' gets its OWN line, not the
   *  running-record's "finished — report delivery pending" wording — a parent
   *  teardown killed the child (see updateIfRunning's WHY comment above), so
   *  no claim ever gets made against this record and no report ever arrives.
   *
   *  Final-review fix (Finding 1): 'failed' used to get the SAME
   *  "no report will arrive" treatment as 'interrupted', on the reasoning
   *  that claimUndelivered() (delegation-ledger.ts) "only ever claims
   *  status === 'completed' records". That eligibility was later widened
   *  (Important 4, final review) to claim 'completed' OR 'failed' — a
   *  background run that dies still owes the parent a typed
   *  "[Background specialist failed] ..." notice, not silence — so telling
   *  the model no report is coming was, from that point on, actively wrong:
   *  the model would be told nothing is coming and then have one arrive a
   *  turn or two later. 'failed' now gets the SAME "delivery pending" framing
   *  as 'completed', with the real failureText named inline (never a guessed
   *  cause — error-message-standards.md). Only 'interrupted' still says "no
   *  report will arrive", because that one claim stayed true.
   *
   *  The final branch below is an explicit `switch`, not a trailing
   *  `if`/`else` — a plain `else` would silently render any FUTURE fifth
   *  DelegationRecord status as "interrupted" instead of failing to compile;
   *  the `never` assignment in `default` turns that into a typecheck error
   *  the day the status union grows. */
  // 2026-09-09: no longer injected every turn (that block kept helpers
  // top-of-mind and invited the "report now" steers the transcript audit
  // measured, and re-inserting it each turn threw away cached prompt prefix).
  // Now the text behind Task's `list: true` — read on demand, like Codex's
  // list_agents and Hermes's delegate_task(action='list').
  buildSpecialistStatus(sessionId: string, cwd: string): string | null {
    if (!this.host.ledger) return null;
    const lines = this.host.ledger.listFor(cwd, sessionId)
      .filter((r) => !r.delivered)
      .map((r) => {
        switch (r.status) {
          case 'running': {
            const elapsedS = Math.max(0, Math.round((Date.now() - r.startedAt) / 1000));
            // A helper paused on an approval is reported as exactly that, so the
            // assistant can point the person at the card instead of treating
            // the helper as broken or redoing its step.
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
            // Exhaustiveness guard: a status literal added to
            // DelegationRecord['status'] without a case here fails `tsc`
            // right here (assigning a non-`never` type to `never`), instead
            // of silently falling through and mislabeling the new status.
            const _exhaustive: never = r.status;
            return `${r.title} (${r.agentType}): ${_exhaustive}`;
          }
        }
      });
    return lines.length > 0 ? lines.join('\n') : null;
  }

  /** Task 9 — every run record for `sessionId`'s (as PARENT) live
   *  specialist delegations, projected through the SAME toRunView the
   *  ledger's own change listener uses to build the specialists:event push
   *  (see the 'specialists-event' emit in the constructor above). A renderer
   *  that just reloaded rebuilds its tool cards from the on-disk transcript
   *  (TRANSCRIPT_REPLAY), but nothing in that replay re-sends a helper's
   *  CURRENT status — the card's status IS its run record (R2) — so
   *  ipc-handlers replays these the same way it replays open permission asks
   *  just above (pendingAskEventsFor).
   *
   *  cwd comes from `this.live`, not a caller-supplied argument: getHistory()
   *  already returns null for a non-live session for the identical reason
   *  (see its own comment) — a dead session's specialists have no live turn
   *  left to act on their status, so this matches that same "only when it IS
   *  live" contract instead of inventing a second one.
   *
   *  Bounded to the newest SPECIALIST_REPLAY_MAX_RECORDS. NOT the spawn budget:
   *  that budget resets with every app start while the ledger keeps growing, so
   *  capping at it (as this once did, keeping the OLDEST 30) hid the newest runs
   *  — see the slice below. */
  specialistRunsFor(sessionId: string): SpecialistRunView[] {
    const entry = this.host.get(sessionId);
    if (!entry || !this.host.ledger) return [];
    // WHY newest-N, not the first 30 (audit 2026-10-22 B5): the old
    // `.slice(0, 30)` kept the OLDEST records. The spawn budget (30) resets with
    // every app start while the ledger file keeps growing (real ledgers hold
    // 31-82 records), so the newest runs — including ones still running — got no
    // status on reopen, on a phone or in a second window. A generous bound on
    // the NEWEST records keeps replay cheap without hiding current work.
    return this.host.ledger.listFor(entry.cwd, sessionId)
      .slice(-SPECIALIST_REPLAY_MAX_RECORDS)
      .map((rec) => this.runViewFor(sessionId, rec));
  }

  /** Re-push the card of every finished background helper whose report the assistant has
   *  not read yet, so its "held" / "waiting" line follows a hold starting or lifting (B8). */
  pushUndeliveredReports(sessionId: string, records: DelegationRecord[]): void {
    for (const rec of records) {
      if (rec.background && !rec.delivered && (rec.status === 'completed' || rec.status === 'failed')) {
        this.host.emit({ kind: 'run', sessionId, run: this.runViewFor(sessionId, rec) } satisfies SpecialistsEvent);
      }
    }
  }

  /** The card-facing view of one ledger record, with the one fact only the host
   *  knows: whether this parent's deliveries are held after a Stop (B8). */
  runViewFor(parentId: string, rec: DelegationRecord): SpecialistRunView {
    // B7: an outcome whose disk write failed still wins over the stale 'running'
    // row, so a later unrelated write (e.g. delivery bookkeeping) cannot flip
    // the card back to spinning. Dropped as soon as the disk shows a final status.
    const unwritten = this.unwrittenOutcomes.get(rec.childId);
    if (unwritten) {
      if (rec.status === 'running') rec = { ...rec, ...unwritten };
      else this.unwrittenOutcomes.delete(rec.childId);
    }
    return toRunView(rec, { held: !!this.host.get(parentId)?.holdDeliveries });
  }
}
