// session-summary-types.ts — the per-session summary the computer pushes about EVERY session (`session:summary`), shared by the computer
// (main/session-record.ts builds it) and a phone's page (renderer/hooks/useSessionSummaries.ts draws dots and plays the attention sound
// from it). Types only: nothing here runs.
//
// WHY here and not in main/ (one-core R5-3): the renderer reads it, and renderer code does not import from main/.

/** What a session strip's dot needs, small enough to push to everyone.
 *
 *  Deliberately NOT here (R5-3 decision, with the reason each is left out):
 *   - the session's name: the strip already receives every rename through `session:renamed` / `session:list`, to every phone, and a
 *     second copy would be a second thing to keep equal;
 *
 *  Card #232 (2026-12-21) put two things here that used to be left out: whether a reply is waiting to be seen, which is now ONE answer
 *  for every screen instead of each screen's own guess, and the last message's time, which never causes a push while a reply streams
 *  (session-summary-push.ts leaves it out of the comparison until the conversation is quiet). */
export interface SessionSummary {
  /** A turn is in flight (what the chat calls "thinking"). Green. */
  working: boolean;
  /** Everything this conversation is halted on until the person acts: questions and approvals (helpers' included), passwords, the Browser's
   *  card, a notice Claude Code shows in its terminal, a failed start, the assistant's "Needs your answer". Any means red. */
  awaitingCount: number;
  /** The part of `awaitingCount` a computer window cannot see in its own chat state: everything but approvals and passwords. */
  haltedCount?: number;
  /** How many of those were ever raised. Goes up by one per card, so the alert sounds once for each, a second card in a red conversation included. */
  alerts?: number;
  /** Something holds Claude Code's terminal that the app cannot read. Amber "May need you", no sound. */
  mayNeedYou?: boolean;
  /** The last reply failed and nobody has seen that. Amber, no sound; seeing it clears it like blue. */
  failed?: boolean;
  /** The words the light shows instead of its usual ones, already cut to fit: the assistant's unseen notification (blue, over green too: a
   *  checkpoint while it works on), or "Needs your answer" when that is all a red conversation waits for. */
  note?: string;
  /** The "Notify user" call nobody has seen yet, by id. Its reply is outlined; the outline goes on every screen when this does (state/notify-seen.ts). */
  newNotify?: string;
  /** Relayed attention when it says something is wrong, else what the events say: ok, stuck, stalled, error, awaiting-input, shell-idle, session-died. */
  attention: string;
  /** The conversation has at least one message (the blue "unseen" dot needs something to have been unseen). */
  hasHistory: boolean;
  queuedCount: number;
  /** The turn is over but something it started still runs (or is about to be picked up): green "Working", no sound (card #232). */
  holding?: boolean;
  /** A finished reply nobody has seen, on any screen. Blue. Decided by main/reply-attention.ts. WHY optional: an older computer sends none. */
  ready?: boolean;
  /** When the last message (yours or the assistant's) was written; for a conversation with none yet, when it was opened. The idle pill counts from it. */
  lastMessageAt?: number;
  /** Claude Code has run its first hook, so its startup dialogs are over (record `started`). WHY here (one-core sync-fix2): a phone that missed the moment it
   *  started (it was away, or not watching that conversation) used to read "initializing" forever, with a "check terminal view" button, for a session that is
   *  fine on the computer. The summary reaches every phone for every session, on connect and on every change. */
  started: boolean;
  // WHY no permissionMode / model here (sync-fix3): they were sent and read by no screen. A late-joining screen gets the mode and the model chip from the fill
  // (`session:open`: liveFill / the native host's facts), which is where the chips are drawn from. Carrying them also made every mode or model change push a summary nobody uses.
}

/** The push: every session the computer has a record of. */
export interface SessionSummaryPayload { summaries: Record<string, SessionSummary> }
