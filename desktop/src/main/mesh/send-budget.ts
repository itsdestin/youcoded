// One send budget per relay connection, shared by everything the device sends on it: the link's holds, passes, fetches and acknowledgements and the replicator's asks, announcements and batches.
// WHY one budget and not one per feature (review 8, finding 1): the relay counts every message of the connection together, so separate limits per feature add up past its ceiling.
// `spend` records traffic that cannot wait (an answer, an ack: it is never refused, but it uses up room); `try*` is for traffic that can wait (bulk work), which asks first and is told when to come back.
import { RELAY_ACK_MAX, RELAY_BULK_FLOOR, RELAY_BULK_MAX, RELAY_HOLD_FLOOR, RELAY_MAX_HOLDS, RELAY_MAX_MESSAGES, RELAY_NEWS_FLOOR, RELAY_RATE_WINDOW_MS, RELAY_SELF_SHARE, RELAY_URGENT_HOLDS } from './relay-limits';

/** How long room taken in advance waits for its write before it is forgotten (a send that never happened must not hide a later, unreserved write). */
const RESERVE_MS = 5_000;

export class SendBudget {
  readonly #msgs: number[] = [];
  readonly #holds: number[] = [];
  readonly #news: number[] = [];
  readonly #urgent: number[] = [];
  readonly #acks: number[] = [];
  readonly #bulk: number[] = [];
  /** Room taken in advance (by the try and spend calls) that a socket write has not yet claimed, by time; see noteWrite. */
  readonly #reserved: number[] = [];
  readonly maxMessages: number;
  readonly maxHolds: number;
  constructor(private readonly now: () => number = Date.now, share: number = RELAY_SELF_SHARE) {
    this.maxMessages = Math.max(1, Math.floor(RELAY_MAX_MESSAGES * share));
    this.maxHolds = Math.max(1, Math.floor(RELAY_MAX_HOLDS * share));
  }
  private trim(): void {
    const t = this.now();
    while (this.#msgs.length && t - this.#msgs[0] >= RELAY_RATE_WINDOW_MS) this.#msgs.shift();
    while (this.#holds.length && t - this.#holds[0] >= RELAY_RATE_WINDOW_MS) this.#holds.shift();
    while (this.#urgent.length && t - this.#urgent[0] >= RELAY_RATE_WINDOW_MS) this.#urgent.shift();
    while (this.#news.length && t - this.#news[0] >= RELAY_RATE_WINDOW_MS) this.#news.shift();
    while (this.#acks.length && t - this.#acks[0] >= RELAY_RATE_WINDOW_MS) this.#acks.shift();
    while (this.#bulk.length && t - this.#bulk[0] >= RELAY_RATE_WINDOW_MS) this.#bulk.shift();
    while (this.#reserved.length && t - this.#reserved[0] >= RESERVE_MS) this.#reserved.shift();
  }
  /** A message really written to the socket. WHY (review): the relay counts every write; room taken in advance by the try and spend calls covers the write that follows it, and a write nobody took room for (a ping, the sign-in, a store or fetch the client makes itself) is counted here, so the list is the truth about the socket. */
  noteWrite(): void { this.trim(); if (this.#reserved.length) { this.#reserved.shift(); return; } this.#msgs.push(this.now()); }
  /** One progress answer (a "have") if the connection is under its shared limit for them; recorded as a message. */
  tryAck(): boolean { this.trim(); if (this.#acks.length >= RELAY_ACK_MAX) return false; const t = this.now(); this.#acks.push(t); this.#msgs.push(t); this.#reserved.push(t); return true; }
  /** Milliseconds until an answer would fit, at least 20. */
  ackRetryInMs(): number { this.trim(); return this.#acks.length < RELAY_ACK_MAX ? 20 : Math.max(20, this.#acks[this.#acks.length - RELAY_ACK_MAX] + RELAY_RATE_WINDOW_MS - this.now() + 1); }
  /** Record one message (and one hold) that is sent no matter what. */
  spend(hold = false): void { this.trim(); const t = this.now(); this.#msgs.push(t); this.#reserved.push(t); if (hold) this.#holds.push(t); }
  /** Is there room for one more message? (nothing recorded: the send itself records it) */
  hasMessageRoom(): boolean { this.trim(); return this.#msgs.length < this.maxMessages; }
  /** One message if there is room under this device's share, recorded; else false. */
  tryMessage(): boolean { this.trim(); if (this.#msgs.length >= this.maxMessages) return false; this.#msgs.push(this.now()); this.#reserved.push(this.now()); return true; }
  /** One fetch of the chat log. WHY past the share: a move waits no longer for this news than the whole window lasts, so behind a first copy it was refused. */
  tryNews(): boolean { if (this.tryMessage()) return true; if (this.#news.length >= RELAY_NEWS_FLOOR) return false; const t = this.now(); this.#news.push(t); this.#msgs.push(t); this.#reserved.push(t); return true; }
  /** One BULK message (a piece of project files) if the connection is under the bulk share of the relay's allowance; recorded. WHY a SMALLER share than `tryMessage` (the chat line): pieces are the one stream that can run flat out; stopped below the chat line, chat batches, holds and fetches always find room however long a copy runs. */
  tryBulk(): boolean { if (!this.hasBulkRoom()) return false; const t = this.now(); this.#msgs.push(t); this.#bulk.push(t); this.#reserved.push(t); return true; }
  hasBulkRoom(): boolean { this.trim(); return this.#msgs.length < RELAY_BULK_MAX || this.#bulk.length < RELAY_BULK_FLOOR; }
  /** Milliseconds until a bulk message would fit, at least 20. */
  bulkRetryInMs(): number {
    if (this.hasBulkRoom()) return 20;
    const t = this.now();
    const shared = this.#msgs[this.#msgs.length - RELAY_BULK_MAX] + RELAY_RATE_WINDOW_MS - t;
    const own = this.#bulk[this.#bulk.length - RELAY_BULK_FLOOR] + RELAY_RATE_WINDOW_MS - t;
    return Math.max(20, Math.min(shared, own) + 1);
  }
  /** One hold (which is also a message) if there is room for both; else false. `urgent` (someone is waiting): a few go even when the share is used up. */
  tryHold(urgent = false): boolean {
    this.trim(); const t = this.now();
    if (this.#holds.length >= this.maxHolds || (this.#msgs.length >= this.maxMessages && this.#holds.length >= RELAY_HOLD_FLOOR)) {
      if (!urgent || !this.hasUrgentRoom()) return false;
      this.#urgent.push(t);
    }
    this.#msgs.push(t); this.#holds.push(t); this.#reserved.push(t); return true;
  }
  hasUrgentRoom(): boolean { this.trim(); return this.#urgent.length < RELAY_URGENT_HOLDS; }
  /** Milliseconds until a message (or a hold) would fit, at least 20. */
  retryInMs(hold = false): number {
    this.trim(); const t = this.now(); let wait = 0;
    if (this.#msgs.length >= this.maxMessages && !(hold && this.#holds.length < RELAY_HOLD_FLOOR)) {
      const room = this.#msgs[this.#msgs.length - this.maxMessages] + RELAY_RATE_WINDOW_MS - t;
      wait = hold && this.#holds.length >= RELAY_HOLD_FLOOR ? Math.min(room, this.#holds[this.#holds.length - RELAY_HOLD_FLOOR] + RELAY_RATE_WINDOW_MS - t) : room;
    }
    if (hold && this.#holds.length >= this.maxHolds) wait = Math.max(wait, this.#holds[this.#holds.length - this.maxHolds] + RELAY_RATE_WINDOW_MS - t);
    return Math.max(20, wait + 1);
  }
  /** Messages and holds counted in the current window (for tests and status). */
  used(): { messages: number; holds: number } { this.trim(); return { messages: this.#msgs.length, holds: this.#holds.length }; }
}
