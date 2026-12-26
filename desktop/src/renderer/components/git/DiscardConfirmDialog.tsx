// Destructive confirm for the git review's revert; the copy says exactly what happens.
// No onEnter: a destructive action takes a click.
import { Dialog, Button } from '../ui';

export interface DiscardConfirmDialogProps {
  fileName: string;
  /** true: HEAD has no copy (untracked or staged-new), so the file goes to the OS trash */
  willTrash: boolean;
  onConfirm: () => void;  // caller runs git.discard and closes
  onCancel: () => void;
}

export function DiscardConfirmDialog({ fileName, willTrash, onConfirm, onCancel }: DiscardConfirmDialogProps) {
  return (
    <Dialog
      open
      onClose={onCancel}
      layer={3}
      destructive
      size="prompt"
      title={willTrash ? 'Move file to trash' : 'Revert changes'}
      // WHY: marks the confirm so `shoot` can photograph it (screens/coverage-c.ts replays Review changes → Revert); invisible.
      screen="chat/files/revert"
    >
      <div className="space-y-2 text-xs text-fg-2 leading-relaxed">
        <p className="font-medium text-fg break-all">
          {willTrash ? `Move “${fileName}” to the system trash?` : `Restore “${fileName}” to its last committed state?`}
        </p>
        <p>
          {willTrash
            ? 'Git has no committed copy of this file. It goes to the trash, not permanent deletion.'
            : 'Your uncommitted edits to this file will be lost. That includes changes already ticked for the next commit; the file goes back to the last commit.'}
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <Button variant="danger" size="md" className="w-full" onClick={onConfirm}>
          {willTrash ? 'Move to trash' : 'Revert changes'}
        </Button>
        <Button variant="secondary" size="md" className="w-full" onClick={onCancel}>Cancel</Button>
      </div>
    </Dialog>
  );
}
