/** What waits to be told to a chat (helper reports, command notices), delivered at idle boundaries and safe gaps. */
import type { InjectedMeta } from '../../../shared/types';
import type { LiveEntry } from '../native-session-host';
import type { NativeHome } from '../../native-home';
import { log } from '../../logger';
import type { SessionStore } from '../session-store';
import type { ShellRegistry } from '../shell-registry';
import { trackWrite } from '../tracked-write';
import { DelegationLedger, isOwnerAlive, type DelegationRecord } from './delegation-ledger';
import type { SpecialistCatalog } from './catalog';
import { formatSpecialistReport } from './report';

/** One run's report: a resumed helper keeps its card id, so the run number tells them apart. */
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
  // Chats with a background report waiting; the count is re-read from the ledger.
  private pendingDeliveryParents = new Set<string>();
  // Reports whose ledger write did not land. Memory only, lost on restart: retrying
  // the same write would fail the same way.
  private inMemoryFallback = new Map<string, { parentId: string; rec: DelegationRecord }>();
  // Background-command notices: not helper runs, delivered the same way, in memory only.
  private pendingHostNotices = new Map<string, Array<{ text: string; meta?: InjectedMeta }>>();

  // Entries with a delivery pass running. Weak: the mark dies with that chat generation.
  private draining = new WeakSet<LiveEntry>();

  constructor(private host: DeliveryHost) {}

  hasWaiting(sessionId: string): boolean {
    return this.pendingDeliveryParents.has(sessionId) || this.pendingHostNotices.has(sessionId);
  }

  /** After its helpers are gone; a reopen re-queues from the ledger. */
  forgetReports(sessionId: string): void { this.pendingDeliveryParents.delete(sessionId); }

  /** What only this chat could have received. */
  forget(sessionId: string): void {
    for (const [childId, fb] of this.inMemoryFallback) {
      if (fb.parentId === sessionId) this.inMemoryFallback.delete(childId);
    }
    this.pendingHostNotices.delete(sessionId);
  }

  /** A helper can finish after its parent was destroyed. */
  clearFallbacks(): void { this.inMemoryFallback.clear(); }

  private clearFallbackForRun(parentId: string, rec: DelegationRecord): void {
    // A new run may have started; remove only this run's copy.
    const fallback = this.inMemoryFallback.get(rec.childId);
    if (fallback?.parentId === parentId && (fallback.rec.runNumber ?? 1) === (rec.runNumber ?? 1)) this.inMemoryFallback.delete(rec.childId);
  }

  private restoreFallback(parentId: string, rec: DelegationRecord): void {
    // Never replace a newer run's only copy.
    if (!this.inMemoryFallback.has(rec.childId)) this.inMemoryFallback.set(rec.childId, { parentId, rec });
  }

  private takeInMemoryFallback(parentId: string): { childId: string; rec: DelegationRecord } | undefined {
    // A failed write may have committed: never inject the copy until readback rules
    // that out. A failed read throws before deleting.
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

  /** Holds a report only while the parent is live; a destroyed one can never read it, so it would leak. */
  stashFallbackIfParentAlive(parentId: string, childId: string, rec: DelegationRecord): void {
    if (!this.host.has(parentId)) {
      log('WARN', 'NativeSessionHost', 'a background specialist finished after its parent session was already destroyed — the report has nowhere left to be delivered', { childId, parentId });
      return;
    }
    this.inMemoryFallback.set(childId, { parentId, rec });
  }

  /** Marks a report waiting and wakes an idle chat. Mid-turn, the running turn delivers it at its safe gaps. */
  queueDelivery(parentId: string, recovered = false): void {
    this.pendingDeliveryParents.add(parentId);
    const entry = this.host.get(parentId);
    if (entry) entry.deliveryVersion = (entry.deliveryVersion ?? 0) + 1;
    // Reports recovered at reopen wait for the user; a live one lifts the hold.
    if (entry && recovered) { entry.holdDeliveries = true; entry.holdFromReopen = true; }
    else if (entry?.holdFromReopen) { entry.holdDeliveries = false; entry.holdFromReopen = false; }
    this.kickIdle(parentId);
  }

  /** An idle chat needs a no-op turn to reach the delivery pass, which drains both lanes. */
  kickIdle(parentId: string): void {
    const entry = this.host.get(parentId);
    if (!entry || !this.host.entryReady(entry) || !this.host.isIdle(parentId)) return;
    // Held after Stop: it goes in with the user's next message.
    if (entry.holdDeliveries) return;
    // Not past a takeover's flush.
    if (entry.quiescing) return;
    this.host.startIdlePass(parentId, entry);
  }

  /** Queues a notice for a live chat; otherwise logs it as dropped. */
  queueHostNotice(
    parentId: string,
    text: string,
    meta: InjectedMeta,
    // The caller's words, so the log says what was lost.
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
    // Lifts only the reopen hold, not a Stop.
    if (entry.holdFromReopen) { entry.holdDeliveries = false; entry.holdFromReopen = false; }
    this.kickIdle(parentId);
  }

  /** The text injected for one ledger record: the report with its preamble, or the recorded failure.
   *  `concurrentReporters` is shared by the whole pass. */
  private formatDelivery(sessionId: string, cwd: string, rec: DelegationRecord, concurrentReporters: number): { text: string; reportPath?: string } {
    if (rec.status === 'failed') {
      return { text: `[Background specialist failed] ${rec.title} (${rec.agentType}): ${rec.failureText ?? 'unknown error'}. Partial transcript: specialist session ${rec.childId}.` };
    }
    const minutesAgo = Math.max(0, Math.round((Date.now() - rec.startedAt) / 60000));
    const preamble = `[Background specialist finished] ${rec.title} (${rec.agentType}) completed the task you delegated ("${rec.description}", started ${minutesAgo}m ago, ${rec.steps ?? 0} steps).\n\n`;
    const specialist = this.host.specialistCatalog.roster(cwd).resolve(rec.agentType);
    // The ledger's copy is capped, so read the spill file for the full text when it exists.
    const spilledBody = rec.reportPath ? this.host.nativeHome?.readSessionArtifact(rec.reportPath) : undefined;
    const readSucceeded = typeof spilledBody === 'string';
    const rawBody = readSucceeded ? spilledBody : (rec.rawReport ?? '');
    if (!specialist) return { text: preamble + rawBody };
    // A path is reused, or `body` rewritten, only when known to be the full report.
    const bodyIsFull = readSucceeded || !rec.reportPath;
    const spilled = formatSpecialistReport(this.host, {
      parentId: sessionId, childId: rec.childId, specialist, title: rec.title, body: rawBody, concurrentReporters,
      reportPath: readSucceeded ? rec.reportPath : undefined,
      bodyIsFull,
    });
    return { text: preamble + spilled.text, reportPath: spilled.reportPath };
  }

  /** After a restart: marks dead owners' running records interrupted, releases their
  *  leases and queues undelivered reports. Live owners are left alone. */
  async reconcile(parentId: string, cwd: string): Promise<void> {
    if (!this.host.ledger) return;
    let records: DelegationRecord[];
    try {
      records = this.host.ledger.listFor(cwd, parentId);
    } catch (err) {
      log('WARN', 'NativeSessionHost', 'reconcileDelegations: failed to read the ledger — skipping restart reconcile for this resume', { parentId, error: String((err as any)?.message ?? err) });
      return;
    }
    // A report may be in the transcript though the ledger never heard.
    // null = transcript unreadable: dead owners are still cleaned up (that needs no transcript), nothing is delivered.
    let receipts: Set<string> | null;
    // Host notes already in the transcript, to tell which stopped helpers the model has been told about.
    let notes = '';
    try {
      const events = records.some(r => r.background && !r.delivered) ? await this.host.store.readEventsAsync(parentId, cwd) : [];
      notes = events.flatMap(e => (e.type === 'user-message' && e.data.injected === 'specialist-report' ? [e.data.text ?? ''] : [])).join('\n');
      receipts = new Set(events.flatMap(e => {
        if (e.type !== 'user-message' || e.data.injected !== 'specialist-report') return [];
        const meta = e.data.injectedMeta;
        return meta && 'childId' in meta ? [reportKey(meta.childId, meta.parentToolCallId, meta.runNumber)] : [];
      }));
    } catch (err) {
      // Absence proves nothing unless the whole transcript was read.
      log('WARN', 'NativeSessionHost', 'delivery receipt reconcile could not read transcript', { parentId, error: String(err) });
      receipts = null;
    }
    let hasUndelivered = false;
    for (const rec of records) {
      if (receipts && rec.background && !rec.delivered && (!rec.claimedBy || !isOwnerAlive(rec.claimedBy))) {
        try {
          if (receipts.has(reportKey(rec.childId, rec.parentToolCallId, rec.runNumber))) {
            await this.host.ledger.confirmDelivered(cwd, parentId, rec.childId, rec.runNumber ?? 1);
            continue;
          }
          // No receipt: a crash between marker and injection left it unshown.
          if (rec.injectionAttempted) await this.host.ledger.update(cwd, parentId, rec.childId, { injectionAttempted: false });
        } catch (err) {
          log('WARN', 'NativeSessionHost', 'delivery receipt reconcile failed', { childId: rec.childId, error: String(err) });
          continue;
        }
      }
      if ((rec.status === 'running' && !isOwnerAlive(rec.owner)) ||
          (rec.claimedBy && !isOwnerAlive(rec.claimedBy))) {
        try {
          // Rechecked under the lock.
          await this.host.ledger.reconcileOwner(cwd, parentId, rec);
        } catch (err) {
          log('WARN', 'NativeSessionHost', 'reconcileDelegations: dead-owner cleanup failed', { parentId, childId: rec.childId, error: String((err as any)?.message ?? err) });
        }
      }
      // The original snapshot: only background 'completed' or 'failed' runs owe a delivery.
      if (rec.background && (rec.status === 'completed' || rec.status === 'failed') && !rec.delivered) hasUndelivered = true;
    }
    if (!receipts) return;
    if (hasUndelivered) this.queueDelivery(parentId, true); // recovered at reopen: held for the user's next message
    this.noteStoppedHelpers(parentId, cwd, notes);
  }

  /** A background helper cut off before it finished owes no report, so the assistant would still believe it is
   *  working. One note, held for the person's next message (never a model call of its own). Its receipt is the note in
   *  the transcript: a chat closed before then is told again. */
  private noteStoppedHelpers(parentId: string, cwd: string, notes: string): void {
    const entry = this.host.get(parentId);
    if (!entry || !this.host.ledger) return;
    const key = (r: DelegationRecord) => `id ${r.childId}, run ${r.runNumber ?? 1}`;
    let stopped: DelegationRecord[];
    try {
      stopped = this.host.ledger.listFor(cwd, parentId).filter(r => r.background && r.status === 'interrupted' && r.cutOff && !r.delivered && !notes.includes(key(r)));
    } catch (err) {
      log('WARN', 'NativeSessionHost', 'could not list stopped helpers', { parentId, error: String(err) });
      return;
    }
    if (!stopped.length) return;
    const list = stopped.map(r => `- "${r.title}" (${r.agentType}), ${key(r)}`).join('\n');
    const queued = this.pendingHostNotices.get(parentId) ?? [];
    // Pushed directly: queueHostNotice lifts the reopen hold and would start a paid reply by itself.
    queued.push({ text: `[Background helpers stopped] These stopped before they finished and are not running:\n\n${list}\n\nIf the work is still needed, resume one with Task, giving its id as task_id.` });
    this.pendingHostNotices.set(parentId, queued);
    entry.holdDeliveries = true;
    entry.holdFromReopen = true;
  }

  /** 'turn': a model turn. 'splice': written into history with no model call (after a Stop). */
  private deliverNotice(entry: LiveEntry, mode: 'turn' | 'splice' | 'boundary', text: string, meta?: InjectedMeta): Promise<void> {
    // 'boundary': history only, in the running turn's gap; never a second turn.
    return mode === 'turn' ? entry.session.runNotice(text, meta) : entry.session.spliceNotice(text, meta);
  }

  async drainDeliveries(sessionId: string, entry: LiveEntry, mode: 'turn' | 'splice' | 'boundary'): Promise<void> {
    // A notice turn has boundaries of its own; items being injected are already marked.
    const outerDrain = this.draining.has(entry);
    if (outerDrain && mode !== 'boundary') return;
    this.draining.add(entry);
    try {
      let version: number | undefined;
      do {
        version = entry.deliveryVersion;
        await this.drainDeliveriesInner(sessionId, entry, mode);
      } while (this.host.get(sessionId) === entry && !entry.holdDeliveries && !entry.quiescing && entry.deliveryVersion !== version);
    } finally { if (!outerDrain) this.draining.delete(entry); }
  }

  private async drainDeliveriesInner(sessionId: string, entry: LiveEntry, mode: 'turn' | 'splice' | 'boundary'): Promise<void> {
    if (!this.host.entryReady(entry)) return; // park before any durable claim/injection stamp
    // Notices first, ledger or not. A failed or interrupted one stays for next time.
    const notices = this.pendingHostNotices.get(sessionId);
    if (notices) {
      while (notices.length > 0) {
        if (this.host.get(sessionId) !== entry || !this.host.entryReady(entry) || entry.holdDeliveries || entry.quiescing) break;
        // All queued shell notices go as one turn: each turn costs a whole model call.
        const head = notices[0];
        // A "still running" notice for a finished run is dropped.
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
        // Claimed before the await: one injection owner.
        for (const n of batch) { const i = notices.indexOf(n); if (i >= 0) notices.splice(i, 1); }
        const receiptsBefore = entry.noticeReceipts;
        try {
          await this.deliverNotice(entry, mode, text, meta);
        } catch (err) {
          // Only a provably uninjected batch goes back.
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
    // Background reports. A claim is a lease: delivered only after injection, so a
    // crash redelivers. The set check avoids a ledger read for chats without helpers.
    if (this.host.ledger && this.pendingDeliveryParents.has(sessionId)) {
      // Counted once, so reports landing together split the headroom. A read error gives 1.
      let concurrentReporters = 1;
      try {
        const fallbackCompletedForParent = [...this.inMemoryFallback.values()]
          .filter((e) => e.parentId === sessionId && e.rec.status === 'completed').length;
        concurrentReporters = Math.max(1, fallbackCompletedForParent + this.host.ledger.listFor(entry.cwd, sessionId)
          .filter((d) => d.status === 'completed' && !d.delivered).length);
      } catch (err) {
        log('WARN', 'NativeSessionHost', 'failed to compute concurrentReporters for this delivery pass — defaulting to 1 (a report may be formatted as if it were the only one landing)', { sessionId, error: String((err as any)?.message ?? err) });
      }
      // One loop, ledger first. Reports only append at the history's tail, never inside a
      // stream or tool call/result group: role alternation and the local prompt cache need it.
      while (this.pendingDeliveryParents.has(sessionId)) {
        if (this.host.get(sessionId) !== entry || !this.host.entryReady(entry) || entry.quiescing || entry.holdDeliveries) break;
        const claimVersion = entry.deliveryVersion;
        // A broken ledger must not strand the in-memory copies.
        let rec: DelegationRecord | null = null;
        let claimFailed = false;
        try {
          rec = await this.host.ledger.claimUndelivered(entry.cwd, sessionId);   // lease, not delivery
        } catch (err) {
          claimFailed = true;
          log('WARN', 'NativeSessionHost', 'claimUndelivered failed — falling back to the in-memory lane for this pass', { sessionId, error: String((err as any)?.message ?? err) });
        }
        if (rec) {
          // destroy() can land at any await, and a destroyed session accepts a notice nobody
          // sees: recheck and release the claim.
          if (this.host.get(sessionId) !== entry || !this.host.entryReady(entry) || entry.quiescing || entry.holdDeliveries) {
            await this.releaseClaimSafely(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId);
            break;
          }
          // Already injected: retry the confirmation only.
          if (entry.injectedReports?.has(reportKey(rec.childId, rec.parentToolCallId, rec.runNumber))) {
            try { await this.host.ledger.confirmDelivered(entry.cwd, sessionId, rec.childId, rec.runNumber ?? 1); this.clearFallbackForRun(sessionId, rec); continue; }
            catch (err) {
              log('WARN', 'NativeSessionHost', 'confirmation retry for an already-injected report failed', { childId: rec.childId, error: String(err) });
              await this.releaseClaimSafely(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId); break;
            }
          }
          // Marked before injecting, so an unreached claim is distinguishable.
          let injectionMarkerStamped = true;
          try {
            await this.host.ledger.markInjectionAttempted(entry.cwd, sessionId, rec.childId, rec.runNumber ?? 1);
          } catch (err) {
            injectionMarkerStamped = false;
            log('WARN', 'NativeSessionHost', 'markInjectionAttempted failed — proceeding with delivery anyway; see markInjectionAttempted\'s own comment for the residual duplicate risk this can leave', { childId: rec.childId, parentId: sessionId, error: String((err as any)?.message ?? err) });
          }
          try {
            const delivery = this.formatDelivery(sessionId, entry.cwd, rec, concurrentReporters);
            if (delivery.reportPath && delivery.reportPath !== rec.reportPath) {
              try {
                await this.host.ledger.update(entry.cwd, sessionId, rec.childId, { reportPath: delivery.reportPath });
              } catch (err) {
                log('WARN', 'NativeSessionHost', 'failed to record a truncation-time spill path in the ledger', { childId: rec.childId, parentId: sessionId, error: String((err as any)?.message ?? err) });
              }
            }
            if (this.host.get(sessionId) !== entry || !this.host.entryReady(entry) || entry.quiescing || entry.holdDeliveries) {
              // Never injected, so safe to retry.
              try { await this.host.ledger.cancelUnstartedInjection(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId); }
              catch (error) {
                log('WARN', 'NativeSessionHost', 'unstarted report rollback pending — will retry on the next ledger write', { sessionId, childId: rec.childId, error: String(error) });
              }
              this.queueDelivery(sessionId);
              break;
            }
            await this.deliverNotice(entry, mode, delivery.text, {
              // Card header from the same record as the text.
              childId: rec.childId, title: rec.title, agentType: rec.agentType,
              description: rec.description, status: rec.status === 'failed' ? 'failed' : 'completed',
              ...(rec.steps !== undefined ? { steps: rec.steps } : {}),
              parentToolCallId: rec.parentToolCallId,
              runNumber: rec.runNumber ?? 1,
            });
            // destroy() can land during the await.
            if (this.host.get(sessionId) !== entry) {
              await this.releaseClaimSafely(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId);
              break;
            }
            await trackWrite(entry.handoffChildDrains ??= new Set(), this.host.ledger.confirmDelivered(entry.cwd, sessionId, rec.childId, rec.runNumber ?? 1)); // only now delivered; teardown awaits this set, so a quit cannot drop the flag
            // So the fallback lane cannot deliver it twice.
            this.clearFallbackForRun(sessionId, rec);
            continue; // more ledger records may remain — try the ledger again before falling to the fallback lane
          } catch (err) {
            // Releasing must not throw past the `break`. Put the report back only if no injection was seen.
            if (this.host.get(sessionId) === entry && !entry.injectedReports?.has(reportKey(rec.childId, rec.parentToolCallId, rec.runNumber))) {
              try { await this.host.ledger.cancelUnstartedInjection(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId); }
              catch (releaseError) { log('WARN', 'NativeSessionHost', 'pre-injection marker release failed', { error: String(releaseError) }); }
            }
            await this.releaseClaimSafely(entry.cwd, sessionId, rec.childId, rec.deliveryClaimId);
            // Once the marker is written the record is never claimed again, so the log must not promise a retry.
            const retryNote = injectionMarkerStamped
              ? 'the injection marker was already stamped before this failure, so claimUndelivered will never reclaim this record again — this report will not be retried'
              : 'markInjectionAttempted itself failed above, so this record MAY still be reclaimed at the next idle boundary (not guaranteed — see markInjectionAttempted\'s own comment on the ambiguity when its own write fails)';
            log('WARN', 'NativeSessionHost', `background specialist delivery failed — ${retryNote}`, { childId: rec.childId, parentId: sessionId, error: String((err as any)?.message ?? err) });
            break;
          }
        }
        // Second lane: reports whose write never landed. An unreadable ledger defers it.
        let fallback: ReturnType<ParentDeliveries['takeInMemoryFallback']>;
        try { fallback = this.takeInMemoryFallback(sessionId); }
        catch (error) {
          log('WARN', 'NativeSessionHost', 'fallback outcome readback failed — deferring delivery', { sessionId, error: String(error) });
          break;
        }
        // Keep the wake-up, without spinning.
        if (!fallback) {
          if (!claimFailed && entry.deliveryVersion !== claimVersion) continue;
          if (!claimFailed) this.pendingDeliveryParents.delete(sessionId);
          break;
        }
        // Also Stop or takeover: this is the only copy.
        if (this.host.get(sessionId) !== entry || entry.holdDeliveries || entry.quiescing) {
          this.restoreFallback(sessionId, fallback.rec); // put it back — never delivered, so never drop it
          break;
        }
        if (entry.injectedReports?.has(reportKey(fallback.childId, fallback.rec.parentToolCallId, fallback.rec.runNumber))) continue;
        try {
          // No `meta`: it would draw this as a helper card instead of plain text.
          await this.deliverNotice(entry, mode, this.formatDelivery(sessionId, entry.cwd, fallback.rec, concurrentReporters).text);
          if (this.host.get(sessionId) !== entry) {
            // destroy() landed mid-notice: keep it.
            this.restoreFallback(sessionId, fallback.rec);
            break;
          }
        } catch (err) {
          // A real delivery failure: put it back for the next idle boundary.
          this.restoreFallback(sessionId, fallback.rec);
          log('WARN', 'NativeSessionHost', 'in-memory fallback specialist delivery failed — will retry at the next idle boundary', { childId: fallback.childId, parentId: sessionId, error: String((err as any)?.message ?? err) });
          break;
        }
      }
    }
  }

  /** Releases a claim lease and logs a failure that would otherwise vanish. */
  private async releaseClaimSafely(parentCwd: string, parentId: string, childId: string, expectedClaimId?: string): Promise<void> {
    try {
      // WHY: an outgoing generation must not release a replacement's newer lease.
      await this.host.ledger?.releaseClaim(parentCwd, parentId, childId, expectedClaimId);
    } catch (err) {
      log('WARN', 'NativeSessionHost', 'releaseClaim failed — the delivery lease may stay held until owner-liveness reconcile releases it', { parentId, childId, error: String((err as any)?.message ?? err) });
    }
  }
}
