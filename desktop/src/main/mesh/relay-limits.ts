// The relay's limits, mirrored from `wecoded-marketplace/worker/src/mesh/protocol.ts` (RATE_WINDOW_MS, RATE_MAX_MESSAGES per connection; SET_HOLDS_PER_WINDOW for a whole set).
// WHY (review 8, finding 1): the replicator's rates were tuned against a made-up "100 holds a second"; the relay actually CLOSES a connection that sends more than 300 messages of ANY kind in 10 seconds
// and refuses holds past 300 in 10 seconds from all of a set's devices together. Every send rate in the desktop now comes from these numbers. They cannot be imported (another repo, another build), so a test compares them with the worker's
// file whenever that checkout is beside this one.
export const RELAY_RATE_WINDOW_MS = 10_000;
/** Messages of any kind (hold, pass, fetch, received) one connection may send per window before the relay closes it. */
export const RELAY_MAX_MESSAGES = 300;
/** The holds one device plans around per window: a third of what the relay takes from the whole set (SET_HOLDS_PER_WINDOW). */
export const RELAY_MAX_HOLDS = 100;
/** The share of the relay's allowance one device plans to use, for everything it sends on one connection: headroom for bursts the plan does not control (acks, answers, a reconnect). */
export const RELAY_SELF_SHARE = 0.5;
/** The most of the relay's allowance that bulk pieces of project files may use on one connection (40%). WHY strictly below the chat line (`RELAY_SELF_SHARE`, 50%): everything chat-related waits for the window to hold fewer than that line, so a bulk stream that is stopped at 40% always leaves it room (review: at 75% a flat-out copy kept the window above the chat line for the whole transfer). The rest (up to 300) is headroom for never-refused answers and acks. */
const RELAY_BULK_SHARE = 0.4;
/** Progress answers (haves) one connection sends per window for ALL the copies it is receiving together (review: one per transfer was no limit when several arrive at once). */
export const RELAY_ACK_MAX = 60;
// WHY THE TOTAL STAYS UNDER 300 (the arithmetic; tests/mesh/send-budget.test.ts pins it): everything one connection sends is counted in one list (send-budget.ts), and
//   - bulk pieces are admitted only while the list holds fewer than 120                                  -> bulk <= 120
//   - chat holds, batches, fetches and asks only while it holds fewer than 150 (RELAY_SELF_SHARE)       -> everything gated <= 150 in all, bulk included
//   - progress answers: at most 60 per window, for all copies together (RELAY_ACK_MAX), never gated by the 150 -> + 60
//   - fetches of the chat log past the share: at most 20 per window (RELAY_NEWS_FLOOR)                  -> + 20
//   - stored messages someone waits for, past the share: at most 5 per window (RELAY_URGENT_HOLDS)      -> + 5
//   - what is never refused (the relay's own pings, the sign-in, a "done" or refusal answer, an answer to a request that was gated on its way in): a few per window, well under the 90 that are left
// 150 + 60 + 20 + 5 + 65 = 300; the practical worst case is about 150 + 60 + 20 + 5 + 20. Writes that nobody reserved room for (pings, sign-in) are counted at the socket (`noteWrite`).
/** The same, in messages per window (120). */
export const RELAY_BULK_MAX = Math.round(RELAY_MAX_MESSAGES * RELAY_BULK_SHARE);
/** File pieces sent per window however busy the connection is. WHY: with none guaranteed, steady chatter above 12 messages a second stopped a project copy for as long as it lasted. These come out of the 90 of headroom above. */
export const RELAY_BULK_FLOOR = 12;
/** Stored messages sent per window however many live ones filled it. WHY: live messages are counted first and are not held back, and with enough of them nothing durable (a device list, a chat line) left at all. */
export const RELAY_HOLD_FLOOR = 25;
/** Fetches of the chat log ("who has which chat") that go out per window even when this device's share is used up. */
export const RELAY_NEWS_FLOOR = 20;
/** Stored messages someone is waiting for (a line just typed, a chat moving here) that go out per window even when copying has used the whole share. Under the same headroom as the news fetches. */
export const RELAY_URGENT_HOLDS = 5;
