/**
 * What waits to be told to a conversation: finished helpers' reports and background-command
 * notices, delivered at its idle boundaries and safe gaps.
 */
import * as path from 'path';
import type { InjectedMeta, TranscriptEvent } from '../../../shared/types';
import type { LiveEntry } from '../native-session-host';
import type { NativeHome } from '../../native-home';
import { log } from '../../logger';
import { nativeStoreSlug } from '../../slug-encoding';
import type { SessionStore } from '../session-store';
import type { ShellRegistry } from '../shell-registry';
import { trackWrite } from '../tracked-write';
import { DelegationLedger, OWNER, RAW_REPORT_CAP_CHARS, isOwnerAlive, type DelegationRecord } from './delegation-ledger';
import type { SpecialistCatalog } from './catalog';
import { formatSpecialistReport, SPECIALIST_REPORT_SPILL_SUBDIR } from './report';

/** Pop (remove) the first in-memory fallback report belonging to `parentId`,
 *  if any — the delivery loop's second-choice lane, tried only after the
 *  ledger has nothing more claimable. Removing on read (not just on
 *  successful delivery) would risk losing it to a runNotice failure with no
 *  way to retry, so callers that fail to actually deliver must put it back;
 *  see the delivery loop's own catch for that half. */
/** Card #148: identity of ONE run's report. A resumed helper keeps its row and its original card id
 *  (parentToolCallId) but gets a higher runNumber, so the number is what tells run 2's report from run 1's. */
export function reportKey(childId: string, parentToolCallId: string | undefined, runNumber: number | undefined): string {
  return JSON.stringify([childId, parentToolCallId, runNumber ?? 1]);
}

export interface DeliveryHost {
  get(sessionId: string): LiveEntry | undefined;
  has(sessionId: string): boolean;
  entryReady(entry: LiveEntry): boolean;
  isIdle(sessionId: string): boolean;
  /** Start a turn drain that only delivers what is waiting. */
  startIdlePass(sessionId: string, entry: LiveEntry): void;
  shell(sessionId: string): ShellRegistry | undefined;
  store: SessionStore;
  ledger?: DelegationLedger;
  nativeHome?: NativeHome;
  specialistCatalog: SpecialistCatalog;
}

export class ParentDeliveries {
  // Task 4 — parent session ids with at least one background
  // specialist report waiting to be injected. Drained by runTurns' own tail
  // (after its queue-drain loop, before entry.inFlight = false) and by
  // queueDelivery() itself when the parent is already idle. A Set, not a
  // counter: membership is all that matters — the delivery loop re-reads the
  // real count from the ledger every time it runs.
  private pendingDeliveryParents = new Set<string>();
  // Task 4 fix-pass 2 — in-memory fallback delivery lane. WHY this exists:
  // runDelegation's own completion write is deliberately log-only on failure
  // (a bookkeeping failure must never relabel a real run 'failed'), and fix
  // pass 1's answer was a SECOND ledger write fired synchronously right after
  // the first failed. Re-review rejected that: DelegationLedger.update() and
  // .updateIfRunning() both bottom out in the SAME NativeHome.mutateJson call
  // against the SAME sidecar file, so a systemic cause (disk full,
  // permissions, corrupt file, lock exhaustion) reproduces on the retry
  // identically — it raised the illusion of resilience, not the fact of it.
  // This map is what replaces that retry: when the completion write is
  // confirmed NOT to have landed (see the read-back in spawnSpecialistBackground's
  // .then handlers), the report the child actually produced is held here,
  // keyed by childId, until the delivery loop injects it. WHAT THIS DOES NOT
  // GIVE YOU: durability. If the app restarts before the delivery loop drains
  // this entry, the report is gone — nothing durable was ever written for it.
  // That loss is accepted ONLY because the parent already receives the report
  // in THIS session, at the very next idle boundary, same as a normal
  // ledger-backed delivery — see the delivery loop in runTurns below.
  private inMemoryFallback = new Map<string, { parentId: string; rec: DelegationRecord }>();
  // Plan 1b Task 8 — plain-text notices for a parent that are NOT a specialist
  // RUN outcome (a DelegationRecord): today the producers are background
  // shell commands (onShellLongRunning / onShellExit below). Kept as its own,
  // much simpler lane rather than shoehorned into DelegationRecord's
  // completed/failed status machine. It still lands through the SAME idle-boundary injection
  // mechanism Task 4 built for background completions (kickIdleDeliveryPass +
  // drainDeliveries' runNotice call) rather than a second delivery path.
  // Purely in-memory, like inMemoryFallback above: an app restart losing an
  // unread notice is an accepted loss, not a durability promise
  // this lane makes.
  // G-1: notices now carry the structured meta the renderer folds into a
  // card; shell notices ready in one drain are concatenated into ONE turn (D8).
  private pendingHostNotices = new Map<string, Array<{ text: string; meta?: InjectedMeta }>>();

  constructor(private host: DeliveryHost) {}

  hasWaiting(sessionId: string): boolean {
    return this.pendingDeliveryParents.has(sessionId) || this.pendingHostNotices.has(sessionId);
  }

  /** A closed chat's waiting report ids. Cleared after its helpers are gone (they may queue one); a reopen re-queues from the ledger. */
  forgetReports(sessionId: string): void { this.pendingDeliveryParents.delete(sessionId); }

  /** What only this conversation could ever have received: held report copies and queued notices. */
  forget(sessionId: string): void {
    for (const [childId, fb] of this.inMemoryFallback) {
      if (fb.parentId === sessionId) this.inMemoryFallback.delete(childId);
    }
    this.pendingHostNotices.delete(sessionId);
  }

  /** Quit: a helper that finished after its parent was destroyed can still have stashed a copy. */
  clearFallbacks(): void { this.inMemoryFallback.clear(); }

  private report(parentId: string, input: Parameters<typeof formatSpecialistReport>[1]): { text: string; reportPath?: string } {
    return formatSpecialistReport({ nativeHome: this.host.nativeHome, parent: this.host.get(parentId) }, input);
  }

