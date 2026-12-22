// The per-session summary the computer pushes about EVERY session (`session:summary`): built by main/session-record.ts,
// read by renderer/hooks/useSessionSummaries.ts. In shared/ because renderer code does not import from main/. Types only.

/** What a strip's dot needs, small enough to push to everyone. The name is NOT here: the strip already gets renames.
 *  `lastMessageAt` never causes a push while a reply streams (session-summary-push.ts). */
export interface SessionSummary {
  /** A turn is in flight (what the chat calls "thinking"). Green. */
  working: boolean;
  /** Questions waiting for an answer, helpers' included. Any means red. */
  awaitingCount: number;
  /** Relayed attention when it says something is wrong, else what the events say: ok, stuck, stalled, error, awaiting-input, shell-idle, session-died. */
  attention: string;
  /** The conversation has at least one message (the blue "unseen" dot needs something to have been unseen). */
  hasHistory: boolean;
  queuedCount: number;
  /** The turn is over but something it started still runs: green "Working", no sound. */
  holding?: boolean;
  /** A finished reply nobody has seen, on any screen. Blue. Decided by main/reply-attention.ts. WHY optional: an older computer sends none. */
  ready?: boolean;
  /** When the last message (yours or the assistant's) was written; for a conversation with none yet, when it was opened. The idle pill counts from it. */
  lastMessageAt?: number;
  /** Claude Code has run its first hook, so startup dialogs are over. Here so a phone that missed it does not read
   *  "initializing" forever. */
  started: boolean;
  // No permissionMode or model here: screens get them from the fill (`session:open`), and each change would push for nothing.
}

/** The push: every session the computer has a record of. */
export interface SessionSummaryPayload { summaries: Record<string, SessionSummary> }
