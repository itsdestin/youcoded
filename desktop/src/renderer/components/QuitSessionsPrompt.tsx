// The in-app warning when a window with sessions is closed. Open chats reopen by themselves
// at the next launch, so it asks nothing about them.
import { Button, Callout, Dialog, OneJobCard, OneJobText } from './ui';

export default function QuitSessionsPrompt({ count, onCancel, onConfirm, reason, unsynced }: {
  count: number;
  /** Some finished replies or sent messages have not left this device yet.
   *  'files': project files are among what is left. */
  unsynced?: boolean | 'files';
  /** Raised by Restart to update or Settings' Restart now, so it says restart, not close. */
  reason?: 'update' | 'restart';
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const title = reason === 'update' ? 'Restart to update' : reason === 'restart' ? 'Restart YouCoded' : 'Close window';
  return (
    // layer={3}: L3 Critical, like other destructive confirmations. No Enter-to-confirm: closing
    // ends sessions, so it takes a click.
    <Dialog open onClose={onCancel} size="panel" title={title} layer={3} screen="chat/quit-sessions">
      <OneJobCard actions={<>
        <Button variant="danger" onClick={onConfirm}>{reason ? 'Restart' : 'Close window'}</Button>
        <Button variant="secondary" onClick={onCancel}>Cancel</Button>
      </>}>
        <OneJobText><p>You have {count} active session{count === 1 ? '' : 's'} - proceed?</p></OneJobText>
        {unsynced && <Callout compact tone="warning">Offline - some {unsynced === 'files' ? 'chats or files' : 'chats'} may not have synced.</Callout>}
      </OneJobCard>
    </Dialog>
  );
}