  private clearFallbackForRun(parentId: string, rec: DelegationRecord): void {
    // WHY: a completed notice turn may already have started a NEW run of this child; remove only this run's copy.
    const fallback = this.inMemoryFallback.get(rec.childId);
    if (fallback?.parentId === parentId && (fallback.rec.runNumber ?? 1) === (rec.runNumber ?? 1)) this.inMemoryFallback.delete(rec.childId);
  }

  private restoreFallback(parentId: string, rec: DelegationRecord): void {
    // Never replace a newer run's sole fallback copy after an old notice await.
    if (!this.inMemoryFallback.has(rec.childId)) this.inMemoryFallback.set(rec.childId, { parentId, rec });
  }

  private takeInMemoryFallback(parentId: string): { childId: string; rec: DelegationRecord } | undefined {
    // WHY: a rejected outcome write may have committed. Never inject its
    // memory copy until readback rules out durable delivery/attempt/lease.
    // A failed read throws before deleting anything; the idle pass defers.
    const cwd = this.host.get(parentId)?.cwd;
    const records = this.host.ledger && cwd ? this.host.ledger.listFor(cwd, parentId) : [];
    for (const [childId, entry] of this.inMemoryFallback) {
      if (entry.parentId === parentId) {
        const durable = records.find((record) => record.childId === childId);
        if (durable?.delivered || durable?.injectionAttempted ||
            (durable && durable.status !== 'running')) {
          this.inMemoryFallback.delete(childId); // durable lane owns terminal outcomes
          continue;
        }
        if (durable?.claimedBy) continue;
        this.inMemoryFallback.delete(childId);
        return { childId, rec: entry.rec };
      }
    }
    return undefined;
  }

  /** Stash a background completion/failure into the in-memory fallback lane
   *  — but only if the parent might still come back to read it.
   *
   *  WHY this guard exists (Task 4 fix pass 4, Finding 4): destroy()'s own
   *  inMemoryFallback sweep only removes entries present AT THE MOMENT it
   *  runs — it has no way to see an entry stashed by THIS chain's `.then`
   *  handler landing AFTER a plain (non-shutdown) destroy() has already
   *  dropped `parentId` from `this.live`. That is the exact ordering a
   *  background run's own completion produces: the child keeps running for
   *  a while after its parent could, independently, be destroyed. Without
   *  this check, such an entry would sit in the map — reachable by nothing,
   *  since drainDeliveries only ever drains a LIVE parent's queue — until
   *  destroyAll()'s own belt-and-suspenders `.clear()` at app quit: a real
   *  leak for the rest of the app's run, not just a delayed delivery.
   *  Checking HERE, at the write site, closes it at the source instead of
   *  reactively: a torn-down parent can never come back to read this
   *  either way (see the field's own WHY above), so there is nothing to
   *  gain by holding it — the report is honestly logged as undeliverable
   *  rather than silently leaked in memory. */
  stashFallbackIfParentAlive(parentId: string, childId: string, rec: DelegationRecord): void {
    if (!this.host.has(parentId)) {
      log('WARN', 'NativeSessionHost', 'a background specialist finished after its parent session was already destroyed — the report has nowhere left to be delivered', { childId, parentId });
      return;
    }
    this.inMemoryFallback.set(childId, { parentId, rec });
  }

  /** Task 4 — mark `parentId` as having a background report waiting, and kick
   *  a delivery pass immediately if the parent is ALREADY idle (nothing else
   *  is going to reach runTurns' own post-drain tail on its own in that case).
   *  When the parent is mid-turn, this only records the pending flag — that
   *  same tail (reached from the real, in-flight turn once it finishes) is
   *  what actually drains it. Delivery happens at an idle boundary, or (card #148) at the
   *  running driver's own safe gaps (after a completed response / tool batch), where it is
   *  appended at the history TAIL only: never inside a stream, a tool run or a call/result
   *  group, so role alternation and the local prompt cache's prefix stay intact.
   *
   *  startTurns() claims the idle slot SYNCHRONOUSLY, in the same
   *  tick as the isIdle() check — mirroring send()'s own dispatch — so a
   *  send() racing in right after this call queues behind the delivery pass
   *  instead of racing HarnessSession's turn re-entrancy guard. The
   *  dispatched "first" turn is a no-op: it exists only to get INTO runTurns
   *  from an idle start — runTurns' own tail (the SAME delivery-loop code a
   *  real turn reaches too) is what actually injects the report(s). */
  queueDelivery(parentId: string, recovered = false): void {
    this.pendingDeliveryParents.add(parentId);
    const entry = this.host.get(parentId);
    if (entry) entry.deliveryVersion = (entry.deliveryVersion ?? 0) + 1;
    // WHY: reports recovered at reopen wait for the user's next message (no
    // unprompted model turn on an old chat); a live arrival lifts that hold.
    if (entry && recovered) { entry.holdDeliveries = true; entry.holdFromReopen = true; }
    else if (entry?.holdFromReopen) { entry.holdDeliveries = false; entry.holdFromReopen = false; }
    this.kickIdle(parentId);
  }

  /** Shared by queueDelivery (the ledger lane) and queueHostNotice (the
   *  plain-notice lane, below): if the parent is ALREADY idle, nothing else
   *  is going to reach runTurns' own post-drain tail on its own, so dispatch
   *  a no-op "first" turn just to get INTO runTurns from an idle start —
   *  drainDeliveries (runTurns' own tail) is what actually injects whatever
   *  is now pending, and drains BOTH lanes in one pass regardless of which
   *  one triggered the kick. */
  kickIdle(parentId: string): void {
    const entry = this.host.get(parentId);
    if (!entry || !this.host.entryReady(entry) || !this.host.isIdle(parentId)) return;
    // Held after Stop (see LiveEntry.holdDeliveries): the report stays queued
    // and rides in with the user's next message instead of waking the model.
    if (entry.holdDeliveries) return;
    // Nor while a takeover winds the session down (quiesce): the report stays
    // queued rather than waking the model past the flush.
    if (entry.quiescing) return;
    this.host.startIdlePass(parentId, entry);
  }

