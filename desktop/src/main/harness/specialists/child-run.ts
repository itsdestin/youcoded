/** Drive one helper's turns to a final report: failure detection, the empty-report nudge, the stuck flag, usage. */
import type { NativeSendResult, TranscriptEvent } from '../../../shared/types';
import type { LiveEntry } from '../native-session-host';
import { log } from '../../logger';
import { helperCutOffNote } from '../truncation-recovery';
import type { DelegationLedger } from './delegation-ledger';
import { SPECIALIST_IDLE_STALE_MS, SPECIALIST_IN_TOOL_STALE_MS } from './limits';

// The ONE reminder a silent specialist gets before its run is called a failure
// (retry budget 1, spec §3). Deliberately a single short sentence: it is sent
// as an ordinary user turn, so anything longer competes with the brief for the
// child's attention.
const EMPTY_REPORT_NUDGE = 'Your final message is your report — reply with your findings now.';

// Task 7: poll cadence for the staleness check in runSpecialist. Deliberately
// much finer than either threshold (SPECIALIST_IDLE_STALE_MS/
// SPECIALIST_IN_TOOL_STALE_MS, 120s/300s) so a crossing is caught within
// seconds, not up to a whole threshold late. Not exported: nothing outside
// runSpecialist needs to know how often this checks, only what it checks.
const STALE_CHECK_INTERVAL_MS = 5_000;

/** What one specialist run produced. `usage` is summed across the run's turns
 *  (the brief turn plus a nudge turn, if one was needed). */
export interface SpecialistRunResult {
  report: string;
  /** Tool calls the child made, plus its final answering step. The transcript
   *  has no per-step event, so this is counted from `tool-use` events rather
   *  than read off the driver — good enough for a progress/telemetry number,
   *  and it over-counts a step that emitted parallel tool calls. */
  steps: number;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number };
}

/** A specialist run's spend so far, carried OUT on the error when the run
 *  throws. `runSpecialist` accumulates it in a closure local and only ever
 *  returned it on the success path, so a helper that was stopped or hit an
 *  error reported nothing at all — the whole bill for a run that may have
 *  worked for several turns (Destin, 2026-09-16). */
export interface SpecialistRunError extends Error {
  specialistUsage?: SpecialistRunResult['usage'];
  /** Audit 2026-10-22 B1: the run ended because the USER pressed Stop (the
   *  child saw a user-interrupt), not because anything went wrong. The ledger
   *  records that as 'interrupted' ("Stopped"), never 'failed'. */
  stoppedByUser?: true;
}

export interface ChildRunHost {
  get(sessionId: string): LiveEntry | undefined;
  has(sessionId: string): boolean;
  send(sessionId: string, text: string): NativeSendResult;
  isWaitingOnUser(sessionId: string): boolean;
  ledger?: DelegationLedger;
}

/** Drive ONE specialist child to completion and return its last message.
 *
 *  Failure detection is EVENT-based, not promise-based: the child's turn
 *  drain (`entry.running`) never rejects — runTurns try/catches its send()
 *  (see send()) — so awaiting it only tells us the turn SETTLED, never
 *  whether it succeeded. The transcript stream is what says which: a
 *  `session-error` means the provider/stream failed, while `user-interrupt`
 *  means the user (or a parent teardown) stopped it.
 *
 *  Throws (typed, with the child id) on every no-report outcome; the Task
 *  tool renders that as an isError result for the parent model to read. */
