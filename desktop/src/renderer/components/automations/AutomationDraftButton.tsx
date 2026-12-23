// Under the reply that drafted an automation: reopen the check popup, or open the automation once it exists.
import { proposalDraftId } from '../../../shared/propose-automation';
import type { ToolCallState } from '../../../shared/types';
import { Button } from '../ui';
import { askDraftHost, storedDraft, useChatDraft } from './chat-drafts';
import { useAutomations } from './use-automations';

export function AutomationDraftButton({ tool }: { tool: ToolCallState }) {
  const id = proposalDraftId(tool.toolUseId, tool.input);
  const { jobs, loaded } = useAutomations();
  const { hosted, held } = useChatDraft(id);
  const exists = jobs.some((j) => j.id === id);
  if (!hosted || !loaded || !(exists || held)) return null;
  const press = () => {
    if (exists) { askDraftHost({ kind: 'open', jobId: id }); return; }
    const draft = storedDraft(id);
    if (draft) askDraftHost({ kind: 'check', draft });
  };
  return (
    <div className="mt-1.5">
      <Button variant="secondary" size="sm" onClick={press}>{exists ? 'Open in Automations' : 'Check and turn on'}</Button>
    </div>
  );
}
