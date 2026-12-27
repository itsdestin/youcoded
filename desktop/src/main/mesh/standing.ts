// When this device tells the others where it stands (chat and tag records, device list, chat copies). Those summaries only repair a message
// that was lost, so one timer sends all of them: a moment after another device appears or something here changes, and now and then while
// another device is on. Never to nobody.
import type { Clock } from './replicator/ctx';

/** How long changes are gathered before the others are told. */
const GATHER_MS = 5_000;
/** The least time between two tellings that changes ask for (a reply being written changes things all the time). */
const APART_MS = 30_000;
/** The safety repeat: what was lost and nothing else brought up again is repaired within this. */
export const SAFETY_MS = 12 * 60_000;

export class Standing {
  private safety: { cancel(): void } | null = null;
  private due: { cancel(): void } | null = null;
  private last = -Infinity;
  private readonly every: number;
  constructor(private readonly o: { clock: Pick<Clock, 'now' | 'setTimeout'>; everyMs?: number; alone: () => boolean; tell: (safety: boolean) => void }) {
    this.every = o.everyMs ?? SAFETY_MS;
  }
  start(): void { this.arm(); }
  stop(): void { this.safety?.cancel(); this.due?.cancel(); this.safety = null; this.due = null; }
  /** Another device appeared, or something changed here. */
  soon(): void {
    if (this.due || !this.safety) return;   // (one is coming, or not running)
    const wait = Math.max(Math.min(GATHER_MS, this.every), this.last + Math.min(APART_MS, this.every) - this.o.clock.now());
    this.due = this.o.clock.setTimeout(() => { this.due = null; this.say(false); }, wait);
  }
  private arm(): void {
    this.safety?.cancel();
    this.safety = this.o.clock.setTimeout(() => { this.say(true); this.arm(); }, this.every);
  }
  private say(safety: boolean): void {
    if (this.o.alone()) return;
    this.last = this.o.clock.now();
    this.o.tell(safety);
  }
}
