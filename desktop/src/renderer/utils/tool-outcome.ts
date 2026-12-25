import type { CcBackgroundRun, ToolCallState } from '../../shared/types';
import { liveReport, shellEndKind } from '../state/native-run-facts';
import { notRunKind } from '../../shared/tool-result-words';

/** How a tool card's WORK ended, not always what its own result says. */
export type ToolOutcome = 'running' | 'completed' | 'failed' | 'stopped' | /** The person pressed No. */ 'refused' | /** Full auto's automatic check blocked it. */ 'checked' | /** Over, and nobody said how: drawn with no mark of good or bad. */ 'ended';

/** The tag for work that is over but not finished; nobody "stopped" a refused Antigravity sub-agent. */
export function endedTag(bg: CcBackgroundRun | undefined): string {
  switch (bg?.ending) {
    case 'not-run': return 'not run';
    case 'partly-run': return 'partly run';
    case 'no-report': return bg.result ? 'end unknown' : 'no report';
    case 'unheard': return ''; // the same for every sub-agent here, so it says nothing about this one
    default: return 'stopped';
  }
}

/** The answers that mean the call never ran: no such tool here (switched off, or made up), a rule or a
*  person said no, or its arguments (a helper's brief among them) were turned back. Anything else DID run, or tried to. */
const NEVER_RAN = /^(Unknown tool |The \S+ call was blocked by a permission rule|The \S+ tool is switched off |The \S+ tool is not available to this specialist|Invalid arguments for \S+: |That prompt (is too short|looks like an unexpanded placeholder)|Unknown specialist "|Starting a new specialist needs )/;

export function didNotRun(t: Pick<ToolCallState, 'status' | 'error'>): boolean {
  return t.status === 'failed' && (['refused', 'checked'].includes(notRunKind(t.error) ?? '') || NEVER_RAN.test(t.error ?? ''));
}

/**
* The ONE rule for running / completed / failed / stopped (group header, headline, Subagents chip). A background helper's or
* command's tool result is only a launch receipt, so its own record (run / ccBackground / shellRun) wins.
*/
export function toolOutcome(t: ToolCallState): ToolOutcome {
  // Native helper: the ledger's run record wins.
  if (t.specialistRun) {
    switch (t.specialistRun.status) {
      case 'running': return 'running';
      case 'interrupted': return 'stopped';
      case 'failed': return 'failed';
      // A report saying it failed outranks "completed".
      default: return liveReport(t)?.status === 'failed' ? 'failed' : 'completed';
    }
  }
  if (t.shellRun) {
    // Signal kills and unknown exits are stopped, not failed.
    return shellEndKind(t.shellRun);
  }
  // Stopping or saying No is the person's choice, not something that broke.
  if (t.status === 'failed') return notRunKind(t.error) ?? 'failed';
  // Claude Code background: only after the launch receipt.
  if (t.status === 'complete' && t.ccBackground) {
    switch (t.ccBackground.status) {
      case 'running': return 'running';
      case 'failed': return 'failed';
      case 'stopped': return 'stopped';
      case 'ended': return 'ended';
      default: return 'completed';
    }
  }
  return t.status === 'running' ? 'running' : 'completed';
}
