// The in-app warning when a window with sessions is closed. Open chats reopen by themselves
// at the next launch, so it asks nothing about them.
import { Button, CARD_LEVEL_1, Dialog } from './ui';
import { useAutomations } from './automations/use-automations';

export default function QuitSessionsPrompt({ count, onCancel, onConfirm, reason, unsynced, lastWindow = true }: {
  count: number;
  /** Some finished replies or sent messages have not left this device yet. */
  /** 'files': project files are among what is left. */
  unsynced?: boolean | 'files';
  /** False while another main window stays open: closing this one leaves YouCoded running. */
  lastWindow?: boolean;
  /** Raised by Restart to update or Settings' Restart now, so it says restart, not close. */
  reason?: 'update' | 'restart';
  onCancel: () => void;
  onConfirm: () => void;
}) {
  // Only when the app really quits: not on a restart, nor with another window left.
  const automationsStop = useAutomations().jobs.some((j) => j.enabled) && !reason && lastWindow;
  const title = reason === 'update' ? 'Restart to update' : reason === 'restart' ? 'Restart YouCoded' : 'Close window';
  return (
    // layer={3}: L3 Critical, like other destructive confirmations. No Enter-to-confirm: closing
    // ends sessions, so it takes a click.
    <Dialog open onClose={onCancel} size="panel" title={title} layer={3} screen="chat/quit-sessions"
      footer={
        <div className="flex justify-end">
          <Button size="sm" variant="danger" className="whitespace-nowrap" onClick={onConfirm}>
            {reason ? 'Restart' : 'Close window'}
          </Button>
        </div>
      }>
      <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-1.5`}>
        <p className="text-xs font-bold text-fg">
          You have {count} active session{count === 1 ? '' : 's'} - proceed?
        </p>
        <p className="text-2xs text-fg-muted leading-snug">
          {reason ? 'Restarting' : 'Closing this window'} will end your active sessions.
        </p>
        {unsynced && <p className="text-2xs text-fg leading-snug">Offline - some {unsynced === 'files' ? 'chats or files' : 'chats'} may not have synced.</p>}
        {automationsStop && <p className="text-2xs text-fg-muted leading-snug">Automations don’t run while YouCoded is closed.</p>}
      </div>
    </Dialog>
  );
}
