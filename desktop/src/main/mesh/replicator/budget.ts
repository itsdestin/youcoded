// Budgets: memory and send rate, in one place so the limits in the plan are numbers a test can read (plan section 3, "Serving a want"; invariant 10).
//
// WHY explicit counters: the replicator serves several peers at once and each batch is read into memory before it is sent. Without a shared
// ceiling, fifteen peers asking for a 300 MB chat would hold gigabytes. A request that does not fit is refused loudly (the peer re-asks later).
export const MAX_SESSIONS = 4;
export const WINDOW_FRAMES = 4;
/** WHY 80 MiB (review 1, F5): a single line may be 64 MiB (the wire cap) and must be readable on its own; the budget used to be 16 MiB, so a 17 MiB line could never be served. The 16 MiB
 *  that is left over is what ordinary batches (at most 640 KiB each) share. */
export const READ_BUFFER_BUDGET_BYTES = 80 * 1024 * 1024;
/** One peer may hold this many of the shared serve sessions (F6): one device cannot fill all four. */
export const MAX_SESSIONS_PER_PEER = 2;
/** Entries kept per peer for versions it has told me about, and unknown-version announcement requests I will make per peer per period (F6). */
export const MAX_PEER_HEADS = 20_000;
export const MAX_INTRO_ASKS_PER_PERIOD = 32;
export const INTRO_PERIOD_MS = 60_000;
/** An unfinished reassembly is dropped after this long without a new part (F6). */
export const REASSEMBLY_IDLE_MS = 30_000;
/** A version-queue step that has not finished after this long is reported blocked (F8). */
export const QUEUE_STEP_LIMIT_MS = 120_000;
export const REASSEMBLY_BUDGET_BYTES = 64 * 1024 * 1024;

import { RELAY_MAX_HOLDS, RELAY_MAX_MESSAGES, RELAY_RATE_WINDOW_MS, RELAY_SELF_SHARE } from '../relay-limits';

