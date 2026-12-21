import { useState } from 'react';
import { Dialog, SectionLabel, Tooltip, CARD_LEVEL_1 } from './ui';
import BrailleSpinner from './BrailleSpinner';
import { CheckIcon, FailIcon, StoppedIcon } from './Icons';
import { useWorkflowRuns, type WorkflowRunView } from '../hooks/useWorkflowRuns';
import { WorkflowStepsList, WorkflowStop } from './tool-views/WorkflowSteps';
import { jumpToCard } from './SpecialistsChip';
import { useScreenOpen } from '../shoot-mode';

/**
 * The Workflow chip in the status bar and its popup (deck cc-workflows-messaging A-5, W-2 "its own chip", approved
 * 2026-12-08). Beside the Subagents chip, in its shape: one state icon, then words.
 *   - one running: "Workflow · step N of M"; two or more: "2 workflows" (C-6);
 *   - none running: "Workflow done" (or stopped / failed) until the chat ends (C-5);
 *   - the popup shows each workflow's steps list, with Stop, the same as its chat card.
 * Workflow helpers are not counted in the Subagents chip (C-10): they live in a folder that chip never reads.
 * Data: useWorkflowRuns — only workflows this screen saw run, so a reopened chat shows no chip.
 */
export default function WorkflowChip({ sessionId }: { sessionId: string | null | undefined }) {
  const runs = useWorkflowRuns(sessionId);
  const [open, setOpen] = useState(false);
  useScreenOpen('chat/workflow', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  if (runs.length === 0) return null;
  const running = runs.filter((r) => r.state === 'running');
  const last = runs[runs.length - 1];
  const label = running.length > 1 ? `${running.length} workflows`
    : running.length === 1 && running[0].cardNotLoaded ? '1 workflow' // its total number of steps is not known here
    : running.length === 1 ? `Workflow · step ${running[0].stepNumber} of ${Math.max(1, running[0].steps.length)}`
    : last.state === 'failed' ? 'Workflow failed'
    : last.state === 'stopped' ? 'Workflow stopped'
    : 'Workflow done';
  const tooltip = `${label} — click to see its steps`;
  return (
    <>
      <Tooltip text={tooltip}>
        <button
          onClick={() => setOpen(true)}
          className="flex items-center gap-1 px-1.5 py-0.5 rounded-sm border cursor-pointer hover:brightness-125 transition-colors"
          style={{ backgroundColor: 'var(--inset)', color: 'var(--fg-muted)', borderColor: 'var(--edge-dim)' }}
          aria-label={tooltip}
          data-testid="workflow-chip"
        >
          {running.length > 0 ? <BrailleSpinner size="xs" />
            : last.state === 'failed' ? <FailIcon className="w-3 h-3" />
            : last.state === 'stopped' ? <StoppedIcon className="w-3 h-3" />
            : <CheckIcon className="w-3 h-3" />}
          <span>{label}</span>
        </button>
      </Tooltip>
      {open && <WorkflowPopup runs={runs} sessionId={sessionId ?? undefined} onClose={() => setOpen(false)} />}
    </>
  );
}

function subtitleOf(r: WorkflowRunView): string {
  const helpers = r.steps.flatMap((s) => s.helpers);
  const done = helpers.filter((h) => h.state === 'done').length;
  const head = r.description ?? r.name ?? 'Workflow';
  return helpers.length ? `${head} · ${done} of ${helpers.length} helpers finished` : head;
}

function WorkflowPopup({ runs, sessionId, onClose }: { runs: WorkflowRunView[]; sessionId?: string; onClose: () => void }) {
  // Newest first: what is running now, or just ended, is what you came to see.
  const shown = [...runs].reverse();
  const single = shown.length === 1 ? shown[0] : null;
  const jump = (id: string) => { jumpToCard(id); onClose(); };
  return (
    <Dialog
      screen="chat/workflow"
      open
      title="Workflow"
      subtitle={single ? subtitleOf(single) : `${shown.length} workflows`}
      onClose={onClose}
      size="document"
    >
      <div className="space-y-4">
        {shown.map((r) => (
          <section key={r.toolUseId} className="space-y-2">
            {!single && (
              <button type="button" className="px-1 text-left hover:underline" onClick={() => jump(r.toolUseId)}>
                <SectionLabel>{subtitleOf(r)}</SectionLabel>
              </button>
            )}
            <div className={single ? '' : `${CARD_LEVEL_1} px-4 py-3`}>
              <WorkflowStepsList steps={r.steps} />
              {/* Stop finds a workflow by its name; without one it could stop another, so it is not offered. */}
              {r.state === 'running' && !r.cardNotLoaded && <div className="pt-2"><WorkflowStop sessionId={sessionId} name={r.name} /></div>}
            </div>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
