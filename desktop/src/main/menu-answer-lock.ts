// menu-answer-lock.ts — one device at a time may answer a session's Claude Code
// menu by verified navigation (state/ink-menu-driver.ts).
//
// On the HOST because an answer is several keystrokes (arrows, then Enter): two devices
// could combine into an answer neither chose. A lease, so a device dying mid-answer cannot
// lock the session; the driver's worst case stays well under it.

export const MENU_ANSWER_LEASE_MS = 20_000;

export class MenuAnswerLock {
  private held = new Map<string, { holder: string; until: number }>();

  constructor(private now: () => number = Date.now) {}

  /** True if `holder` may answer now (the lock was free, expired, or already theirs). */
  acquire(sessionId: string, holder: string): boolean {
    const cur = this.held.get(sessionId);
    if (cur && cur.holder !== holder && cur.until > this.now()) return false;
    this.held.set(sessionId, { holder, until: this.now() + MENU_ANSWER_LEASE_MS });
    return true;
  }

  /** Free the lock — only its holder can. */
  release(sessionId: string, holder: string): void {
    if (this.held.get(sessionId)?.holder === holder) this.held.delete(sessionId);
  }

  /** The one IPC/WebSocket entry point: 'acquire' → granted?, 'release' → true. */
  handle(sessionId: string, holder: string, action: string): boolean {
    if (typeof sessionId !== 'string' || typeof holder !== 'string' || !holder) return false;
    if (action === 'acquire') return this.acquire(sessionId, holder);
    this.release(sessionId, holder);
    return true;
  }
}

/** The host's single instance — shared by ipc-handlers.ts and remote-server.ts. */
export const menuAnswerLock = new MenuAnswerLock();