/** A pool of bytes. `take` is all-or-nothing; `give` returns what was taken. Going below zero or above the ceiling is a programming error and throws. */
export class ByteBudget {
  #used = 0;
  constructor(readonly ceiling: number) {}
  get used(): number { return this.#used; }
  take(n: number): boolean {
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('bad take');
    if (this.#used + n > this.ceiling) return false;
    this.#used += n;
    return true;
  }
  give(n: number): void {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.#used) throw new RangeError('gave back more than was taken');
    this.#used -= n;
  }
}

/** Token bucket on the replicator's own clock (virtual in tests): at most `perSecond` takes per second, a burst of `perSecond`. */
export class RateLimiter {
  #tokens: number;
  #last: number;
  /** `burst` defaults to `perSecond` (a bucket that holds one second's worth). */
  constructor(private readonly perSecond: number, private readonly now: () => number, private readonly burst: number = perSecond) { this.#tokens = burst; this.#last = now(); }
  /** True and one token spent, or false and `retryInMs` says when to ask again. */
  take(): boolean {
    this.refill();
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    return true;
  }
  get retryInMs(): number { this.refill(); return this.#tokens >= 1 ? 0 : Math.ceil(((1 - this.#tokens) / this.perSecond) * 1000); }
  private refill(): void {
    const t = this.now();
    if (t > this.#last) this.#tokens = Math.min(this.burst, this.#tokens + ((t - this.#last) / 1000) * this.perSecond);
    this.#last = Math.max(this.#last, t);
  }
}
/** The same peer is not sent another `want` for the same version sooner than this, and a child asks for its parent at most this often (a peer that cannot serve answers at once, and an immediate re-ask made two devices ping-pong at full speed, fuzz seed 815612). */
export const WANT_GAP_MS = 2_000;

/** How long after start a writer that has heard from NO peer waits before it may write alone (named `writing-alone`; review 2, finding 1). */
export const WRITER_ALONE_MS = 5_000;

/** A peer's claim of MORE lines than the writer holds that has stayed the same, unbacked by any batch from that peer, for this long no longer blocks the writer's append (it is counted and named). */
export const CLAIM_UNBACKED_MS = 10 * 60_000;

/** A claim of more lines ends its hold on the writer after this long since it was FIRST heard, whatever happened in between (review 4, F3). */
export const CLAIM_ABSOLUTE_MS = 30 * 60_000;
/** The writer gate waits this long for a device it has heard to send its heads completely, then stops counting it (named, review 4, F4). */
export const GATE_HEADS_WAIT_MS = 60_000;

/** How many versions ONE other roster device may announce to this device (review 4, F7): each costs store folders, announcement files and table entries here for good, and any roster device may announce a new root.
 *  WHY this high: a person's own computer holds well over a thousand chats, and at 1,000 the rest were never copied. Over the budget an announcement is counted (`intro-over-budget`) and ignored; this device's own chats are not counted. */
export const MAX_ANNOUNCED_PER_DEVICE = 20_000;

/** WHY (review 5, finding 1): every frame this device sends because a peer sent one is bounded per instant of the clock. A peer's asks are answered at most this fast (a burst of 250, then 100 a second): ordinary
 *  catch-up of a long list asks for a few hundred versions at once and the rest is re-asked by the stall timer, while a flood of asks can no longer be a flood of answers. */
/** Announcement requests sent to one peer because of ITS frames (a lines frame for a version nobody announced): a burst of 40, then 2 a second. */
export const INTRO_OUT_PER_SECOND = 2;
export const INTRO_OUT_BURST = 40;


/** WHY (review 5, finding 6): the announced-version allowance bounds how MANY versions another device can make here, not how much it writes into them. This process takes in at most this many bytes of lines for the
 *  versions one other device writes (8 GiB; a chat's lines are text, a whole life of chats is far under it); past it the batch is refused by name (`stuck(writer-over-byte-budget)`) and counted. Per run: a restart
 *  starts the count again, so the bound on disk is this much per device per run on top of what is already there. */
export const MAX_WRITER_BYTES = 8 * 1024 * 1024 * 1024;

/** A copy held under a stale fault repeats its ask to the writer for the writer's signed head at most this often (the writer may have been behind it the first time). */
export const STALE_ASK_REPEAT_MS = 30_000;

// WHY every rate below is derived from the relay's own limits (review 8, finding 1): the relay closes a connection over RELAY_MAX_MESSAGES messages of any kind per RELAY_RATE_WINDOW_MS and refuses holds past
// RELAY_MAX_HOLDS; a device plans to use RELAY_SELF_SHARE of that for EVERYTHING it sends (the link's fetches and acknowledgements included, see send-budget.ts). The bulk work below takes parts of that share.
const perSecond = (perWindow: number): number => (perWindow * RELAY_SELF_SHARE) / (RELAY_RATE_WINDOW_MS / 1000);
/** Asks this device sends, announcements it pushes to peers that lack them, and asks it answers: each at most 20% of its message share (the holds of serving and the link's fetches and acknowledgements take the rest). The shares add up to less than the whole, so none of them, driven by a hostile device (one empty heads frame is the push trigger, a flood of asks is the answer load), can starve the others: with 40% and 60% the forced answers alone filled the budget and the pushes and holds starved (review 8). */
export const ASKS_PER_SECOND = 0.2 * perSecond(RELAY_MAX_MESSAGES);
export const INTRO_PUSH_PER_SECOND = 0.2 * perSecond(RELAY_MAX_MESSAGES);
/** Asks I will answer from ONE peer (an honest asker sends at most ASKS_PER_SECOND), and from ALL peers together (20% of the message share): a hostile device's asks cannot use up the messages of the connection (review 8, finding 2). */
export const ANSWERS_PER_SECOND = 0.2 * perSecond(RELAY_MAX_MESSAGES);
/** The first asks and pushes of a burst go out at once (a device that has just learned of a handful of chats does not wait a second for each): this many, then the per-second rate above. */
export const BULK_BURST = 20;
/** The least gap between two announcement pushes to one peer. */
export const INTRO_PUSH_GAP_MS = 30_000;
/** A writer's live push of new lines: at most the device's hold share a second (frames of live lines also go ahead of bulk frames in the link's outbox). */
export const LIVE_PUSH_PER_SECOND = perSecond(RELAY_MAX_HOLDS);
/** What one ASKING device may take from this device per window (shared by the devices asking now): batches, and bytes. 80% of the hold share goes to serving; the rest is for live lines and everything else. */
export const SERVE_HOLDS_PER_WINDOW = Math.floor(RELAY_MAX_HOLDS * RELAY_SELF_SHARE * 0.8);
export const SERVE_BYTES_PER_WINDOW = 48 * 1024 * 1024;
export const SERVE_WINDOW_MS = RELAY_RATE_WINDOW_MS;

/** How long after a start a writer missing its own newer lines keeps saying `refilling` for a device that has not completed its answer, before it says `stuck` (review 7, finding 5). */
export const OWN_LINES_WAIT_MS = 300_000;

/** The serve queue (serve.ts): wants that found no free slot wait here, at most this many in all and per asking device, and this long unless asked again (review 6, finding 4). */
export const MAX_QUEUED_WANTS = 4096;
export const MAX_QUEUED_PER_PEER = 512;
export const QUEUED_WANT_TTL_MS = 120_000;

/** What a new asker starts with, and the least its cap can be (review 9, finding 2: the start was 12 above a cap of 8). */
export const ANSWER_START_TOKENS = 8;

/** How long a chat that could not be written for want of disk space waits before it looks again. */
export const DISK_FULL_BACKOFF_MS = 30_000;
/** A pull that has not moved for this long is said to be waiting for its turn (review 10, finding 1). */
export const WAITING_TURN_MS = 60_000;

/** Chats being fetched at once (a few more than a peer sends at once, so none waits idle), and how often the places are looked at. */
export const PULL_WINDOW = 8;
export const PUMP_MS = 250;