  /** Plan 1b Task 8 — queue a plain-text notice for `parentId`, delivered the
   *  same way a background completion is (see pendingHostNotices' own WHY).
   *  Guarded on parent liveness the same way stashFallbackIfParentAlive is:
   *  a torn-down parent can never come back to read this, so there is
   *  nothing to gain by holding it in memory forever — log it as
   *  undeliverable instead of silently leaking. */
  queueHostNotice(
    parentId: string,
    text: string,
    meta: InjectedMeta,
    // Why a caller-supplied message: each producer knows what was lost, and a
    // generic line printed about a finished build would be misleading (review I5).
    whyDropped: string,
  ): void {
    if (!this.host.has(parentId)) {
      log('WARN', 'NativeSessionHost', whyDropped, { parentId });
      return;
    }
    const arr = this.pendingHostNotices.get(parentId) ?? [];
    arr.push({ text, meta });
    this.pendingHostNotices.set(parentId, arr);
    const entry = this.host.get(parentId)!;
    entry.deliveryVersion = (entry.deliveryVersion ?? 0) + 1;
    // WHY: a live notice lifts the reopen-only hold (see LiveEntry.holdFromReopen); a Stop hold stays.
    if (entry.holdFromReopen) { entry.holdDeliveries = false; entry.holdFromReopen = false; }
    this.kickIdle(parentId);
  }

  /** Task 4 — format one claimed ledger record into the text runNotice()
   *  injects. Success wraps formatSpecialistReport (now concurrency-aware)
   *  with a preamble that reminds the parent what it delegated; failure is a
   *  short, typed notice built from the ledger's own failureText — never a
   *  guessed cause (error-message-standards.md). `concurrentReporters` is
   *  computed ONCE by the caller for the whole delivery pass (see runTurns),
   *  not per-record, because every report drained in the SAME pass is
   *  competing for the same slice of the parent's headroom regardless of
   *  delivery order within the pass. Returns `reportPath` alongside the text
   *  (Task 10) so the caller can persist a NEWLY-created truncation-time spill
   *  to the ledger — a failed/missing-specialist body has none to give.
   *
   *  `cwd`: the LIVE parent entry's cwd, passed by the
   *  caller rather than re-derived here — resolves rec.agentType against the
   *  parent's OWN per-cwd roster (a project's specialists folders live at
   *  its cwd, not at some default), instead of the bare built-in lookup. */
  private formatDelivery(sessionId: string, cwd: string, rec: DelegationRecord, concurrentReporters: number): { text: string; reportPath?: string } {
    if (rec.status === 'failed') {
      return { text: `[Background specialist failed] ${rec.title} (${rec.agentType}): ${rec.failureText ?? 'unknown error'}. Partial transcript: specialist session ${rec.childId}.` };
    }
    const minutesAgo = Math.max(0, Math.round((Date.now() - rec.startedAt) / 60000));
    const preamble = `[Background specialist finished] ${rec.title} (${rec.agentType}) completed the task you delegated ("${rec.description}", started ${minutesAgo}m ago, ${rec.steps ?? 0} steps).\n\n`;
    const specialist = this.host.specialistCatalog.roster(cwd).resolve(rec.agentType);
    // Fix (Task 4 fix-pass, finding 1): rec.rawReport is the copy that rode in
    // the ledger file, already capped at RAW_REPORT_CAP_CHARS by
    // DelegationLedger.update() on every write — formatting from it alone
    // would understate the report's true size in formatSpecialistReport's own
    // truncation notice for anything the completion handler had to spill to
    // disk. When a spill file exists, read the FULL body back from disk so
    // that notice's totals are accurate; fall back to the capped ledger copy
    // only if the spill file itself can't be read (e.g. deleted out from
    // under us) — a missing spill file must never fail delivery outright.
    const spilledBody = rec.reportPath ? this.host.nativeHome?.readSessionArtifact(rec.reportPath) : undefined;
    const readSucceeded = typeof spilledBody === 'string';
    const rawBody = readSucceeded ? spilledBody : (rec.rawReport ?? '');
    if (!specialist) return { text: preamble + rawBody };
    // Critical fix pass 1 (external review 2026-08-13): reportPath is reused
    // ONLY when the read two lines up actually just proved the file is still
    // there — passing rec.reportPath through unconditionally (as before pass
    // 1) made formatSpecialistReport treat it as truthy and skip its own
    // write-guard, so a spill file deleted out from under us still got named
    // in the footer as "Full report saved to: <path>".
    //
    // Critical fix pass 2 (2026-08-13): pass 1 stopped there, but its OWN fix
    // still lied — when the read fails, `rawBody` above falls back to
    // `rec.rawReport`, the ledger's copy that DelegationLedger.update() caps
    // at RAW_REPORT_CAP_CHARS on every write. That capped copy is not the
    // full report. Passing it as `body` with `reportPath: undefined` sent it
    // into formatSpecialistReport's ordinary "no path yet, please spill"
    // branch, which dutifully wrote the CAPPED copy to the exact filename
    // the real full body might still legitimately live at — clobbering a
    // possibly-recoverable file with a strictly worse one, and then naming
    // that same path as "Full report saved to" once the overwrite succeeded.
    // `bodyIsFull` tells formatSpecialistReport the truth about what `body`
    // actually is: full (`readSucceeded`, real disk content) or, when there
    // was never a completion-time spill at all (`!rec.reportPath`), the
    // ledger copy that in that case genuinely IS the whole report because it
    // was never capped in the first place. Any other case (read failed AND a
    // spill path exists in the ledger) is neither — reportPath stays
    // undefined AND bodyIsFull stays false, so formatSpecialistReport must
    // neither reuse a path it can't prove is current NOR write a lesser body
    // over one that might still be.
    const bodyIsFull = readSucceeded || !rec.reportPath;
    const spilled = this.report(sessionId, {
      parentId: sessionId, childId: rec.childId, specialist, title: rec.title, body: rawBody, concurrentReporters,
      reportPath: readSucceeded ? rec.reportPath : undefined,
      bodyIsFull,
    });
    return { text: preamble + spilled.text, reportPath: spilled.reportPath };
  }

