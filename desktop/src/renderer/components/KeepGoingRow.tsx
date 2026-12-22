import { Button } from './ui';

/** The newest turn stopped with the task unfinished (step limit, spending pause, cut off): one quiet line with
 *  Keep going. No ring, since nothing failed. */
export function KeepGoingRow({ onKeepGoing }: { onKeepGoing: () => void }) {
  return (
    <div className="flex items-center gap-2 px-4 py-1.5 in-view">
      <div className="flex items-center gap-3 bg-inset rounded-2xl rounded-bl-sm px-4 py-2.5">
        <span className="text-sm text-fg-2">The task isn't finished.</span>
        <Button size="sm" onClick={onKeepGoing}>Keep going</Button>
      </div>
    </div>
  );
}
