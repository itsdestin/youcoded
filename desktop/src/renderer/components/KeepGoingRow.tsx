import { Button } from './ui';
import { ChatNoticeShell } from './ChatNoticeBubble';

/** The newest turn stopped with the task unfinished (step limit, spending pause, cut off): one quiet line with
 *  Keep going. No ring, since nothing failed. */
export function KeepGoingRow({ onKeepGoing, line = "The task isn't finished.", button = 'Keep going' }: { onKeepGoing: () => void; line?: string; button?: string }) {
  return (
    <ChatNoticeShell className="flex flex-wrap items-center gap-3">
      <span className="text-sm text-fg-2" role="status">{line}</span>
      <Button size="sm" onClick={onKeepGoing}>{button}</Button>
    </ChatNoticeShell>
  );
}