  /**
   * Restart recovery — reconcile this parent's delegation ledger
   * against reality the moment its session becomes live again. Three
   * independent passes, each individually guarded (a bookkeeping failure here
   * must never cost the user their session — the standing rule every other
   * ledger call in this file already follows):
   *
   *  1. A record still marked 'running' whose owner process is gone really
   *     did stop — nothing ever wrote its outcome, because the process that
   *     would have written it is the one that died. Marked 'interrupted'
   *     HONESTLY, never 'failed' or silently dropped: the child is an
   *     ordinary session the user can still pick back up by its task_id.
   *  2. A record holding a delivery LEASE (`claimedBy`) whose owner is dead
   *     has that lease released — delegation-ledger.ts's module comment: a
   *     claim is a lease, not a delivery, so a dead owner's lease must not
   *     block redelivery forever (the crash-between-claim-and-injection gap,
   *     external review 2026-08-12).
   *  3. A record that is 'completed' and undelivered is queued via the
   *     EXISTING delivery machinery (queueDelivery/drainDeliveries) so its
   *     report lands at the first idle boundary after resume — this never
   *     builds a second delivery path.
   *
   *  Only ever touches records whose owner FAILS isOwnerAlive — a lease or a
   *  'running' record belonging to a still-live process (including this
   *  process, mid-run) is left completely alone.
   */
  async reconcile(parentId: string, cwd: string): Promise<void> {
    if (!this.host.ledger) return;
    let records: DelegationRecord[];
    try {
      records = this.host.ledger.listFor(cwd, parentId);
    } catch (err) {
      log('WARN', 'NativeSessionHost', 'reconcileDelegations: failed to read the ledger — skipping restart reconcile for this resume', { parentId, error: String((err as any)?.message ?? err) });
      return;
    }
    // Card #148: a report may already be in the durable transcript even though its ledger write never
    // landed (or the app died between the marker and the injection). Match records to the transcript's
    // report receipts so restart neither replays a shown report nor excludes an unshown one forever.
    let receipts: Set<string>;
    try {
      const events = records.some(r => r.background && !r.delivered) ? await this.host.store.readEventsAsync(parentId, cwd) : [];
      receipts = new Set(events.flatMap(e => {
        if (e.type !== 'user-message' || e.data.injected !== 'specialist-report') return [];
        const meta = e.data.injectedMeta;
        return meta && 'childId' in meta ? [reportKey(meta.childId, meta.parentToolCallId, meta.runNumber)] : [];
      }));
    } catch (err) {
      // Absence is evidence only after a successful, complete transcript read.
      log('WARN', 'NativeSessionHost', 'delivery receipt reconcile could not read transcript', { parentId, error: String(err) });
      return;
    }
    let hasUndelivered = false;
    for (const rec of records) {
      if (rec.background && !rec.delivered && (!rec.claimedBy || !isOwnerAlive(rec.claimedBy))) {
        try {
          if (receipts.has(reportKey(rec.childId, rec.parentToolCallId, rec.runNumber))) {
            await this.host.ledger.confirmDelivered(cwd, parentId, rec.childId, rec.runNumber ?? 1);
            continue;
          }
          // WHY: a complete durable transcript holds no receipt, so a marker-before-injection crash left
          // an unshown report. Never infer this from delivered=false alone.
          if (rec.injectionAttempted) await this.host.ledger.update(cwd, parentId, rec.childId, { injectionAttempted: false });
        } catch (err) {
          log('WARN', 'NativeSessionHost', 'delivery receipt reconcile failed', { childId: rec.childId, error: String(err) });
          continue;
        }
      }
      if ((rec.status === 'running' && !isOwnerAlive(rec.owner)) ||
          (rec.claimedBy && !isOwnerAlive(rec.claimedBy))) {
        try {
          // WHY: recheck the exact run/claim under lock, not this stale snapshot.
          await this.host.ledger.reconcileOwner(cwd, parentId, rec);
        } catch (err) {
          log('WARN', 'NativeSessionHost', 'reconcileDelegations: dead-owner cleanup failed', { parentId, childId: rec.childId, error: String((err as any)?.message ?? err) });
        }
      }
      // Read from the ORIGINAL snapshot, not a re-fetch — a record just
      // marked 'interrupted' above can never also be 'completed'/'failed'
      // here, so there is no ordering hazard in checking the pre-reconcile
      // status.
      //
      // Fix (Important 4, final review): claimUndelivered's own eligibility
      // (delegation-ledger.ts) was deliberately widened to 'completed' OR
      // 'failed' — a dead background child still owes the parent a typed
      // failure notice, not silence. This flag stayed 'completed'-only, so a
      // parent whose ONLY undelivered record was 'failed' never got queued
      // after a restart: the ledger delivery lane was skipped entirely and
      // the failure notice never arrived, even though claimUndelivered itself
      // was perfectly willing to hand it over once asked.
      //
      // Fix (external review 2026-08-13, the foreground re-delivery finding):
      // `rec.background` gates this too, mirroring claimUndelivered's own new
      // gate — a foreground record can sit 'completed'/'failed' + undelivered
      // forever (delivery already happened inline as the tool result;
      // nothing ever calls confirmDelivered on the failure branch), and
      // that's expected, not a bug. Without this gate, reopening the
      // conversation would call queueDelivery() for a parent whose only
      // "undelivered" record claimUndelivered will now always refuse to
      // claim — harmless (the kicked pass would just find nothing), but a
      // wasted no-op turn on every resume, and untrue to this method's own
      // "queued ... so its report lands" class comment above.
      if (rec.background && (rec.status === 'completed' || rec.status === 'failed') && !rec.delivered) hasUndelivered = true;
    }
    // One call regardless of how many records are undelivered — queueDelivery
    // just marks the parent pending and kicks a pass if it's already idle;
    // drainDeliveries itself drains every eligible record in the ledger, not
    // just one.
    if (hasUndelivered) this.queueDelivery(parentId, true); // recovered at reopen: held for the user's next message
  }

