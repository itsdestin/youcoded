// The waits of a message typed into a chat another computer runs, on both ends, set from each other.
// WHY one place: a sender that gives up while the running computer may still take the message puts the words back, and they are sent twice.

export const BEAT_MS = 2000;
/** How late a typed message or file piece is still taken, and how long one is held for a view that is catching up. */
export const SLOW_LINK_MS = 30_000;
/** Added to a send: the host may first have to start the chat, and waits up to 5 s for the program to come up (main/first-start.ts). */
export const START_EXTRA_WAIT_MS = 6_000;
/** SLOW_LINK_MS in heartbeats. A message's age covers the beat's way to the sender and the message's way back. */
export const TYPED_LATE_BEATS = SLOW_LINK_MS / BEAT_MS;
/** The sender's wait for the answer: the oldest message the other end still takes, one beat of rounding, and its time to start the chat. */
export const typedAnswerWaitMs = (beatMs: number): number => (TYPED_LATE_BEATS + 1) * beatMs + START_EXTRA_WAIT_MS;
