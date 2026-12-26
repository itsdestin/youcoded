// The one owner of continuing a stopped chat by itself: the connection coming back, and (through claim()) the
// plan-limit timer in limit-resume.ts. A stop is claimed before anything is sent, so nothing is ever sent twice.
import type { InboxProvider } from '../../shared/inbox-types';
import { reportFailure } from '../report-failure';
import { MAX_TRIES, type StopBook, type StopChat, type StopRecord } from './stops';

const TICK_MS = 5_000;
/** After the connection returns: the first try, then the second. */
const OFFLINE_DELAYS_MS = [30_000, 120_000];
/** The connection is asked about at most this often. */
const PROBE_EVERY_MS = 15_000;

export interface CarryOnDeps {
  book: StopBook;
  chat(sessionId: string): StopChat | null;
  tries: { get(key: string): number; set(key: string, count: number): void };
  now(): number;
  online(): Promise<boolean>;
  /** A question, permission, password or menu is up in the chat. */
  asking(sessionId: string): boolean;
  working(sessionId: string): boolean;
  /** Carry the chat on from where it is. False = nothing was sent. */
  send(sessionId: string, provider: InboxProvider): Promise<boolean>;
}

export class CarryOn {
  private timer: ReturnType<typeof setInterval> | null = null;
  private probedAt = 0;
  private busy = false;

  constructor(private readonly deps: CarryOnDeps) {}

  private key(sessionId: string): string { return this.deps.chat(sessionId)?.conversationId ?? sessionId; }
  triesOf(sessionId: string): number { return this.deps.tries.get(this.key(sessionId)); }
  fresh(sessionId: string): void { this.deps.tries.set(this.key(sessionId), 0); }

  /** An offline stop that may still carry on by itself. */
  private waiting(r: StopRecord): boolean {
    const chat = this.deps.chat(r.sessionId);
    return r.reason === 'offline' && !r.held && !r.midChange && !!chat && chat.provider !== 'antigravity'
      && this.triesOf(r.sessionId) < MAX_TRIES;
  }

  /** The timer runs only while there is something to watch. */
  watch(): void {
    const needed = this.deps.book.quiet || this.deps.book.all().some((r) => this.waiting(r));
    if (needed && !this.timer) {
      // A short tick against the wall clock: a long timeout does not count time the computer slept.
      this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
      this.timer.unref?.();
    } else if (!needed) this.stop();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Public for tests; the timer calls it. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.deps.book.promoteQuiet();
      const waiting = this.deps.book.all().filter((r) => this.waiting(r));
      const due = waiting.some((r) => r.nextAt !== undefined && this.deps.now() >= r.nextAt);
      if (waiting.length && (due || this.deps.now() - this.probedAt >= PROBE_EVERY_MS)) {
        this.probedAt = this.deps.now();
        const up = await this.deps.online().catch(() => false); // benign: a check that fails means "not back yet", and it asks again
        for (const r of waiting) {
          if (this.deps.book.get(r.sessionId) !== r || !this.waiting(r)) continue; // changed while asking
          if (up && r.nextAt !== undefined && this.deps.now() >= r.nextAt) { await this.fire(r.sessionId); continue; }
          const next = !up ? undefined : r.nextAt ?? this.deps.now() + OFFLINE_DELAYS_MS[this.triesOf(r.sessionId)];
          if (next === r.nextAt) continue;
          r.nextAt = next;
          this.deps.book.put(r);
        }
      }
    } finally {
      this.busy = false;
      this.watch();
    }
  }

  private async fire(sessionId: string): Promise<void> {
    if (this.deps.working(sessionId)) { this.deps.book.clear(sessionId); return; }
    if (this.deps.asking(sessionId)) return; // nothing is typed over a question
    const chat = this.deps.chat(sessionId);
    if (!chat) return;
    const record = this.claim(sessionId, true);
    if (!record) return;
    if (await this.deliver(sessionId, chat.provider)) return;
    this.unclaim(record);
  }

  /**
   * Take a stop in order to send for it, or refuse. `auto`: nobody pressed anything, so the counter, a changing call
   * cut off part-way and a cancel all count; a wait the person armed themselves only refuses over an open ask.
   */
  claim(sessionId: string, auto: boolean): StopRecord | null {
    const r = this.deps.book.get(sessionId);
    if (this.deps.asking(sessionId)) return null;
    if (auto && (this.deps.book.isCancelled(sessionId) || r?.midChange || r?.held || this.triesOf(sessionId) >= MAX_TRIES || (r && ['stuck', 'crashed', 'cut-off', 'error'].includes(r.reason)))) return null;
    if (auto) this.deps.tries.set(this.key(sessionId), this.triesOf(sessionId) + 1);
    return this.deps.book.take(sessionId) ?? { id: `stop:${sessionId}:${this.deps.now()}`, sessionId, reason: 'limit', at: this.deps.now() };
  }

  /** The send did not happen: the try is not counted and the card waits for the person. */
  private unclaim(record: StopRecord): void {
    this.deps.tries.set(this.key(record.sessionId), Math.max(0, this.triesOf(record.sessionId) - 1));
    if (!this.deps.book.get(record.sessionId)) this.deps.book.put({ ...record, held: 'unsent', nextAt: undefined });
  }

  /** May the plan-limit timer arm itself for this chat? */
  mayArm(sessionId: string): boolean {
    const r = this.deps.book.get(sessionId);
    return !this.deps.book.isCancelled(sessionId) && !r?.midChange && !r?.held && this.triesOf(sessionId) < MAX_TRIES;
  }

  /** The person pressed the card's button. */
  async continueNow(sessionId: string): Promise<boolean> {
    const chat = this.deps.chat(sessionId);
    if (!chat || this.deps.working(sessionId) || this.deps.asking(sessionId)) return false;
    const record = this.deps.book.take(sessionId);
    if (!record) return false;
    this.fresh(sessionId);
    if (await this.deliver(sessionId, chat.provider)) return true;
    if (!this.deps.book.get(sessionId)) this.deps.book.put(record);
    return false;
  }

  cancel(sessionId: string): boolean {
    if (!this.deps.book.get(sessionId)) return false;
    this.deps.book.cancel(sessionId);
    this.watch();
    return true;
  }

  private async deliver(sessionId: string, provider: InboxProvider): Promise<boolean> {
    this.deps.book.expectContinue(sessionId, provider === 'claude');
    let sent = false;
    try { sent = await this.deps.send(sessionId, provider); }
    catch (e) { reportFailure({ where: 'Inbox', what: 'carry a chat on', cause: e }); }
    if (!sent) this.deps.book.expectContinue(sessionId, false);
    return sent;
  }
}