  /** The idle-boundary delivery pass: drains both the durable ledger lane and
   *  the in-memory fallback lane for `sessionId` until neither has anything
   *  left, or a destroy() race stops the pass early. Split out of runTurns so
   *  the "no throw escapes, inFlight always clears" guarantee at that
   *  function's try/finally applies here as a BACKSTOP even though every
   *  ledger call below is already individually guarded — belt AND suspenders,
   *  not either/or: the per-call guards are what let a broken ledger lane
   *  still fall through to the fallback lane in the SAME pass (see below);
   *  the outer finally is what protects against a throw from anywhere this
   *  function didn't anticipate. */
  /** `mode` — 'turn': each notice is a real model turn (runNotice); 'splice':
   *  each notice is written into history and the transcript with NO model
   *  call (spliceNotice) — the post-Stop path, run right before the user's
   *  next message so the model reads the reports as that message's context. */
  private deliverNotice(entry: LiveEntry, mode: 'turn' | 'splice' | 'boundary', text: string, meta?: InjectedMeta): Promise<void> {
    // 'boundary' (card #148): history-only, inside the active driver's completed-response / tool-batch
    // gap. Active continuation, not a Stop-held splice and never a reentrant turn.
    return mode === 'turn' ? entry.session.runNotice(text, meta) : entry.session.spliceNotice(text, meta);
  }

  async drainDeliveries(sessionId: string, entry: LiveEntry, mode: 'turn' | 'splice' | 'boundary'): Promise<void> {
    // WHY: a notice turn also reaches a response/tool boundary and may splice OTHER results before a human
    // correction; items being injected are removed/marked first, so they cannot consume themselves.
    const outerDrain = entry.deliveryDraining;
    if (outerDrain && mode !== 'boundary') return;
    entry.deliveryDraining = true;
    try {
      let version: number | undefined;
      do {
        version = entry.deliveryVersion;
        await this.drainDeliveriesInner(sessionId, entry, mode);
      } while (this.host.get(sessionId) === entry && !entry.holdDeliveries && !entry.quiescing && entry.deliveryVersion !== version);
    } finally { entry.deliveryDraining = outerDrain; }
  }

