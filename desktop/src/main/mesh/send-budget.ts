// One send budget per relay connection, shared by everything the device sends on it: the link's holds, passes, fetches and acknowledgements and the replicator's asks, announcements and batches.
// WHY one budget and not one per feature (review 8, finding 1): the relay counts every message of the connection together, so separate limits per feature add up past its ceiling.
// `spend` records traffic that cannot wait (an answer, an ack: it is never refused, but it uses up room); `try*` is for traffic that can wait (bulk work), which asks first and is told when to come back.
import { RELAY_BULK_SHARE, RELAY_MAX_HOLDS, RELAY_MAX_MESSAGES, RELAY_RATE_WINDOW_MS, RELAY_SELF_SHARE } from './relay-limits';

export class SendBudget {
  readonly #msgs: number[] = [];
  readonly #holds: number[] = [];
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
  }
  /** Record one message (and one hold) that is sent no matter what. */
  spend(hold = false): void { this.trim(); const t = this.now(); this.#msgs.push(t); if (hold) this.#holds.push(t); }
  /** Is there room for one more message? (nothing recorded: the send itself records it) */
  hasMessageRoom(): boolean { this.trim(); return this.#msgs.length < this.maxMessages; }
  /** One message if there is room under this device's share, recorded; else false. */
  tryMessage(): boolean { this.trim(); if (this.#msgs.length >= this.maxMessages) return false; this.#msgs.push(this.now()); return true; }
  /** One BULK message (a piece of project files) if the connection is under the bulk share of the relay's allowance; recorded. WHY a larger share than `tryMessage` but not all of it: pieces are the one stream that can run flat out, and everything else (answers, acks, beats, chat batches) is never refused and needs the rest. */
  tryBulk(): boolean { this.trim(); if (this.#msgs.length >= Math.floor(RELAY_MAX_MESSAGES * RELAY_BULK_SHARE)) return false; this.#msgs.push(this.now()); return true; }
  hasBulkRoom(): boolean { this.trim(); return this.#msgs.length < Math.floor(RELAY_MAX_MESSAGES * RELAY_BULK_SHARE); }
  /** Milliseconds until a bulk message would fit, at least 20. */
  bulkRetryInMs(): number { this.trim(); const cap = Math.floor(RELAY_MAX_MESSAGES * RELAY_BULK_SHARE); const t = this.now(); return this.#msgs.length < cap ? 20 : Math.max(20, this.#msgs[this.#msgs.length - cap] + RELAY_RATE_WINDOW_MS - t + 1); }
  /** One hold (which is also a message) if there is room for both; else false. */
  tryHold(): boolean {
    this.trim(); if (this.#msgs.length >= this.maxMessages || this.#holds.length >= this.maxHolds) return false;
    const t = this.now(); this.#msgs.push(t); this.#holds.push(t); return true;
  }
  /** Milliseconds until a message (or a hold) would fit, at least 20. */
  retryInMs(hold = false): number {
    this.trim(); const t = this.now(); let wait = 0;
    if (this.#msgs.length >= this.maxMessages) wait = Math.max(wait, this.#msgs[this.#msgs.length - this.maxMessages] + RELAY_RATE_WINDOW_MS - t);
    if (hold && this.#holds.length >= this.maxHolds) wait = Math.max(wait, this.#holds[this.#holds.length - this.maxHolds] + RELAY_RATE_WINDOW_MS - t);
    return Math.max(20, wait + 1);
  }
  /** Messages and holds counted in the current window (for tests and status). */
  used(): { messages: number; holds: number } { this.trim(); return { messages: this.#msgs.length, holds: this.#holds.length }; }
}
