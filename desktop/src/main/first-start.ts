// WHY: creating a session is not the same as having one that works. Claude Code can pass the sign-in check and still exit
// within moments of starting a chat (two-computer run 19p). A chat that moved here counts as started only once the program
// reported in (its first SessionStart), or is still alive after a short wait (a device whose reports never arrive must not
// hold every move up); a session that ended with an error before that is a failed start.
const WAIT_MS = 5000;
/** 'closed': the person or the app ended it while it was still starting. Not a failure, so nothing is handed back. */
export type StartOutcome = boolean | 'closed';
type Start = { conversationId: string; done: (up: StartOutcome) => void; result: Promise<StartOutcome> };

export class FirstStarts {
  private readonly bySession = new Map<string, Start>();
  private readonly byConversation = new Map<string, Promise<StartOutcome>>();
  constructor(private readonly waitMs = WAIT_MS) {}

  /** A session was just spawned to resume this conversation. */
  expect(sessionId: string, conversationId: string): void {
    let resolve!: (up: StartOutcome) => void;
    const result = new Promise<StartOutcome>((r) => { resolve = r; });
    const timer = setTimeout(() => done(true), this.waitMs); timer.unref?.();
    const done = (up: StartOutcome): void => { clearTimeout(timer); this.bySession.delete(sessionId); resolve(up); };
    this.bySession.set(sessionId, { conversationId, done, result });
    this.byConversation.set(conversationId, result);
  }
  up(sessionId: string): void { this.bySession.get(sessionId)?.done(true); }
  /** A close was asked for. WHY told apart from exit code 0: a program that quits by itself with 0 ran nothing either, but a close on purpose must never send the chat back to another device (review). */
  closing(sessionId: string): void { this.bySession.get(sessionId)?.done('closed'); }
  /** Exit code 0 is a session somebody closed on purpose, never a failed start. */
  ended(sessionId: string, exitCode: number): void { this.bySession.get(sessionId)?.done(exitCode === 0); }
  /** Did the latest start of this conversation come up? True when there was none to judge. */
  outcome(conversationId: string): Promise<StartOutcome> { return this.byConversation.get(conversationId) ?? Promise.resolve(true); }
}
