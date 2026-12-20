import type { ToolCallState } from '../../../shared/types';
import { useSecondsTick } from '../../hooks/useSecondsTick';
import { RowStatus } from '../ui';
import { specialistFacts } from '../../state/native-run-facts';

/** "Working in the background · 2m 14s" / "Finished in 4m · 5 steps" — the
 *  one line that answers "is it done?" without opening anything. Rides the
 *  shared seconds clock only while running. */
export function RunStatusLine({ run, report, elapsedUnknown = false, canResume = true, waiting = false }: {
  run: NonNullable<ToolCallState['specialistRun']>;
  report?: ToolCallState['specialistReport'];
  /** No clock exists for this helper, so the line must not state one. Set for a
   *  Claude Code subagent whose card has not yet received a timestamped segment
   *  (useSpecialists.ts ccRunFromCard) — `Date.now() - 0` would read "56y 3m",
   *  and the status bar's rule is that a value we do not have renders nothing
   *  rather than a fabricated one. */
  elapsedUnknown?: boolean;
  /** False for Antigravity, where taking a stopped sub-agent up again is not known to work: the line then does not offer it. */
  canResume?: boolean;
  /** It ended its turn while a command or helper it started still runs (Claude Code). */
  waiting?: boolean;
}) {
  const now = useSecondsTick(run.status === 'running' && !elapsedUnknown);
  const end = run.endedAt ?? now;
  const elapsed = formatElapsed(Math.max(0, end - run.startedAt));
  const steps = run.steps !== undefined ? ` · ${run.steps} step${run.steps === 1 ? '' : 's'}` : '';
  // Every phrase below reads "<verb> <preposition> <elapsed>"; with no clock,
  // the preposition has to go too or the sentence dangles ("Finished in").
  const after = elapsedUnknown ? '' : ` after ${elapsed}`;
  let text: string;
  // WHY a dot, not coloured words (small-fixes-3#SF3-10): the line was amber when stuck and red when
  // failed — status colour in words. The words stay grey; the state is the setting row's status dot.
  let dot: string | null = null;
  if (run.status === 'running') {
    const working = waiting ? 'Waiting on its own background work' : run.background ? 'Working in the background' : 'Working';
    text = `${working}${elapsedUnknown ? '' : ` · ${elapsed}`}${run.stale ? ' · no activity for a while — may be stuck' : ''}`;
    if (run.stale) dot = 'bg-amber-500';
  } else if (run.status === 'completed') {
    text = report?.status === 'failed'
      ? `Failed${after}${steps}`
      : `Finished${elapsedUnknown ? '' : ` in ${elapsed}`}${steps}`;
    // Fix: `danger` isn't a real token (no --color-danger in globals.css), so this
    // line rendered in plain body color instead of red on failure. `destructive-fg`
    // is the app's real error/destructive text token.
    if (report?.status === 'failed') dot = 'bg-destructive';
  } else if (run.status === 'failed') {
    text = `Failed${after}${steps}`;
    dot = 'bg-destructive';
  } else if (run.status === 'ended') {
    text = `Ended${after}${steps}`;
  } else {
    text = `Stopped${after}${steps}${canResume ? ' — the assistant can pick this back up' : ''}`;
  }
  // A finished background run whose report the assistant has not received yet (native host fact).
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

