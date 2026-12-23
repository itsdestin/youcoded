import { Button } from './ui';

/** The newest turn stopped with the task unfinished (step limit, spending pause, cut off): one quiet line with
 *  Keep going. No ring, since nothing failed. */
export function KeepGoingRow({ onKeepGoing, line = "The task isn't finished.", button = 'Keep going' }: { onKeepGoing: () => void; line?: string; button?: string }) {
  return (
    <div className="flex items-center gap-2 px-4 py-1.5 in-view">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-inset rounded-2xl rounded-bl-sm px-4 py-2.5">
        <span className="text-sm text-fg-2" role="status">{line}</span>
        <Button size="sm" onClick={onKeepGoing}>{button}</Button>
      </div>
    </div>
  );
}
