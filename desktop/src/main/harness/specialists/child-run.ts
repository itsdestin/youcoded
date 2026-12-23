/** Drive one helper's turns to a final report: failure detection, the empty-report nudge, the stuck flag, usage. */
import type { NativeSendResult, TranscriptEvent } from '../../../shared/types';
import type { LiveEntry } from '../native-session-host';
import { log } from '../../logger';
import { helperCutOffNote } from '../truncation-recovery';
import type { DelegationLedger } from './delegation-ledger';
import { SPECIALIST_IDLE_STALE_MS, SPECIALIST_IN_TOOL_STALE_MS } from './limits';
import { SPECIALIST_STOPPED_TEXT } from '../../../shared/tool-result-words';

// The one reminder a silent helper gets. Short, so it does not compete with the brief.
const EMPTY_REPORT_NUDGE = 'Your final message is your report — reply with your findings now.';

// Finer than either stale threshold.
const STALE_CHECK_INTERVAL_MS = 5_000;

/** One run's outcome; `usage` is summed over its turns. */
export interface SpecialistRunResult {
  report: string;
  /** Counted from tool-use events, plus the answering step. */
  steps: number;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number };
}

/** Carries a failed run's spend out on the error. */
export interface SpecialistRunError extends Error {
  specialistUsage?: SpecialistRunResult['usage'];
  /** The user pressed Stop: recorded as 'interrupted', never 'failed'. */
  stoppedByUser?: true;
}

export interface ChildRunHost {
  get(sessionId: string): LiveEntry | undefined;
  has(sessionId: string): boolean;
  send(sessionId: string, text: string): NativeSendResult;
  isWaitingOnUser(sessionId: string): boolean;
  ledger?: DelegationLedger;
}

/** Returns the helper's last message. The turn promise never rejects, so failure is read from events (session-error,
 *  user-interrupt). Throws, naming the child, when there is no report. */
export async function runSpecialistTurns(host: ChildRunHost, childId: string, prompt: string): Promise<SpecialistRunResult> {
  const entry = host.get(childId);
  if (!entry) throw new Error(`the specialist session ${childId} was gone before its work could start.`);

  // The parent's folder, not `entry.cwd`, which is the helper's own.
  const parentId = entry.parentSessionId;
  const parentCwd = parentId ? host.get(parentId)?.cwd : undefined;

  // Staleness only flags (status list and ledger); it never stops a run. Text-less thinking heartbeats count as
  // activity, so a slow local prefill is not flagged.
  let lastActivityAt = Date.now();
  const openTools = new Set<string>();      // toolUseIds with no tool-result yet
  let isStale = false;                      // mirrors the ledger's `stale` field
  const setStale = (next: boolean) => {
    if (isStale === next) return;           // write ONLY on transitions — not every poll tick
    isStale = next;
    if (host.ledger && parentCwd && parentId) {
      // updateIfRunning, so a flag cannot overwrite a finished record.
      host.ledger.updateIfRunning(parentCwd, parentId, childId, { stale: next }).catch((err) => {
        log('ERROR', 'NativeSessionHost', 'failed to record specialist staleness in the ledger', { childId, parentId, error: String(err) });
      });
    }
  };
  const staleCheck = setInterval(() => {
    // Waiting on the person is not being stuck.
    if (host.isWaitingOnUser(childId)) { lastActivityAt = Date.now(); setStale(false); return; }
    const threshold = openTools.size > 0 ? SPECIALIST_IN_TOOL_STALE_MS : SPECIALIST_IDLE_STALE_MS;
    if (Date.now() - lastActivityAt >= threshold) setStale(true);
  }, STALE_CHECK_INTERVAL_MS);

  let errorText: string | null = null;      // a session-error ended a turn
  let interrupted = false;                  // Stop / parent teardown reached the child
  // Only text after the last tool call is the report.
  let sinceLastTool = '';
  let steps = 0;
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
  /** Every event that carries usage is counted: this is the only route to the parent's totals. */
  const addSpend = (u: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number } | undefined): void => {
    if (!u) return;
    usage.inputTokens += u.inputTokens; usage.outputTokens += u.outputTokens;
    usage.cacheReadTokens += u.cacheReadTokens; usage.cacheCreationTokens += u.cacheCreationTokens;
  };
  // A second auto-compaction in one run means a small window is filling: tell the helper once to wrap up.
  let autoCompactionCount = 0;
  let steered = false;
  let lastStopReason = '';

  const onEvent = (event: TranscriptEvent) => {
    // Any event is activity.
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
        if (event.data.toolUseId) openTools.delete(event.data.toolUseId);
        break;
      case 'turn-complete':
        addSpend(event.data.usage);
        lastStopReason = String(event.data.stopReason ?? '');   // WHY: tells the parent when the helper was cut off
        break;
      // An abandoned turn is billed like any other.
      case 'session-error':
        addSpend(event.data.usage);
        errorText = String(event.data.text ?? '').trim() || null;
        break;
      case 'user-interrupt':
        addSpend(event.data.usage);
        interrupted = true;
        break;
      case 'compact-summary':
        // Summarize calls are billed too and never reach the parent's stream.
        addSpend(event.data.usage);
        if (event.data.autoCompaction) {
          autoCompactionCount += 1;
          if (autoCompactionCount === 2 && !steered) {
            steered = true;
            // A steer is a message; false (no turn running) is fine.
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
    // Only a wiring bug can refuse an idle new child.
    if (res.status !== 'sent') throw new Error(`the specialist session ${childId} refused its turn (${res.status}${'reason' in res && res.reason ? `: ${res.reason}` : ''}).`);
    await entry.running;
  };

  /** The report this turn produced, or null when the child said nothing. */
  const reportSoFar = (): string | null => sinceLastTool.trim() || null;

  /** Checked after every turn: the nudge can fail the same ways. */
  const throwIfEnded = (): void => {
    if (errorText) throw new Error(`${errorText} (specialist session ${childId})`);
    if (interrupted) throw Object.assign(new Error(`${SPECIALIST_STOPPED_TEXT} (specialist session ${childId}).`), { stoppedByUser: true as const });
    // The parent was torn down mid-run.
    if (!host.has(childId)) throw new Error(`the specialist session ${childId} was torn down before it could report.`);
  };

  try {
    await runTurn(prompt);
    throwIfEnded();

    let report = reportSoFar();
    if (report === null) {
      await runTurn(EMPTY_REPORT_NUDGE);
      throwIfEnded();
      report = reportSoFar();
    }
    if (report === null) {
      // WHY the cause: silence after a cut-off is not the helper declining to answer.
      const why = lastStopReason === 'max_tokens' ? ' It was cut off at its reply length limit.' : lastStopReason === 'thinking_exhausted' ? ' It used up its whole reply allowance thinking.' : '';
      throw new Error(`the specialist finished without producing a report — no final message, even after one reminder.${why} (specialist session ${childId}).`);
    }
    // A helper cut off at its reply limit must not pass as a whole report.
    report += helperCutOffNote(lastStopReason) ?? '';
    return { report, steps: steps + 1, usage };
  } catch (err) {
    // A copy, so the reported spend cannot change later.
    if (err instanceof Error) (err as SpecialistRunError).specialistUsage = { ...usage };
    throw err;
  } finally {
    // Before the caller tears the session down.
    entry.session.off('transcript-event', onEvent);
    clearInterval(staleCheck);
  }
}
