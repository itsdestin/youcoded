// A chat that could not start: the words for it, and the floating notice used when other chats are open (the
// empty screen's card cannot be seen then).
import { closeNeedsYou, showNeedsYou } from './floating-notices';

export const startFailedText = (reason: string | null): string =>
  reason ? `Couldn't start the session: ${reason}` : "Couldn't start the session.";

let last = 0;

/** Raises the notice; its Try again runs `again`. The newest failure replaces an identical older one. */
export function reportStartFailure(reason: string, again: () => void): void {
  closeNeedsYou(last);
  const id = showNeedsYou({
    message: startFailedText(reason),
    tone: 'error',
    action: { label: 'Try again', onClick: () => { closeNeedsYou(id); again(); } },
  });
  last = id;
}
