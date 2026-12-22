import type { ToolCallState } from '../../../shared/types';
import { useSecondsTick } from '../../hooks/useSecondsTick';
import { RowStatus } from '../ui';
import { specialistFacts } from '../../state/native-run-facts';

/** The one line that answers "is it done?"; uses the seconds clock only while running. */
export function RunStatusLine({ run, report, elapsedUnknown = false, canResume = true, waiting = false }: {
  run: NonNullable<ToolCallState['specialistRun']>;
  report?: ToolCallState['specialistReport'];
  /** No start time known (a Claude Code sub-agent with no timestamp yet): state no duration. */
  elapsedUnknown?: boolean;
  /** False for Antigravity, where resuming is not known to work. */
  canResume?: boolean;
  /** Its turn ended while a command or helper it started still runs. */
  waiting?: boolean;
}) {
  const now = useSecondsTick(run.status === 'running' && !elapsedUnknown);
  const end = run.endedAt ?? now;
  const elapsed = formatElapsed(Math.max(0, end - run.startedAt));
  const steps = run.steps !== undefined ? ` · ${run.steps} step${run.steps === 1 ? '' : 's'}` : '';
  const after = elapsedUnknown ? '' : ` after ${elapsed}`;
  let text: string;
  // The state is a status dot; the words stay grey.
  let dot: string | null = null;
  if (run.status === 'running') {
    const working = waiting ? 'Waiting on its own background work' : run.background ? 'Working in the background' : 'Working';
    text = `${working}${elapsedUnknown ? '' : ` · ${elapsed}`}${run.stale ? ' · no activity for a while — may be stuck' : ''}`;
    if (run.stale) dot = 'bg-amber-500';
  } else if (run.status === 'completed') {
    text = report?.status === 'failed'
      ? `Failed${after}${steps}`
      : `Finished${elapsedUnknown ? '' : ` in ${elapsed}`}${steps}`;
    if (report?.status === 'failed') dot = 'bg-destructive';
  } else if (run.status === 'failed') {
    text = `Failed${after}${steps}`;
    dot = 'bg-destructive';
  } else if (run.status === 'ended') {
    text = `Ended${after}${steps}`;
  } else {
    text = `Stopped${after}${steps}${canResume ? ' — the assistant can pick this back up' : ''}`;
  }
  // The assistant has not received the report yet.
  const pending = specialistFacts(run).reportPending;
  if (pending && run.status !== 'running') text += pending === 'held-after-stop' ? ' · report not read yet — held until you continue' : ' · report not read by the assistant yet';
  return <div className="text-xs text-fg-muted" data-testid="specialist-status-line">{dot ? <RowStatus dotClassName={dot}>{text}</RowStatus> : text}</div>;
}

export function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

