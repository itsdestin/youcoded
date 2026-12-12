// The relay's own per-connection limits, mirrored from `wecoded-marketplace/worker/src/mesh/protocol.ts` (RATE_WINDOW_MS, RATE_MAX_MESSAGES, RATE_MAX_HOLDS).
// WHY (review 8, finding 1): the replicator's rates were tuned against a made-up "100 holds a second"; the relay actually CLOSES a connection that sends more than 300 messages of ANY kind in 10 seconds
// and refuses holds past 100 in 10 seconds. Every send rate in the desktop now comes from these numbers. They cannot be imported (another repo, another build), so a test compares them with the worker's
// file whenever that checkout is beside this one.
export const RELAY_RATE_WINDOW_MS = 10_000;
/** Messages of any kind (hold, pass, fetch, received) one connection may send per window before the relay closes it. */
export const RELAY_MAX_MESSAGES = 300;
/** Holds one connection may send per window before the relay refuses the hold. */
export const RELAY_MAX_HOLDS = 100;
/** The share of the relay's allowance one device plans to use, for everything it sends on one connection: headroom for bursts the plan does not control (acks, answers, a reconnect). */
export const RELAY_SELF_SHARE = 0.5;
/** The most of the relay's allowance that bulk pieces of project files may use on one connection; the rest is headroom for answers, acks, beats and chat batches, which are never refused. */
export const RELAY_BULK_SHARE = 0.75;