export async function runSpecialistTurns(host: ChildRunHost, childId: string, prompt: string): Promise<SpecialistRunResult> {
  const entry = host.get(childId);
  if (!entry) throw new Error(`the specialist session ${childId} was gone before its work could start.`);

  // Fix (review): parentId and parentCwd used to be passed in as two extra
  // parameters from spawnSpecialist, duplicating data createChild already
  // stamped onto this child's own live entry — a future second call site
  // could pass either out of sync with what's actually on `entry`. Both are
  // derived here instead: parentSessionId is set unconditionally by
  // createChild for every specialist child, and parentCwd is the one-hop
  // lookup spawnSpecialist itself does (host.get(parentId)?.cwd) — NOT
  // entry.cwd, which is this CHILD's own workDir, not its parent's.
  const parentId = entry.parentSessionId;
  const parentCwd = parentId ? host.get(parentId)?.cwd : undefined;

  // ---- Task 7: heartbeat staleness, flags-never-kills --
  // Liveness is heartbeat-based, not wall-clock: a slow local model doing a
  // long prefill emits text-less `assistant-thinking` heartbeats that count
  // as activity below (session-store.ts drops them from disk, but the
  // emitter still fires), so it is never flagged. `stale` only ever informs
  // the Task 5 status block and the ledger — nothing here aborts,
  // interrupts, or fails the child; the user's interrupt and the model's own
  // `interrupt: true` are the only things that ever end a run.
  let lastActivityAt = Date.now();
  const openTools = new Set<string>();      // toolUseIds with no tool-result yet
  let isStale = false;                      // mirrors the ledger's `stale` field
  const setStale = (next: boolean) => {
    if (isStale === next) return;           // write ONLY on transitions — not every poll tick
    isStale = next;
    if (host.ledger && parentCwd && parentId) {
      // Fire-and-forget, same log-only/never-fatal contract every other
      // ledger write in this method follows: a bookkeeping failure must
      // never disturb a run that is otherwise healthy. updateIfRunning (not
      // update) so a flag can't resurrect/overwrite a record that already
      // reached a terminal status (interrupted/failed/completed) elsewhere.
      // parentId's `&&` check here is belt-and-suspenders for the type
      // checker (entry.parentSessionId is optional on LiveEntry) — createChild
      // always sets it for a specialist child, so this method is only ever
      // reached with both defined.
      host.ledger.updateIfRunning(parentCwd, parentId, childId, { stale: next }).catch((err) => {
        log('ERROR', 'NativeSessionHost', 'failed to record specialist staleness in the ledger', { childId, parentId, error: String(err) });
      });
    }
  };
  const staleCheck = setInterval(() => {
    // Waiting on the person is not being stuck: helper asks have no timeout
    // (2026-09-16), so a helper can sit here for hours. Count the wait as
    // activity, so the clock restarts from the answer.
    if (host.isWaitingOnUser(childId)) { lastActivityAt = Date.now(); setStale(false); return; }
    const threshold = openTools.size > 0 ? SPECIALIST_IN_TOOL_STALE_MS : SPECIALIST_IDLE_STALE_MS;
    if (Date.now() - lastActivityAt >= threshold) setStale(true);
  }, STALE_CHECK_INTERVAL_MS);

  // ---- Observation state, written by the listener below ----
  let errorText: string | null = null;      // a session-error ended a turn
  let interrupted = false;                  // Stop / parent teardown reached the child
  // Assistant text since the last tool-use. Text emitted BEFORE a tool call
  // is narration ("let me check X"), not the report — the report is whatever
  // the child says after its final tool call, so a tool-use resets this.
  let sinceLastTool = '';
  let steps = 0;
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
  /** Fold one event's token counts into this run's total. FOUR event types
   *  carry them — a completed turn, an interrupted one, a failed one, and the
   *  child's own summarize call — and this accumulator is the only route any
   *  of them has into the parent's totals. Absent usage adds nothing; a run
   *  that measured nothing reports nothing rather than a fabricated zero. */
  const addSpend = (u: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number } | undefined): void => {
    if (!u) return;
    usage.inputTokens += u.inputTokens; usage.outputTokens += u.outputTokens;
    usage.cacheReadTokens += u.cacheReadTokens; usage.cacheCreationTokens += u.cacheCreationTokens;
  };
  // Task 12, item 4 — compaction-finalize: counts SPONTANEOUS auto-compactions
  // (data.autoCompaction, harness-session.ts's maybeCompact) during this run.
  // A small local context window can force more than one across a long
  // delegated task (spec §3: a designed path, not an edge case) — on the
  // SECOND one, tell the child to wrap up rather than let it compact its way
  // through the whole window and still never report. `steered` caps this at
  // once per child even if a third compaction fires later in the same run.
  let autoCompactionCount = 0;
  let steered = false;
  let lastStopReason = '';

  const onEvent = (event: TranscriptEvent) => {
    // Task 7: ANY event is activity — including a text-less
    // assistant-thinking heartbeat, which is exactly what keeps a slow
    // local prefill from ever being flagged stale. Also the transition
    // point that unflags a child that WAS stale: its next event, whatever
    // type, proves it is alive again.
    lastActivityAt = Date.now();
    setStale(false);
    switch (event.type) {
      case 'assistant-text':
        sinceLastTool += String(event.data.text ?? '');
        break;
      case 'tool-use':
        if (event.data.toolUseId) openTools.add(event.data.toolUseId);
        steps += 1;
        sinceLastTool = '';
        break;
      case 'tool-result':
        // Task 7: closes the window the in-tool (longer) threshold covers —
        // once every open call has its result, silence reverts to the
        // shorter idle threshold. Everything else about this event type
        // (persisting the result) is handled elsewhere; the listener only
        // cares about the tool remaining "open" for staleness purposes.
        if (event.data.toolUseId) openTools.delete(event.data.toolUseId);
        break;
      case 'turn-complete':
        addSpend(event.data.usage);
        lastStopReason = String(event.data.stopReason ?? '');   // WHY: tells the parent when the helper was cut off
        break;
      // An abandoned turn is billed like any other: since 2026-09-16 the
      // harness carries what the completed steps spent on BOTH of these
      // events, and this accumulator is the only route a specialist's spend
      // has into the parent's totals. Stopping a helper mid-run is ordinary,
      // not an edge case.
      case 'session-error':
        addSpend(event.data.usage);
        errorText = String(event.data.text ?? '').trim() || null;
        break;
      case 'user-interrupt':
        addSpend(event.data.usage);
        interrupted = true;
        break;
      case 'compact-summary':
        // The child's OWN summarize request. Counted here for the same reason
        // turn-complete is: this accumulator is the only route a specialist's
        // spend has into the parent's totals (emitSubagentUsage below), and a
        // child's compact-summary is not in SUBAGENT_DISPLAY_TYPES, so it never
        // reaches the parent's stream either — the tokens were billed and
        // counted absolutely nowhere. Not an edge case: the wrap-up steer just
        // below exists precisely because a small local window compacts a
        // specialist run repeatedly (fix 2026-09-16).
        addSpend(event.data.usage);
        if (event.data.autoCompaction) {
          autoCompactionCount += 1;
          if (autoCompactionCount === 2 && !steered) {
            steered = true;
            // Injection is a MESSAGE, never a prompt edit — postSteer
            // queues this as a <steer> user-role history entry drained at the
            // next turn-loop iteration boundary, same as any other course
            // correction. A false return (no turn in flight) is fine to
            // ignore here: the child's turn just ended on its own, in which
            // case there is nothing left for a steer to interrupt.
            entry.session.postSteer(
              'You are running low on room even after summarizing. Stop new exploration — '
              + 'write up what you have and finish with your report now.',
            );
          }
        }
        break;
      default:
        break;   // every other type is persistence-only for this purpose
    }
  };
  entry.session.on('transcript-event', onEvent);

  /** Run one turn and wait for its whole drain to settle. */
  const runTurn = async (text: string): Promise<void> => {
    sinceLastTool = '';
    const res = host.send(childId, text);
    // send() only refuses for reasons that cannot apply to a freshly-minted,
    // idle child (not live / queue full) — so this is a wiring bug, not a
    // model outcome, and it says exactly which refusal happened.
    if (res.status !== 'sent') throw new Error(`the specialist session ${childId} refused its turn (${res.status}${'reason' in res && res.reason ? `: ${res.reason}` : ''}).`);
    await entry.running;
  };

  /** The report this turn produced, or null when the child said nothing. */
  const reportSoFar = (): string | null => sinceLastTool.trim() || null;

  /** Turn the run's terminal conditions into a typed throw. Checked after
   *  EVERY turn, because the nudge turn can fail the same ways the first one
   *  can. */
  const throwIfEnded = (): void => {
    if (errorText) throw new Error(`${errorText} (specialist session ${childId})`);
    if (interrupted) throw Object.assign(new Error(`the specialist was stopped before it could report (specialist session ${childId}).`), { stoppedByUser: true as const });
    // The parent was destroyed / quiesced mid-run, which cascade-destroys its
    // children — there is no session left to nudge or read from.
    if (!host.has(childId)) throw new Error(`the specialist session ${childId} was torn down before it could report.`);
  };

  try {
    await runTurn(prompt);
    throwIfEnded();

    let report = reportSoFar();
    if (report === null) {
      // ONE nudge, then accept or fail (retry budget 1, spec §3).
      await runTurn(EMPTY_REPORT_NUDGE);
      throwIfEnded();
      report = reportSoFar();
    }
    if (report === null) {
      // WHY the cause: silence after a cut-off is not the helper declining to answer.
      const why = lastStopReason === 'max_tokens' ? ' It was cut off at its reply length limit.' : lastStopReason === 'thinking_exhausted' ? ' It used up its whole reply allowance thinking.' : '';
      throw new Error(`the specialist finished without producing a report — no final message, even after one reminder.${why} (specialist session ${childId}).`);
    }
    // WHY: a helper cut off at its reply limit used to hand back a half report as if it were whole.
    report += helperCutOffNote(lastStopReason) ?? '';
    // +1 for the step that produced the final message (see SpecialistRunResult).
    return { report, steps: steps + 1, usage };
  } catch (err) {
    // `usage` is a closure local, so a throw out of this method used to take
    // the whole run's bill with it — a helper stopped after five real turns
    // reported zero. Carry it out on the error instead; runDelegation's catch
    // reports it while the child is still live for its price card to be read.
    // A copy, not the live object: nothing after this may keep adding to what
    // has already been reported.
    if (err instanceof Error) (err as SpecialistRunError).specialistUsage = { ...usage };
    throw err;
  } finally {
    // Detach BEFORE the caller tears the session down, so this listener can
    // never observe teardown-time events (and so a run that throws does not
    // leave a listener attached to a session the caller may keep alive).
    entry.session.off('transcript-event', onEvent);
    // Task 7: cleared on EVERY exit path (success, throw, or nudge) — a
    // leaked interval per child would keep the process awake and pile up
    // across every specialist ever spawned.
    clearInterval(staleCheck);
  }
}
