// The small facts about EVERY session, pushed to every screen for its dots: a phone gets no events for sessions it
// is not watching (renderer/hooks/useSessionSummaries.ts). Its own message type, so status:data's
// whole-blob dedup is not defeated by working/idle flips.
import { IPC } from '../shared/backend-contract';
import type { SessionRecords } from './session-record';
import type { SessionSummaryPayload } from '../shared/session-summary-types';

export const SESSION_SUMMARY_CHANNEL = IPC.SESSION_SUMMARY;

export interface SessionSummaryPushOptions {
  records: Pick<SessionRecords, 'summaries'>;
  /** Deliver to every window and every phone. */
  deliver(payload: SessionSummaryPayload): void;
  /** Can anyone see a status bar right now? (status-push-gate's question.) Asked by the 10 s timer only. */
  hasAudience(): boolean;
  /** Called with a function that runs when a phone connects, so it gets the current summaries at once. */
  onPhoneConnected?(listener: () => void): () => void;
  intervalMs?: number;
  /** Quiet time before a change is pushed, so a burst of them (a turn ending, its asks closing) leaves as ONE message. */
  debounceMs?: number;
}

export interface SessionSummaryPush {
  /** Build now and deliver unless identical to the last delivery. */
  push(): void;
  /** A summary changed: push within milliseconds, since a phone's dots and sound come only from
   *  here. The timer covers what no event announces (queue length). */
  notify(): void;
  /** Deliver even if unchanged, for a window that just opened or came back. */
  resend(): void;
  stop(): void;
}

/** Change detection. lastMessageAt is softened: it moves with every streamed word, and the pill
 *  only shows "Working" or whole minutes. */
const comparable = (payload: SessionSummaryPayload): string => JSON.stringify(payload, function (this: any, key, value) {
  if (key !== 'lastMessageAt' || typeof value !== 'number') return value;
  return this.working || this.holding ? undefined : Math.floor(value / 60_000);
});

export function startSessionSummaryPush(opts: SessionSummaryPushOptions): SessionSummaryPush {
  const empty = JSON.stringify({ summaries: {} });
  let lastSent = empty;
  let stopped = false;

  const push = (force = false): void => {
    if (stopped) return;
    const payload: SessionSummaryPayload = { summaries: opts.records.summaries() };
    const serialized = comparable(payload);
    // Nothing to say and nothing said before: stay quiet. A drop from "some" to "none" still sends once.
    if (serialized === empty && lastSent === empty) return;
    if (serialized === lastSent && !force) return;
    lastSent = serialized;
    opts.deliver(payload);
  };

  const timer = setInterval(() => { if (opts.hasAudience()) push(); }, opts.intervalMs ?? 10_000);
  let pending: ReturnType<typeof setTimeout> | null = null;
  // Sent even with every window minimised: they play the alert and the buddy's light from it.
  const notify = (): void => {
    if (stopped || pending) return;
    pending = setTimeout(() => {
      pending = null;
      if (!stopped) push();
    }, opts.debounceMs ?? 50);
    pending.unref?.();
  };
  // A phone that connects later than the last change would otherwise wait for the next change, which may be never.
  const off = opts.onPhoneConnected?.(() => push(true));

  return {
    push: () => push(),
    notify,
    resend: () => push(true),
    stop() { stopped = true; clearInterval(timer); if (pending) clearTimeout(pending); off?.(); },
  };
}
