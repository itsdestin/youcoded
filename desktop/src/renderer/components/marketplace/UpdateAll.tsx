// "Update all": one at a time. Anything that needs a yes is left for its own Update button.
import { useState } from 'react';
import { useMarketplace } from '../../state/marketplace-context';
import { useUpdates } from '../../state/updates-store';
import { Button, ErrorState } from '../ui';
import { plainMessage } from '../../utils/ipc-error';
import { announceKept } from './UpdateAskDialog';

export default function UpdateAll() {
  const mp = useMarketplace();
  const updates = useUpdates().filter((u) => !u.caution);
  const [running, setRunning] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);
  // Ones the computer turned back with a question during this run.
  const [asked, setAsked] = useState<string[]>([]);
  const ready = updates.filter((u) => !u.changed && !u.abilities?.length && !asked.includes(u.id));
  const asking = updates.length - ready.length;

  const run = async () => {
    setRunning(true);
    setFailed([]);
    const problems: string[] = [];
    for (const item of ready) {
      try {
        const result = await mp.update(item.id, item.kind) as { keptCopy?: string; needsOk?: unknown } | undefined;
        if (result?.needsOk) setAsked((ids) => [...ids, item.id]);
        else if (result?.keptCopy) announceKept(item.name);
      } catch (e) {
        problems.push(`${item.name}: ${plainMessage(e instanceof Error ? e.message : String(e))}`);
      }
    }
    setFailed(problems);
    setRunning(false);
  };

  return (
    <div className="flex flex-col items-end gap-1 min-w-0">
      {ready.length > 0 && (
        <Button variant="primary" size="sm" onClick={() => { void run(); }} disabled={running}>
          {running ? 'Updating…' : 'Update all'}
        </Button>
      )}
      {asking > 0 && <p className="text-xs text-fg-dim text-right">{asking} need{asking === 1 ? 's' : ''} your OK first: use {asking === 1 ? 'its' : 'their'} Update button.</p>}
      {failed.length > 0 && <ErrorState variant="inline" message={`Couldn't update ${failed.join('; ')}`} onRetry={() => { void run(); }} />}
    </div>
  );
}