  private async drainDeliveriesInner(sessionId: string, entry: LiveEntry, mode: 'turn' | 'splice' | 'boundary'): Promise<void> {
    if (!this.host.entryReady(entry)) return; // park before any durable claim/injection stamp
    // Plan 1b Task 8: plain-text host notices drain FIRST, unconditionally —
    // no `this.host.ledger` gate, since this lane exists whether or not a
    // NativeHome/ledger was ever wired (see pendingHostNotices' own WHY).
    // Same destroy()-race shape as the ledger loop below: recheck liveness
    // before AND after the injecting await, and leave the text in place
    // (don't shift it off) on either a destroy race or a genuine runNotice
    // failure, so the next idle boundary retries it.
    const notices = this.pendingHostNotices.get(sessionId);
    if (notices) {
      while (notices.length > 0) {
        if (this.host.get(sessionId) !== entry || !this.host.entryReady(entry) || entry.holdDeliveries || entry.quiescing) break;
        // D8: every shell notice already queued goes out as ONE turn — each
        // runNotice is a full model turn over the whole conversation, so three
        // builds finishing during one busy turn must not cost three turns.
        // Any other notice keeps its one-per-turn shape.
        const head = notices[0];
        // A still-running mark (2026-09-16) is only true while the run is
        // still running: one that finished while the mark waited behind a
        // busy turn is dropped here — its finished notice, queued behind it,
        // says the truth. Otherwise the model would be told "still running"
        // right above a card that already says it exited, and answer it.
        if (head.meta?.kind === 'shell-running') {
          const reg = this.host.shell(sessionId);
          if (!head.meta.runs.some((r) => reg?.get(r.shellId)?.status === 'running')) { notices.shift(); continue; }
        }
        const headKind = head.meta?.kind;
        const batched = headKind === 'shell' || headKind === 'shell-running';
        const batch = batched ? notices.filter((n) => n.meta?.kind === headKind) : [head];
        const text = batch.map((n) => n.text).join('\n\n');
        const meta: InjectedMeta | undefined = headKind === 'shell'
          ? { kind: 'shell', runs: batch.flatMap((n) => (n.meta?.kind === 'shell' ? n.meta.runs : [])) }
          : headKind === 'shell-running'
            ? { kind: 'shell-running', runs: batch.flatMap((n) => (n.meta?.kind === 'shell-running' ? n.meta.runs : [])) }
            : head.meta;
        // Card #148: claim BEFORE awaiting. The driver's nested safe boundary may consume newer notices,
        // but never the batch being injected (one injection owner).
        for (const n of batch) { const i = notices.indexOf(n); if (i >= 0) notices.splice(i, 1); }
        const receiptsBefore = entry.noticeReceipts;
        try {
          await this.deliverNotice(entry, mode, text, meta);
        } catch (err) {
          // Only a provably uninjected batch goes back; an observed injection is never replayed.
          if (entry.noticeReceipts === receiptsBefore && this.host.get(sessionId) === entry) {
            const pending = this.pendingHostNotices.get(sessionId) ?? [];
            pending.unshift(...batch);
            this.pendingHostNotices.set(sessionId, pending);
          }
          log('WARN', 'NativeSessionHost', 'host notice delivery failed — uninjected notices stay pending for the next boundary', { sessionId, error: String((err as any)?.message ?? err) });
          break;
        }
        if (this.host.get(sessionId) !== entry) break; // destroy raced the notice itself
      }
      if (notices.length === 0 && this.pendingHostNotices.get(sessionId) === notices) this.pendingHostNotices.delete(sessionId);
    }
    // WHY (spec §3, Task 4; card #148): background completions inject as a synthetic user-role
    // turn at an idle boundary, or are spliced history-only at the driver's safe gaps (appended at
    // the tail, never inside a stream, tool run or call/result group: role alternation + the local
    // prompt cache prefix both depend on that). A claim is a LEASE: delivered flips
    // only after the injected turn has run. A crash between claim and
    // injection leaves a dead-owner lease that Task 9's reconcile releases —
    // the report is re-delivered after restart, never lost. Guarded on
    // `pendingDeliveryParents.has(sessionId)` first (cheap, in-memory) so this
    // never pays for a ledger read on the common case (a session with no
    // specialists, ever).
    if (this.host.ledger && this.pendingDeliveryParents.has(sessionId)) {
      // Snapshotted ONCE, before the pass starts: every report drained in
      // THIS pass shares the parent's headroom together, so each is formatted
      // as if all of them are landing at once — not optimistically
      // re-measured smaller after an earlier one in the SAME pass has already
      // been confirmed delivered (the 1a arithmetic pin: computeReportBudget
      // splits headroom across CONCURRENT reporters, and everything queued
      // here became concurrent the moment it queued while the parent was busy).
      // Counts only 'completed' records: a 'failed' record's notice is a
      // short, fixed string built straight from failureText in formatDelivery
      // — it never goes through formatSpecialistReport's budget math, so it
      // isn't a "reporter" competing for headroom in the sense this count means.
      // Includes the in-memory fallback lane's own 'completed' entries for
      // this parent — those are just as much competing
      // for the same headroom in this pass as a ledger-backed one is.
      //
      // Fix (Task 4 fix pass 4, Finding 5): `this.host.ledger.listFor(...)` reads
      // the sidecar file straight off disk (NativeHome.readJson) and CAN
      // throw on a real I/O error (anything but ENOENT rethrows — see its
      // own comment) — unlike every ledger call inside the while loop below,
      // this one was unguarded, so a throw here escaped this whole function
      // before the loop even started, with nothing to log it: not a wedge
      // (runTurns' outer finally still clears inFlight) and not a lost
      // report (the pending flag is untouched, so the next idle boundary
      // retries) — but silent, unlike every other ledger failure in this
      // file. Guarded here the same way: log, then degrade to the
      // single-reporter default rather than let a purely cosmetic budget
      // computation abort a delivery pass that could otherwise still
      // succeed via claimUndelivered/takeInMemoryFallback below.
      let concurrentReporters = 1;
      try {
        const fallbackCompletedForParent = [...this.inMemoryFallback.values()]
          .filter((e) => e.parentId === sessionId && e.rec.status === 'completed').length;
        concurrentReporters = Math.max(1, fallbackCompletedForParent + this.host.ledger.listFor(entry.cwd, sessionId)
          .filter((d) => d.status === 'completed' && !d.delivered).length);
      } catch (err) {
        log('WARN', 'NativeSessionHost', 'failed to compute concurrentReporters for this delivery pass — defaulting to 1 (a report may be formatted as if it were the only one landing)', { sessionId, error: String((err as any)?.message ?? err) });
      }
      // ONE loop drains both lanes: the ledger (durable, tried first every
      // iteration) and the in-memory fallback (Task 4 fix-pass 2 — tried only
      // once the ledger has nothing left to claim). A single loop, rather
      // than two sequential ones, is what keeps every `break` below reaching
      // the SAME `entry.inFlight = false` at the bottom — an early `return`
      // here would leave a session permanently stuck "in flight".
      while (this.pendingDeliveryParents.has(sessionId)) {
        if (this.host.get(sessionId) !== entry || !this.host.entryReady(entry) || entry.quiescing || entry.holdDeliveries) break;
        const claimVersion = entry.deliveryVersion;
        // Fix: claimUndelivered itself can throw under the
        // exact systemic failure (disk full, corrupt sidecar, lock
        // exhaustion) the in-memory fallback lane exists to survive — and it
        // runs at the TOP of every iteration, before the fallback lane below
        // gets a turn. Guarding it here (rather than leaving it unguarded, as
        // it was pre-fix) is what stops that throw from both wedging the
        // session (now also backstopped by runTurns' outer finally) AND, more
        // subtly, from stranding a report already sitting safely in
        // `inMemoryFallback` by never letting this pass reach it. Treat "the
        // ledger threw" the same as "the ledger has nothing claimable this
        // iteration" — `rec` stays null and control falls through to the
        // fallback lane below in the SAME iteration.
        let rec: DelegationRecord | null = null;
        let claimFailed = false;
        try {
          rec = await this.host.ledger.claimUndelivered(entry.cwd, sessionId);   // lease, not delivery
        } catch (err) {
          claimFailed = true;
          log('WARN', 'NativeSessionHost', 'claimUndelivered failed — falling back to the in-memory lane for this pass', { sessionId, error: String((err as any)?.message ?? err) });
        }
        if (rec) {
          // Fix (Task 4 fix-pass, finding 3): destroy() (direct, or via
          // destroyAll() at app shutdown, which has no in-flight gate) can
          // land in the gap between any of this loop's awaits. destroy() sets
          // no "destroyed" flag anything here checks — it aborts the stream
          // and removeAllListeners()s the session (THAT is what actually
          // stops transcript appends being persisted), then drops it from
          // `this.live`. So `entry` can go on being a perfectly usable,
          // callable object pointing at an orphaned session that no longer
          // persists or emits anything — runNotice() on it would resolve
          // normally, having shown the report to nobody. The sibling
          // queue-drain loop above guards the exact same race with
          // `this.host.get(sessionId) !== entry`; this recheck is that same
          // guard, run before every remaining step so a destroy mid-delivery
          // releases the claimed lease (leaving the record claimable again
          // for the next real delivery pass) instead of either silently
          // confirming a report nobody saw or losing the lease forever.
          if (this.host.get(sessionId) !== entry || !this.host.entryReady(entry) || entry.quiescing || entry.holdDeliveries) {
            await this.releaseClaimSafely(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId);
            break;
          }
          // Card #148: this live generation already witnessed the genuine injection (both bookkeeping
          // writes failed earlier). Retry the confirmation only, never the model request.
          if (entry.injectedReports?.has(reportKey(rec.childId, rec.parentToolCallId, rec.runNumber))) {
            try { await this.host.ledger.confirmDelivered(entry.cwd, sessionId, rec.childId, rec.runNumber ?? 1); this.clearFallbackForRun(sessionId, rec); continue; }
            catch (err) {
              log('WARN', 'NativeSessionHost', 'confirmation retry for an already-injected report failed', { childId: rec.childId, error: String(err) });
              await this.releaseClaimSafely(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId); break;
            }
          }
          // Fix pass 5: stamp the durable "about to inject" marker strictly
          // BEFORE calling runNotice() — never after. HarnessSession.beginTurn
          // (harness-session.ts) emits the transcript event SYNCHRONOUSLY,
          // before its own first await, so by the time runNotice()'s
          // returned promise has even begun its async work the injection has
          // either already happened or (only its re-entrancy guard, which
          // cannot fire here — this loop only calls runNotice() at an idle
          // boundary) never will. This is what lets claimUndelivered tell a
          // claim that never reached runNotice() apart from one that did.
          //
          // If THIS write itself throws, we can't learn afterward whether it
          // committed (see markInjectionAttempted's own comment for the full
          // reasoning) — logged, and deliberately NOT treated as a reason to
          // abandon this delivery attempt: proceeding to runNotice() anyway.
          // Tracked so the catch below can say something TRUE about whether
          // a later failure is retryable, instead of assuming it always is
          // (final-review fix — see that catch's own comment).
          let injectionMarkerStamped = true;
          try {
            await this.host.ledger.markInjectionAttempted(entry.cwd, sessionId, rec.childId, rec.runNumber ?? 1);
          } catch (err) {
            injectionMarkerStamped = false;
            log('WARN', 'NativeSessionHost', 'markInjectionAttempted failed — proceeding with delivery anyway; see markInjectionAttempted\'s own comment for the residual duplicate risk this can leave', { childId: rec.childId, parentId: sessionId, error: String((err as any)?.message ?? err) });
          }
          try {
            const delivery = this.formatDelivery(sessionId, entry.cwd, rec, concurrentReporters);
            // Task 10: a NEWLY-created truncation-time spill (delivery.reportPath
            // absent from the claimed record) gets recorded in the ledger too —
            // own try/catch, log-only: a bookkeeping failure here must never
            // block the delivery itself, which already has the right path in
            // hand for THIS injection either way.
            if (delivery.reportPath && delivery.reportPath !== rec.reportPath) {
              try {
                await this.host.ledger.update(entry.cwd, sessionId, rec.childId, { reportPath: delivery.reportPath });
              } catch (err) {
                log('WARN', 'NativeSessionHost', 'failed to record a truncation-time spill path in the ledger', { childId: rec.childId, parentId: sessionId, error: String((err as any)?.message ?? err) });
              }
            }
            if (this.host.get(sessionId) !== entry || !this.host.entryReady(entry) || entry.quiescing || entry.holdDeliveries) {
              // WHY: retain known-unstarted cleanup across failed/commit-then-throw writes;
              // unlike an attempted delivery, this exact claim is safe to retry.
              try { await this.host.ledger.cancelUnstartedInjection(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId); }
              catch (error) {
                log('WARN', 'NativeSessionHost', 'unstarted report rollback pending — will retry on the next ledger write', { sessionId, childId: rec.childId, error: String(error) });
              }
              this.queueDelivery(sessionId);
              break;
            }
            await this.deliverNotice(entry, mode, delivery.text, {
              // Header data for the renderer's compact SpecialistReportCard —
              // from the ledger record, the same source formatDelivery's prose
              // is written from, so header and body can never disagree.
              childId: rec.childId, title: rec.title, agentType: rec.agentType,
              description: rec.description, status: rec.status === 'failed' ? 'failed' : 'completed',
              ...(rec.steps !== undefined ? { steps: rec.steps } : {}),
              parentToolCallId: rec.parentToolCallId,
              runNumber: rec.runNumber ?? 1,
            });
            // Recheck AGAIN: destroy() can land during the runNotice() await
            // itself (no throw, per the WHY above), so confirmDelivered must
            // never be reached on a session that stopped being live while the
            // notice was in flight.
            if (this.host.get(sessionId) !== entry) {
              await this.releaseClaimSafely(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId);
              break;
            }
            await trackWrite(entry.handoffChildDrains ??= new Set(), this.host.ledger.confirmDelivered(entry.cwd, sessionId, rec.childId, rec.runNumber ?? 1)); // only now is it delivered. WHY (card #266): destroyEntry awaits this set, so a quit cannot drop the flag and re-deliver on resume
            // A ledger write CAN still land after all — the in-memory
            // fallback only exists for the window where
            // it didn't; clean up any leftover entry for the same run so it
            // can never be double-delivered by the fallback lane below.
            this.clearFallbackForRun(sessionId, rec);
            continue; // more ledger records may remain — try the ledger again before falling to the fallback lane
          } catch (err) {
            // Fix: releaseClaimSafely (not a bare await)
            // — this catch already fires from a genuine failure (runNotice or
            // confirmDelivered threw); a SECOND throw from the release call
            // itself must not escape and skip the `break` below, which is
            // what lets the fallback lane still run this same pass.
            // Card #148: when no injection was observed, the failure was provably before injection
            // (formatting, spill, marker): put the report back instead of excluding it forever.
            // Never clear after an observed injection or an ambiguous confirmation failure.
            if (this.host.get(sessionId) === entry && !entry.injectedReports?.has(reportKey(rec.childId, rec.parentToolCallId, rec.runNumber))) {
              try { await this.host.ledger.cancelUnstartedInjection(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId); }
              catch (releaseError) { log('WARN', 'NativeSessionHost', 'pre-injection marker release failed', { error: String(releaseError) }); }
            }
            await this.releaseClaimSafely(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId);
            // Final-review fix: this used to unconditionally say "will retry
            // at the next idle boundary". That was false in the dominant
            // case — markInjectionAttempted (above) durably stamps
            // injectionAttempted BEFORE runNotice() is ever called, and
            // claimUndelivered's eligibility filter (delegation-ledger.ts)
            // excludes any record with injectionAttempted set, no matter
            // what releaseClaimSafely just did to the lease. Once that
            // marker landed, THIS record can never be reclaimed again — the
            // release above only frees a lease nothing is allowed to grab.
            // The message now says what's actually true given whether the
            // marker write above succeeded; it is internal-log-only, but
            // it's exactly the line a future session would trust while
            // debugging a "report never arrived" complaint.
            const retryNote = injectionMarkerStamped
              ? 'the injection marker was already stamped before this failure, so claimUndelivered will never reclaim this record again — this report will not be retried'
              : 'markInjectionAttempted itself failed above, so this record MAY still be reclaimed at the next idle boundary (not guaranteed — see markInjectionAttempted\'s own comment on the ambiguity when its own write fails)';
            log('WARN', 'NativeSessionHost', `background specialist delivery failed — ${retryNote}`, { childId: rec.childId, parentId: sessionId, error: String((err as any)?.message ?? err) });
            break;
          }
        }
        // Ledger has nothing more claimable this pass — second-choice lane:
        // a report whose completion write never landed on disk still needs
        // to reach the parent THIS session (see inMemoryFallback's own WHY
        // for what that guarantees and what it genuinely does not).
        //
        // WHY: unknown write outcomes must not bypass durable attempt markers.
        // An unreadable sidecar defers this lane, retaining both copy and wake-up.
        let fallback: ReturnType<ParentDeliveries['takeInMemoryFallback']>;
        try { fallback = this.takeInMemoryFallback(sessionId); }
        catch (error) {
          log('WARN', 'NativeSessionHost', 'fallback outcome readback failed — deferring delivery', { sessionId, error: String(error) });
          break;
        }
        // WHY: an unreadable ledger is not an empty queue. Retain its wake-up
        // for the next ordinary idle boundary, without spinning on failed storage.
        if (!fallback) {
          // A completion queued while the empty claim awaited owns a NEW hint: look again.
          if (!claimFailed && entry.deliveryVersion !== claimVersion) continue;
          if (!claimFailed) this.pendingDeliveryParents.delete(sessionId);
          break;
        }
        // Same destroy()-race guard as the ledger path above; Stop/quiesce during the awaited claim
        // also means this copy must not be consumed (it is the only one).
        if (this.host.get(sessionId) !== entry || entry.holdDeliveries || entry.quiescing) {
          this.restoreFallback(sessionId, fallback.rec); // put it back — never delivered, so never drop it
          break;
        }
        if (entry.injectedReports?.has(reportKey(fallback.childId, fallback.rec.parentToolCallId, fallback.rec.runNumber))) continue;
        try {
          // Task 10: no ledger persistence attempt here for a newly-spilled
          // reportPath — unlike the claimed-record path above, `fallback.rec`
          // has no live ledger row in a deliverable state to attach it to (see
          // this lane's own WHY, right above); the correct path is still what
          // lands in THIS injection's footer either way.
          // WHY no meta (as before card #148): passing it would make the chat draw this report as the helper-report
          // card instead of plain text — a visible change. This lane takes the only copy before injecting, so it
          // needs no injection witness of its own.
          await this.deliverNotice(entry, mode, this.formatDelivery(sessionId, entry.cwd, fallback.rec, concurrentReporters).text);
          if (this.host.get(sessionId) !== entry) {
            // destroy() landed mid-notice: runNotice on a torn-down session
            // resolves normally without showing the report to anyone (same
            // "no throw" shape the ledger path's own recheck guards against)
            // — put the entry back so a later pass can still try.
            this.restoreFallback(sessionId, fallback.rec);
            break;
          }
          // Delivered — this was the ONLY copy (nothing durable backs it), so
          // it is intentionally NOT put back. There is no confirmDelivered to
          // call: there is no ledger record in a deliverable state for it.
        } catch (err) {
          // Delivery genuinely failed (not a destroy race) — put it back so
          // the next idle boundary retries it, same as the ledger path's
          // releaseClaim.
          this.restoreFallback(sessionId, fallback.rec);
          log('WARN', 'NativeSessionHost', 'in-memory fallback specialist delivery failed — will retry at the next idle boundary', { childId: fallback.childId, parentId: sessionId, error: String((err as any)?.message ?? err) });
          break;
        }
      }
    }
    // No `entry.inFlight = false` here — that guarantee now lives ONLY in
    // runTurns' outer try/finally (the whole point of this fix pass: one
    // control-flow guarantee, not a statement duplicated at every function
    // that happens to precede it).
  }

