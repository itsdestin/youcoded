// session-summary-push.ts — the small per-session facts a session strip and its dots need, pushed to everyone.
//
// WHY (2026-10-01 one-core R5-1): today a phone draws a session's dot from that session's OWN events, so it can
// only be right about sessions whose events it receives. Per-session delivery (R5-3) stops sending an unwatched
// session's events, so something small about EVERY session has to keep flowing. This is that push. It is sent
// alongside `attentionMap` (status:data, unchanged). Every screen reads it
// (renderer/hooks/useSessionSummaries.ts): a phone draws all its dots from it, and the computer's own windows take "response ready",
// "still running in the background" and the idle time from it (card #232).
//
// Its own message type (`session:summary`) rather than a field on status:data: status:data is deduplicated as one
// blob, so a working/idle flip inside it would make every status push differ and the existing payload would
// change shape. A phone from before this run ignores an unknown push type (remote-shim's switch has no default).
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
  /**
   * A session's summary changed (SessionRecords.onSummaryChange): push it within a few milliseconds.
   * WHY (one-core R5-3): a phone draws its dots and plays its attention sound from this push alone, so waiting for the 10 s timer
   * would show a session that just needs an answer as idle for ten seconds. The timer stays as the safety net (and carries what
   * no event announces, like the queue length).
   */
  notify(): void;
  /** Deliver even if nothing changed: a window that just opened or came back has not heard the last one (card #232). */
  resend(): void;
  stop(): void;
}

/** What decides "did anything change". WHY the time is softened (card #232): the last message moves with every streamed word, and the
 *  pill says "Working" then and whole minutes after, so an exact time would make every 10 s tick a message to every screen. */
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
  // WHY it goes out with every window minimised too (card #232): the window plays the alert from this push, and the buddy, still on screen then,
  // draws the light the window works out from it; a light that was only told half of it stuck on red. It is one small message per change.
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
