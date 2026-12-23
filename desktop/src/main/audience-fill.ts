// audience-fill.ts — holds a screen's pushes for one session while that screen is being filled.
//
// `session:open` answers as of a sampled event number. A push applied before that answer lands on an empty
// session (wrong order, or a revived permission card), so pushes wait here and follow the answer in order.
// Electron-free: a delivery is a closure, so a window and a phone socket look the same.
const DEFAULT_TIMEOUT_MS = 30_000;
/** More than this waiting for one screen means something is wrong (a streamed answer held for a long time): expire the hold. */
const MAX_HELD = 5_000;

interface Hold { queue: Array<() => void>; timer: ReturnType<typeof setTimeout> | null }

export class AudienceFills {
  // audience key ('w<windowId>' or 's<socketId>') -> session id -> what is waiting
  private readonly holds = new Map<string, Map<string, Hold>>();
  private onExpire: ((key: string, sessionId: string) => void) | null = null;

  /**
   * For a screen whose answer never came. The held pushes are DROPPED (a late answer would erase them); the
   * screen is told to fill again (a window: a refill push; a phone: its connection is closed).
   */
  setExpireHandler(fn: ((key: string, sessionId: string) => void) | null): void { this.onExpire = fn; }

  /**
   * Start holding `sessionId`'s pushes for this screen. A second begin keeps the queue and restarts the timer
   * (unless `reset`). On timeout the hold expires (setExpireHandler).
   */
  begin(key: string, sessionId: string, opts: { timeoutMs?: number; reset?: boolean } = {}): void {
    let bySession = this.holds.get(key);
    if (!bySession) { bySession = new Map(); this.holds.set(key, bySession); }
    let hold = bySession.get(sessionId);
    if (!hold) { hold = { queue: [], timer: null }; bySession.set(sessionId, hold); }
    // `reset`: the ask itself. What was queued before it (a tear-off holds from the transfer) is already in the
    // answer; keeping it would deliver it twice.
    if (opts.reset) hold.queue = [];
    if (hold.timer) clearTimeout(hold.timer);
    hold.timer = setTimeout(() => this.expire(key, sessionId), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    hold.timer.unref?.();
  }

  private expire(key: string, sessionId: string): void {
    const bySession = this.holds.get(key);
    const hold = bySession?.get(sessionId);
    if (!bySession || !hold) return;
    if (hold.timer) clearTimeout(hold.timer);
    bySession.delete(sessionId);
    if (bySession.size === 0) this.holds.delete(key);
    try { this.onExpire?.(key, sessionId); } catch (err) { console.warn('[audience-fill] expiry handler failed:', String(err)); }
  }

  filling(key: string, sessionId: string): boolean {
    return !!this.holds.get(key)?.has(sessionId);
  }

  /** If this screen is filling this session, keep `deliver` for later and say so (true). Otherwise do nothing (false). */
  hold(key: string, sessionId: string, deliver: () => void): boolean {
    const hold = this.holds.get(key)?.get(sessionId);
    if (!hold) return false;
    hold.queue.push(deliver);
    if (hold.queue.length > MAX_HELD) this.expire(key, sessionId);
    return true;
  }

  /** The answer has been sent: deliver what waited, in order, and stop holding. */
  release(key: string, sessionId: string): void {
    const bySession = this.holds.get(key);
    const hold = bySession?.get(sessionId);
    if (!bySession || !hold) return;
    if (hold.timer) clearTimeout(hold.timer);
    bySession.delete(sessionId);
    if (bySession.size === 0) this.holds.delete(key);
    for (const deliver of hold.queue) {
      // One failing delivery (a window that closed) must not strand the rest.
      try { deliver(); } catch (err) { console.warn('[audience-fill] a held push could not be delivered:', String(err)); }
    }
  }

  /**
   * The screen stopped watching (session:unwatch) while a fill may be in flight: drop what was held. Nothing is
   * lost, as a later open resumes from the screen's position and re-sends it.
   */
  cancel(key: string, sessionId: string): void {
    const bySession = this.holds.get(key);
    const hold = bySession?.get(sessionId);
    if (!bySession || !hold) return;
    if (hold.timer) clearTimeout(hold.timer);
    bySession.delete(sessionId);
    if (bySession.size === 0) this.holds.delete(key);
  }

  /** The screen is gone (window closed, phone dropped): forget everything it was owed. */
  forget(key: string): void {
    const bySession = this.holds.get(key);
    if (!bySession) return;
    for (const hold of bySession.values()) if (hold.timer) clearTimeout(hold.timer);
    this.holds.delete(key);
  }

  /** Quit teardown. */
  clear(): void {
    for (const key of [...this.holds.keys()]) this.forget(key);
  }

  /** For tests and the memory check: how many pushes are waiting. */
  pending(): number {
    let n = 0;
    for (const m of this.holds.values()) for (const h of m.values()) n += h.queue.length;
    return n;
  }
}
