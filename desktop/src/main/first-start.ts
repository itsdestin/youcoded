// WHY: creating a session is not the same as having one that works. Claude Code can pass the sign-in check and still exit
// within moments of starting a chat (two-computer run 19p). A chat that moved here counts as started only once the program
// reported in (its first SessionStart), or is still alive after a short wait (a device whose reports never arrive must not
// hold every move up); a session that ended with an error before that is a failed start.
const WAIT_MS = 5000;
type Start = { conversationId: string; done: (up: boolean) => void; result: Promise<boolean> };

export class FirstStarts {
  private readonly bySession = new Map<string, Start>();
  private readonly byConversation = new Map<string, Promise<boolean>>();
  constructor(private readonly waitMs = WAIT_MS) {}

  /** A session was just spawned to resume this conversation. */
  expect(sessionId: string, conversationId: string): void {
    let resolve!: (up: boolean) => void;
    const result = new Promise<boolean>((r) => { resolve = r; });
    const timer = setTimeout(() => done(true), this.waitMs); timer.unref?.();
    const done = (up: boolean): void => { clearTimeout(timer); this.bySession.delete(sessionId); resolve(up); };
    this.bySession.set(sessionId, { conversationId, done, result });
    this.byConversation.set(conversationId, result);
  }
  up(sessionId: string): void { this.bySession.get(sessionId)?.done(true); }
  /** Exit code 0 is a session somebody closed on purpose, never a failed start. */
  ended(sessionId: string, exitCode: number): void { this.bySession.get(sessionId)?.done(exitCode === 0); }
  /** Did the latest start of this conversation come up? True when there was none to judge. */
  outcome(conversationId: string): Promise<boolean> { return this.byConversation.get(conversationId) ?? Promise.resolve(true); }
}
