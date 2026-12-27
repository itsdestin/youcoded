// pending-move.ts — a move that is waiting for the chat's running reply to end (owner's decision, questions-13 Q-7, decided-sources 2.1: "The switch waits for a running reply to end").
//
// WHAT IT IS: the person confirmed "Move to <device>" / "Continue here" while a reply was being written (or a message was still waiting to go). The popup does NOT block them; this keeps trying the move every few seconds
// until the device that runs the chat says it is idle. WHY trying the move itself and not asking "is it idle?" first: the running device is the one authority (it refuses `reply-running` / `message-waiting` and takes no new
// messages from the moment it says yes), so a reply that starts between a look and the move can never be cut. A refusal for those two reasons simply means "try again later"; any other answer ends the waiting.
//
// WHAT IT NEVER DOES: it does not hold the chat, so the person can go on typing; a message sent meanwhile is delivered by the chat's own queue first, and the move waits for that reply too (nothing is dropped or sent twice).
// EVERY route that can be answered "not yet" waits here, whichever question it asked first (project files, model, offline, free space).
// It lives only in memory of this window: closing or restarting the app drops it and the chat stays where it is, never half moved. One per chat; it is removed the moment it ends or is cancelled.
import { useSyncExternalStore } from 'react';
import { reportFailure } from '../../utils/report-failure';

/** What one try reports: `retry` = the running device still has a reply (or a message) going; `finished` = the move happened or ended with its own answer (shown or reported by the try itself). */
export type PendingAttempt = () => Promise<'retry' | 'finished'>;
const POLL_MS = 3000;

interface Job { cancelled: boolean; timer: ReturnType<typeof setTimeout> | null; onGiveUp?: () => void }

/** The running device is not idle yet: a wait, not a failure. */
export const isWait = (f: { reason: string }): boolean => f.reason === 'reply-running' || f.reason === 'message-waiting';
const jobs = new Map<string, Job>();
const listeners = new Set<() => void>();
const changed = (): void => { for (const l of listeners) l(); };

/** `onGiveUp` runs only when the person presses Cancel on the wait (`giveUpPending`). WHY not on every `cancelPending`: a move away ends the tab while its own try is still running, and that try must finish. */
/** `firstMs` 0: the first try is the press itself, which the running device needs at once (it holds what is waiting from then). */
export function startPending(chatKey: string, attempt: PendingAttempt, pollMs = POLL_MS, onGiveUp?: () => void, firstMs = pollMs): void {
  cancelPending(chatKey);
  const job: Job = { cancelled: false, timer: null, onGiveUp };
  jobs.set(chatKey, job);
  const end = (): void => { if (jobs.get(chatKey) === job) { jobs.delete(chatKey); changed(); } };
  const tick = (): void => {
    job.timer = null;
    if (job.cancelled) return;
    attempt().then((r) => {
      if (job.cancelled) return;
      if (r === 'retry') job.timer = setTimeout(tick, pollMs); else end();
    }, (cause: unknown) => {
      // WHY loud: a try that threw has no answer to show; the person asked for a move, so they are told it did not happen (the chat stays where it was)
      reportFailure({ what: 'move the chat once its reply finished', cause, where: 'pending-move', show: 'toast' });
      end();
    });
  };
  job.timer = setTimeout(tick, firstMs);
  changed();
}

/** Stop waiting: the chat stays where it is. A try already under way cannot be taken back (it is the move itself). */
export function cancelPending(chatKey: string): void {
  const job = jobs.get(chatKey);
  if (!job) return;
  job.cancelled = true;
  if (job.timer) clearTimeout(job.timer);
  jobs.delete(chatKey);
  changed();
}

/** The person's Cancel: the wait ends, and a try already out is told to stop. */
export function giveUpPending(chatKey: string): void {
  jobs.get(chatKey)?.onGiveUp?.();
  cancelPending(chatKey);
}

/** Re-draw when a chat's pending move starts or ends. */
export function usePending(chatKey: string): boolean {
  return useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => jobs.has(chatKey), () => false);
}

export const isPending = (chatKey: string): boolean => jobs.has(chatKey);
