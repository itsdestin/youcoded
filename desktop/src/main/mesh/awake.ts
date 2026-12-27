// Keep this device awake while a chat it runs is mid-reply (DECISIONS §2 "Phone parity": the phone stays awake per reply; the computer is awake
// until the reply ends, 2 hours at most).
//
// WHY it exists: a reply that is being written on a phone in a pocket (or a laptop that is about to sleep) would stop half-way when the device
// slept, and the other paired devices watching it would see it freeze. The hold lasts exactly as long as the reply: it is taken when the first reply
// starts and let go when the last one ends.
//
// HOW: the app already has ONE keep-awake door, Electron's `powerSaveBlocker`. On a computer it is the real blocker; on the phone the headless shim
// (headless/electron-headless.ts) forwards the first start / last stop to the app's wake lock (BackendService.kt setKeepAwake). So this file only
// decides WHEN to start and stop; it never talks to the phone itself. The decision is a small pure object so a test can drive it without timers.
//
// WHY a look every few seconds and not an event: the session record has no "reply started / ended" signal that covers all three reasons a reply counts
// as running (a send in flight, a turn being written, an open question); `busy()` already folds them together and is what "run it there" trusts.
export interface AwakeBlocker { start(kind: 'prevent-app-suspension'): number; stop(id: number): void }
export interface AwakeDeps {
  /** True while any chat this device runs has a reply being written (the same answer "run it there" uses to refuse cutting a reply). */
  anyReplyRunning(): boolean;
  blocker: AwakeBlocker;
  now(): number;
  /** Longest one hold may last. The computer passes 2 hours (DECISIONS §2); the phone passes null because its wake lock has its own 4 hour ceiling. */
  maxHoldMs: number | null;
  /** Take the hold again after this long (the phone: a little under its lock's 4 hour ceiling). */
  renewAfterMs?: number | null;
  /** Where a failure is reported (once until a look works again). */
  log?: (what: string) => void;
}
export const PHONE_RENEW_MS = 3.5 * 60 * 60 * 1000;
export const COMPUTER_MAX_HOLD_MS = 2 * 60 * 60 * 1000;

export class ReplyAwake {
  #id: number | null = null;
  #since = 0;
  // WHY remembered: after the 2 hour limit let go, the same unbroken reply must not take the hold again on the very next look
  #capped = false;
  #reported = false;
  constructor(private readonly d: AwakeDeps) {}
  get holding(): boolean { return this.#id !== null; }
  /** One look: take, keep or let go of the hold. Never throws: it runs inside a timer, where a throw would be an uncaught exception in the main process. */
  check(): void {
    try { this.#look(); this.#reported = false; }
    catch (cause) {
      // WHY once: the look repeats every few seconds and a broken bridge would fill the log; it is reported again only after a look that worked
      if (!this.#reported) { this.#reported = true; this.d.log?.(cause instanceof Error ? cause.message : 'keep-awake failed'); }
      // WHY the held id is forgotten: a failed stop leaves nothing to stop again, and the next look must be able to take a fresh hold
      this.#id = null;
    }
  }
  #look(): void {
    let running = false;
    try { running = this.d.anyReplyRunning(); } catch { running = false; /* benign: not knowing is treated as no reply, the hold is let go and the next look asks again */ }
    if (!running) { this.#capped = false; this.release(); return; }
    if (this.#id === null) {
      if (this.#capped) return;
      this.#id = this.d.blocker.start('prevent-app-suspension'); this.#since = this.d.now();
      return;
    }
    const held = this.d.now() - this.#since;
    if (this.d.maxHoldMs !== null && held >= this.d.maxHoldMs) { this.release(); this.#capped = true; return; }
    // WHY taken again before the phone's own lock runs out (BackendService.kt gives it up after 4 h): otherwise a reply longer than that would go on with no hold while our id still said "held"
    if (this.d.renewAfterMs != null && held >= this.d.renewAfterMs) { this.release(); this.#id = this.d.blocker.start('prevent-app-suspension'); this.#since = this.d.now(); }
  }
  /** Let go now (the reply ended, the Mesh stopped). Harmless when nothing is held. */
  release(): void {
    if (this.#id === null) return;
    const id = this.#id; this.#id = null;
    this.d.blocker.stop(id);
  }
}

/** Looks every `everyMs` until stopped; the timer never keeps the process alive. Returns the stop function (it lets go of any hold). */
export function startReplyAwake(d: AwakeDeps, everyMs = 5_000): () => void {
  const a = new ReplyAwake(d);
  const t = setInterval(() => a.check(), everyMs); t.unref?.();
  return () => { clearInterval(t); a.release(); };
}
