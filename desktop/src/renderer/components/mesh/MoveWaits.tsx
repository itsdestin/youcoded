// The one sign that a move is waiting for the chat's reply to end, drawn over whichever question was answered last.
// OK leaves the move waiting; Cancel drops it. The person reaches this again from the same device menu.
import { Button, Dialog, OneJobCard, OneJobText } from '../ui';
import { moveWords as M, MOVE_WAITS_LINE } from './mesh-words';
import { giveUpPending } from './pending-move';

export function MoveWaits({ chatKey, title, onOk }: { chatKey: string; title: string; onOk: () => void }) {
  return (
    <Dialog open onClose={onOk} size="panel" title={title} screen="chat/mesh-move-confirm">
      <OneJobCard actions={(<>
        <Button variant="primary" onClick={onOk}>{M.ok}</Button>
        <Button variant="secondary" onClick={() => { giveUpPending(chatKey); onOk(); }}>{M.cancel}</Button>
      </>)}>
        <OneJobText><p>{MOVE_WAITS_LINE}</p></OneJobText>
      </OneJobCard>
    </Dialog>
  );
}
