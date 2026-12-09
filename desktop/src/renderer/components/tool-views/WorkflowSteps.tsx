// WorkflowSteps.tsx — a Claude Code workflow's steps, each helper a row under its step (deck cc-workflows-messaging A-4,
// W-2 design "Steps list", approved 2026-12-08). Drawn by the workflow's chat card, its approval card and the Workflow chip's
// popup, so all three read the same. Data: hooks/useWorkflowRuns.ts.
import { memo, useState } from 'react';
import { Button, ErrorState, Pill } from '../ui';
import BrailleSpinner from '../BrailleSpinner';
import { CheckIcon, FailIcon, StoppedIcon } from '../Icons';
import { useElapsed } from './ToolBody';
import { friendlyToolDisplay } from '../ToolCard';
import type { ShownHelper, ShownStep, StepState } from '../../../shared/workflow-plan';
import type { ToolCallState } from '../../../shared/types';
import type { WorkflowStopResult } from '../../../shared/workflow-stop-driver';

function Glyph({ state }: { state: ShownHelper['state'] }) {
  if (state === 'working') return <BrailleSpinner size="xs" />;
  if (state === 'done') return <CheckIcon className="w-3.5 h-3.5 text-fg-dim" />;
  if (state === 'failed') return <FailIcon className="w-3.5 h-3.5" />;
  if (state === 'stopped') return <StoppedIcon className="w-3.5 h-3.5 text-fg-dim" />;
  return <span className="inline-block w-3.5 h-3.5 rounded-full border border-edge" aria-hidden />;
}

function StepPill({ state }: { state: StepState }) {
  if (state === 'working') return <Pill tone="ok" className="gap-1"><BrailleSpinner size="xs" />Working</Pill>;
  if (state === 'done') return <Pill tone="neutral" className="gap-1"><CheckIcon className="w-3 h-3" />Done</Pill>;
  if (state === 'failed') return <Pill tone="danger">Failed</Pill>;
  if (state === 'stopped') return <Pill tone="neutral">Stopped</Pill>;
  return <Pill tone="neutral">Waiting</Pill>;
}

/** A helper's latest action in plain words: its tool call named the way the chat names it, or a line it wrote. */
function actionText(h: ShownHelper): string | undefined {
  const a = h.lastAction;
  if (!a) return undefined;
  if ('text' in a) return a.text;
  const d = friendlyToolDisplay({ toolUseId: '', toolName: a.toolName, input: a.input, status: 'running' } as ToolCallState);
  return [d.label, d.detail].filter(Boolean).join(' ');
}

const HelperRow = memo(function HelperRow({ h }: { h: ShownHelper }) {
  // Ticks once a second only while this helper works (useElapsed rides the shared clock).
  const time = useElapsed(h.startedAt, h.state === 'working' ? undefined : h.endedAt ?? h.startedAt);
  const line = h.state === 'waiting' ? undefined : h.state === 'stopped' ? 'Stopped before it finished' : actionText(h);
  return (
    <div className="flex items-start gap-2 pl-3">
      {/* A fixed-width slot: the spinner is narrower than the icons, and rows must line up. */}
      <span className="mt-0.5 w-3.5 shrink-0 inline-flex justify-center"><Glyph state={h.state} /></span>
      <div className="min-w-0 flex-1">
        <div className="text-sm text-fg break-words">
          <span className="font-medium">{h.label}</span>
          {h.task && <span className="text-fg-dim"> · {h.task}</span>}
        </div>
        {line && <div className="text-xs text-fg-muted truncate">{line}</div>}
      </div>
      {time && <span className="text-xs text-fg-muted shrink-0">{time}</span>}
    </div>
  );
});

/** The steps in order, every helper a row under its step. `parallelNote` adds "at the same time" (the approval card). */
export function WorkflowStepsList({ steps, parallelNote = false }: { steps: ShownStep[]; parallelNote?: boolean }) {
  return (
    <div className="space-y-3">
      {steps.map((step, i) => (
        <div key={`${i}:${step.title}`} className="space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-fg-2">
              {i + 1}. {step.title || 'Steps'}{parallelNote && step.helpers.length > 1 ? ' — at the same time' : ''}
            </span>
            {!parallelNote && <StepPill state={step.state} />}
          </div>
          {step.helpers.map((h, j) => <HelperRow key={`${j}:${h.label}`} h={h} />)}
        </div>
      ))}
    </div>
  );
}

type WorkflowStopCopy = Exclude<WorkflowStopResult, { ok: true }>['reason'] | 'busy' | 'unreachable';
/** What the card says when Stop did not work (C-3: it says so and offers terminal view). Never a guessed cause. */
const STOP_FAILURE: Record<WorkflowStopCopy, string> = {
  busy: "Couldn't stop it from here right now: Claude Code is showing something else, or there's text in its message box. You can stop it in terminal view.",
  'not-found': "Couldn't find this workflow on Claude Code's workflow screen, so nothing was stopped. You can check it in terminal view.",
  'not-taken': "Claude Code didn't react to the stop in time. Check terminal view to see where it stands.",
  unreachable: "YouCoded couldn't reach the computer running this session, so nothing was stopped. Try again.",
};

/**
 * Stop, with its one question (C-2) and its failure notice (C-3). The keys are pressed on the computer
 * (session:workflow-stop), so it works the same from a phone.
 */
export function WorkflowStop({ sessionId, name }: { sessionId: string | undefined; name?: string }) {
  const [phase, setPhase] = useState<'idle' | 'asking' | 'stopping'>('idle');
  const [failed, setFailed] = useState<WorkflowStopCopy | null>(null);
  if (!sessionId) return null;
  const stop = async () => {
    setPhase('stopping');
    setFailed(null);
    let r: WorkflowStopResult | { ok: false; reason: 'unreachable' };
    try {
      r = await (window as any).claude.session.stopWorkflow(sessionId, name);
    } catch {
      r = { ok: false, reason: 'unreachable' };
    }
    setPhase('idle');
    if (!r || !r.ok) setFailed((r && 'reason' in r ? r.reason : 'unreachable') as WorkflowStopCopy);
  };
  const openTerminal = () => window.dispatchEvent(new CustomEvent('youcoded:open-terminal-view', { detail: { sessionId } }));
  return (
    <div className="space-y-2">
      {failed && (
        <ErrorState
          message={STOP_FAILURE[failed]}
          {...(failed === 'unreachable' ? { onRetry: () => { void stop(); } } : { onRetry: () => { void stop(); }, moreActions: [{ label: 'Open terminal view', onClick: openTerminal }] })}
        />
      )}
      {phase === 'asking' ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="text-xs text-fg-dim mr-auto">Stop the workflow? Helpers still working end now; finished results are kept.</span>
          <Button variant="ghost" size="sm" onClick={() => setPhase('idle')}>Keep it running</Button>
          <Button variant="danger" size="sm" onClick={() => { void stop(); }}>Stop it</Button>
        </div>
      ) : (
        <div className="flex justify-end">
          <Button variant="danger-outline" size="sm" disabled={phase === 'stopping'} onClick={() => setPhase('asking')}>
            {phase === 'stopping' ? 'Stopping…' : 'Stop the workflow'}
          </Button>
        </div>
      )}
    </div>
  );
}
