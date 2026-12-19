// The control log's clock rules, in one place. `at` on an entry is a tie-break for CONCURRENT edits and nothing else (fold.ts); correctness never rests on it. But an entry's `at` is any whole number a member chooses (up to
// 2^53-1), and the writer's hybrid clock lifts every later `at` past the largest it has seen, so ONE absurd value could drag every later entry up to 2^53, which the wire format refuses: the chat could then never be written again.
// So a far-future `at` is ignored by the writer's lift (device-local, relative to this device's clock) and by the fold's tie-break (the same on every device, so every device still agrees).

/** How far past this device's clock an entry's time may be and still count for the writer's lift: a day covers any honest clock error between a person's devices. */
export const MAX_FUTURE_MS = 24 * 3600_000;
/** The latest time the fold's tie-break will look at (1 January 2100). A fixed number, never "now": every device must pick the same winner, and devices' clocks differ. */
export const FOLD_MAX_AT = Date.UTC(2100, 0, 1);

/** Does this `at` count for the writer's lift on a device whose clock says `nowMs`? */
export const plausibleAt = (at: number, nowMs: number): boolean => at <= nowMs + MAX_FUTURE_MS;
/** A time to write, held to what this device's clock allows (also what the one-time import must use for a time it read from a file's date). Never below 0. */
export const clampAt = (at: number, nowMs: number): number => Math.max(0, Math.min(at, nowMs + MAX_FUTURE_MS));
/** The time the fold compares: a time past the fixed ceiling is not a time anyone's clock showed, so it counts as no time at all (0): it can never win a race by its time (a tie is broken by entry id, as before). */
export const foldAt = (at: number): number => (at > FOLD_MAX_AT ? 0 : at);
