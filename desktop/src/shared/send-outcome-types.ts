// "Did the computer get my message?" A phone's send can be lost when the connection drops, so each carries an id the phone
// makes up; the computer's record notes received ids, and on reconnect the phone asks and says on the message what it
// learned. Never resent automatically: a duplicate is worse. Types and the id rule only; renderer, preload and main read it.

/**
 * What the computer's record can say about one send id:
 *  - `received`: the computer got it (a native session's host accepted it; a Claude Code session's terminal write was accepted);
 *  - `not-received`: the record covers the time and has no such id, so the computer never got it;
 *  - `unknown`: the record cannot say (the computer restarted, the record is another one, or older ids were let go).
 */
export type SendOutcome = 'received' | 'not-received' | 'unknown';

/** What a phone may put in an id: short, plain, no surprises when it is stored or echoed. */
const SEND_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
export const isSendId = (v: unknown): v is string => typeof v === 'string' && SEND_ID_RE.test(v);

/** Most ids asked about in one request. */
export const SEND_OUTCOMES_MAX_IDS = 50;

export interface SendOutcomesReply {
  /** The record's epoch now (null when the session has no record), so the caller can tell a restarted computer from a quiet one. */
  epoch: string | null;
  outcomes: Record<string, SendOutcome>;
}
