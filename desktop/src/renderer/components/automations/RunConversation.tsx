// "Open conversation" on a run: the whole run, read-only, in the same preview a past chat opens in
// (pages-finish step 4, Q-runs "summary-plus"). Runs never become chats, so it is read from the run's own files.
import { useCallback } from 'react';
import type { AutomationRun, AutomationSummary } from '../../../shared/automation-types';
import { Dialog } from '../ui/Dialog';
import SessionPreviewPane from '../SessionPreviewPane';
import { automationsBridge } from './use-automations';

export function RunConversation({ job, run, onClose }: { job: AutomationSummary; run: AutomationRun; onClose: () => void }) {
  const readPage = useCallback(async (before?: number) => {
    const b = automationsBridge();
    return b ? b.transcript(job.id, run.id, before) : { ok: false as const, error: 'Automations are not available here.' };
  }, [job.id, run.id]);
  return (
    <Dialog noScreen="A past run's conversation, in the preview a past chat already uses (chat/resume)" open onClose={onClose} size="wide" title={`${job.name} · ${run.when}`}>
      <div className="h-[60vh] min-h-0">
        <SessionPreviewPane provider={job.runsOn?.runtime === 'claude' ? 'claude' : 'native'} id={run.id} title={job.name}
          readPage={readPage} subtitle="Read-only" backdrop={false} />
      </div>
    </Dialog>
  );
}
