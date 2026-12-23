// "Update all": one at a time. Anything that needs a yes is left for its own Update button.
import { useState } from 'react';
import { useMarketplace } from '../../state/marketplace-context';
import { useUpdates } from '../../state/updates-store';
import { Button, ErrorState } from '../ui';
import { plainMessage } from '../../utils/ipc-error';
import { announceKept } from './UpdateAskDialog';
import { useOfflineInstall } from './InstallFavoriteCorner';

export default function UpdateAll() {
  const mp = useMarketplace();
  const updates = useUpdates().filter((u) => !u.caution);
  const [running, setRunning] = useState(false);
  const offline = useOfflineInstall();
  const [failed, setFailed] = useState<string[]>([]);
  // Ones the computer turned back with a question during this run.
  const [asked, setAsked] = useState<string[]>([]);
  const ready = updates.filter((u) => !u.changed && !u.abilities?.length && !asked.includes(u.id));
  const asking = updates.filter((u) => !ready.includes(u)).map((u) => u.name);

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
        <Button variant="primary" size="sm" onClick={() => { void run(); }} disabled={running || offline.disabled} title={offline.title}>
          {running ? 'Updating…' : 'Update all'}
        </Button>
      )}
      {asking.length > 0 && <p className="text-xs text-fg-dim text-right break-words">{asking.join(', ')} {asking.length === 1 ? 'needs' : 'need'} your OK first: use {asking.length === 1 ? 'its' : 'their'} Update button.</p>}
      {failed.length > 0 && <ErrorState variant="inline" message={`Couldn't update ${failed.join('; ')}`} onRetry={() => { void run(); }} />}
    </div>
  );
}
