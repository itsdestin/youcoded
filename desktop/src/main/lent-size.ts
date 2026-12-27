// A terminal size lent to someone looking from elsewhere, and giving it back once they stop. Both kinds of looker use it:
// a paired device's watched view (mesh/watch/term-feed.ts, width only) and a Remote access visitor (VisitorSizes, below).
import { realClock, type Timer, type WatchClock } from './mesh/watch/clock';

/** How long after the last one stops looking before the size goes back: a glance at another app redraws nothing. */
export const GIVE_BACK_GRACE_MS = 15_000;

export class GiveBack {
  readonly #held = new Map<string, { back: () => void; wait: Timer | null }>();
  constructor(private readonly clock: WatchClock) {}
  has(key: string): boolean { return this.#held.has(key); }
  /** Someone is looking: any wait ends. Null = nothing to give back after all. */
  hold(key: string, back: (() => void) | null): void {
    this.#held.get(key)?.wait?.cancel();
    if (back) this.#held.set(key, { back, wait: null }); else this.#held.delete(key);
  }
  /** Nobody is looking: give it back after `grace` (0 = now). A wait already running is not restarted. */
  release(key: string, grace: number): void {
    const held = this.#held.get(key);
    if (!held) return;
    if (grace === 0) this.now(key); else held.wait ??= this.clock.setTimeout(() => this.now(key), grace);
  }
  now(key: string): void {
    const held = this.#held.get(key);
    if (!held) return;
    this.#held.delete(key); held.wait?.cancel(); held.back();
  }
  all(): void { for (const key of [...this.#held.keys()]) this.now(key); }
}

/** The two SessionManager calls a visit needs. */
export interface VisitedSessions {
  resizeSession(id: string, cols: number, rows: number, visit?: boolean): boolean;
  endVisit(id: string): void;
}

/** `away`: not looking now. 'quiet' = its connection stopped answering and may yet; 'gone' = left, or closed the chat. */
interface Claim { device: string; cols: number; rows: number; away: false | 'quiet' | 'gone' }

/** Which Remote access visitors set which terminal's size. The computer decides from what it already hears, so an old page needs nothing new. */
export class VisitorSizes {
  /** session -> connection -> its claim. Kept while away, so the same device coming back gets its size again. */
  readonly #by = new Map<string, Map<string, Claim>>();
  readonly #giveBack: GiveBack;
  constructor(private readonly sessions: VisitedSessions, private readonly windowOpen: () => boolean, clock: WatchClock = realClock) {
    this.#giveBack = new GiveBack(clock);
  }

  /** A visitor set the size: the last one set is the one in effect, as before. */
  resized(client: string, device: string, sessionId: string, cols: number, rows: number): void {
    this.sessions.resizeSession(sessionId, cols, rows, true);
    let claims = this.#by.get(sessionId);
    if (!claims) this.#by.set(sessionId, claims = new Map());
    for (const [other, c] of claims) if (c.device === device && c.away) claims.delete(other);
    claims.set(client, { device, cols, rows, away: false });
    this.hold(sessionId);
  }
  /** The computer's own window set a size: it wins, and there is nothing to give back. */
  ownResize(sessionId: string): void { this.#by.delete(sessionId); this.#giveBack.hold(sessionId, null); }
  forget(sessionId: string): void { this.ownResize(sessionId); }

  /** A connection stopped looking, at one chat or (no `sessionId`) at all of them. */
  left(client: string, away: 'quiet' | 'gone', grace = GIVE_BACK_GRACE_MS, sessionId?: string): void {
    for (const [sid, claims] of this.#by) {
      const claim = claims.get(client);
      if (!claim || (sessionId !== undefined && sid !== sessionId)) continue;
      const wasLooking = !claim.away;
      claim.away = away;
      if (wasLooking && ![...claims.values()].some((c) => !c.away)) this.#giveBack.release(sid, grace);
    }
  }
  /** A device opened this chat (again). */
  opened(client: string, device: string, sessionId: string): void {
    const claims = this.#by.get(sessionId);
    const found = claims && [...claims].find(([, c]) => c.away && c.device === device);
    if (!found) return;
    claims!.delete(found[0]); claims!.set(client, found[1]);
    this.back(sessionId, found[1]);
  }
  /** A connection that had gone quiet answered again. */
  answered(client: string): void {
    for (const [sid, claims] of this.#by) { const c = claims.get(client); if (c?.away === 'quiet') this.back(sid, c); }
  }
  stop(): void { this.#giveBack.all(); this.#by.clear(); }

  private back(sessionId: string, claim: Claim): void {
    claim.away = false;
    const givenBack = !this.#giveBack.has(sessionId);
    this.hold(sessionId);
    if (givenBack) this.sessions.resizeSession(sessionId, claim.cols, claim.rows, true);
  }
  // With no window open there is nobody to give it back to: the last size stays.
  private hold(sessionId: string): void { this.#giveBack.hold(sessionId, () => { if (this.windowOpen()) this.sessions.endVisit(sessionId); }); }
}
