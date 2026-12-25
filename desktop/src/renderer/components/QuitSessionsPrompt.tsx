// The in-app warning when a window with sessions is closed, with the "reopen next launch"
// switch (default off). Copy and layout are approved word for word; `panel` width fits the
// switch and Close window on one row.
// row as Close window — `panel` width so that row fits.
import { useState } from 'react';
import { Button, CARD_LEVEL_1, Dialog, Toggle } from './ui';
import { useAutomations } from './automations/use-automations';

export default function QuitSessionsPrompt({ count, onCancel, onConfirm, reason, lastWindow = true }: {
  count: number;
  /** False while another main window stays open: closing this one leaves YouCoded running. */
  lastWindow?: boolean;
  /** Raised by Restart to update or Settings' Restart now, so it says restart, not close. */
  reason?: 'update' | 'restart';
  onCancel: () => void;
  onConfirm: (reopen: boolean) => void;
}) {
  const [reopen, setReopen] = useState(false);
  // Only when the app really quits: not on a restart, nor with another window left.
  const automationsStop = useAutomations().jobs.some((j) => j.enabled) && !reason && lastWindow;
  const title = reason === 'update' ? 'Restart to update' : reason === 'restart' ? 'Restart YouCoded' : 'Close window';
  return (
    // layer={3}: L3 Critical, like other destructive confirmations. No Enter-to-confirm: closing
    // ends sessions, so it takes a click.
    <Dialog open onClose={onCancel} size="panel" title={title} layer={3} screen="chat/quit-sessions"
      footer={
        <div className="flex items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-xs text-fg cursor-pointer select-none whitespace-nowrap">
            <Toggle checked={reopen} onChange={setReopen} aria-label="Resume on Next Launch?" />
            Resume on Next Launch?
          </label>
          <Button size="sm" variant="danger" className="whitespace-nowrap" onClick={() => onConfirm(reopen)}>
            {reason ? 'Restart' : 'Close window'}
          </Button>
        </div>
      }>
      <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-1.5`}>
        <p className="text-xs font-bold text-fg">
          You have {count} active session{count === 1 ? '' : 's'} - proceed?
        </p>
        <p className="text-2xs text-fg-muted leading-snug">
          {reason ? 'Restarting' : 'Closing this window'} will end your active sessions. Would you like an offer to resume these sessions the next time you launch YouCoded?
        </p>
        {automationsStop && <p className="text-2xs text-fg-muted leading-snug">Automations don’t run while YouCoded is closed.</p>}
      </div>
    </Dialog>
  );
}