  /** Best-effort release of a delivery-claim lease: swallows a throw from the
   *  ledger itself rather than letting it propagate.
   *
   *  WHY this needs to exist — NOT what an earlier version of this comment
   *  claimed. All three call sites in drainDeliveries `break` UNCONDITIONALLY
   *  right after calling this, regardless of whether the release itself
   *  succeeds: every one of them exits the delivery `while` loop outright: the
   *  fallback lane is only ever reached through the DIFFERENT branch at the
   *  top of that loop (where `rec` came back null), never by falling through
   *  from here. And runTurns' own outer try/finally already
   *  guarantees `entry.inFlight` clears even if this were a bare, unguarded
   *  `await this.host.ledger.releaseClaim(...)`. So this helper is not load-bearing
   *  for either of those.
   *
   *  What it DOES earn its place for: every other ledger call in this file
   *  logs its own failure on the way out (recordDelegationStart,
   *  runDelegation, spawnSpecialist above). Without this wrapper, a
   *  releaseClaim failure would be the one ledger call in the file that fails
   *  SILENTLY — the throw would propagate out of drainDeliveries and then out
   *  of runTurns with nothing left to log it, and it would never even surface
   *  as a rejection for anything to notice: startTurns resolves
   *  `entry.running` on rejection too (`.then(resolve, resolve)`), so
   *  the error would vanish with no record anywhere, not even a delayed one.
   *  Not releasing leaves the lease claimed by this (live) session's owner
   *  marker, so claimUndelivered won't reclaim it until this session dies
   *  (Task 9's dead-owner reconcile) or a later pass recognizes it as this
   *  same process's own stale lease (fix pass 4's self-claim branch in
   *  claimUndelivered) — an honest degradation, not a silent one; logged here
   *  so it's actually visible. */
  private async releaseClaimSafely(parentCwd: string, parentId: string, childId: string, expectedClaimId?: string): Promise<void> {
    try {
      // WHY: an outgoing generation must not release a replacement's newer lease.
      await this.host.ledger?.releaseClaim(parentCwd, parentId, childId, expectedClaimId);
    } catch (err) {
      log('WARN', 'NativeSessionHost', 'releaseClaim failed — the delivery lease may stay held until owner-liveness reconcile releases it', { parentId, childId, error: String((err as any)?.message ?? err) });
    }
  }
}
