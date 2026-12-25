// WHY: creating a session is not the same as having one that works. Claude Code can pass the sign-in check and still exit
// within moments of starting a chat (two-computer run 19p). A chat that moved here counts as started only once the program
// reported in (its first SessionStart), or is still alive after a short wait (a device whose reports never arrive must not
// hold every move up); a session that ended with an error before that is a failed start.
const WAIT_MS = 5000;
/** 'closed': the person or the app ended it while it was still starting. Not a failure, so nothing is handed back. */
export type StartOutcome = boolean | 'closed';
type Start = { conversationId: string; done: (up: StartOutcome) => void; result: Promise<StartOutcome>; said: string };
/** The last things a program printed, without the terminal's drawing codes. */
const plain = (s: string): string => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b./g, ' ').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ').replace(/[ ]{2,}/g, ' ').trim().slice(-400);

export class FirstStarts {
  private readonly bySession = new Map<string, Start>();
  private readonly byConversation = new Map<string, Promise<StartOutcome>>();
  private readonly failures = new Map<string, string>();
  /** For the log, by session: when it was launched and whether it has printed. Outlives the judgement above, which gives up after `waitMs`. */
  private readonly timing = new Map<string, { since: number; printed: boolean }>();
  constructor(private readonly waitMs = WAIT_MS, private readonly log: (event: string, fields: Record<string, string | number>) => void = () => undefined) {}
  private stage(sessionId: string, event: string): void {
    const t = this.timing.get(sessionId);
    if (t) this.log(event, { session: sessionId.slice(-8), ms: Date.now() - t.since });
  }

  /** A session was just spawned to resume this conversation. */
  expect(sessionId: string, conversationId: string): void {
    let resolve!: (up: StartOutcome) => void;
    const result = new Promise<StartOutcome>((r) => { resolve = r; });
    const timer = setTimeout(() => done(true), this.waitMs); timer.unref?.();
    const done = (up: StartOutcome): void => { clearTimeout(timer); this.bySession.delete(sessionId); resolve(up); };
    this.failures.delete(conversationId);
    this.bySession.set(sessionId, { conversationId, done, result, said: '' });
    this.byConversation.set(conversationId, result);
    this.timing.set(sessionId, { since: Date.now(), printed: false });
    this.stage(sessionId, 'start-launched');
  }
  /** The outcome this session is still being judged for; null once judged, or if it never was. */
  pending(sessionId: string): Promise<StartOutcome> | null { return this.bySession.get(sessionId)?.result ?? null; }
  up(sessionId: string): void { this.stage(sessionId, 'start-ready'); this.timing.delete(sessionId); this.bySession.get(sessionId)?.done(true); }
  /** A close was asked for. WHY told apart from exit code 0: a program that quits by itself with 0 ran nothing either, but a close on purpose must never send the chat back to another device (review). */
  closing(sessionId: string): void { this.bySession.get(sessionId)?.done('closed'); }
  /** Exit code 0 is a session somebody closed on purpose, never a failed start. */
  ended(sessionId: string, exitCode: number): void {
    this.stage(sessionId, 'start-ended-before-ready'); this.timing.delete(sessionId);
    const s = this.bySession.get(sessionId);
    if (s && exitCode !== 0) this.failures.set(s.conversationId, `The program exited with code ${exitCode}. ${plain(s.said)}`.trim());
    s?.done(exitCode === 0);
  }
  /** What a starting session printed, kept only while it is starting. */
  output(sessionId: string, data: string): void {
    const t = this.timing.get(sessionId); if (t && !t.printed) { t.printed = true; this.stage(sessionId, 'start-first-output'); }
    const s = this.bySession.get(sessionId); if (s) s.said = (s.said + data).slice(-2000);
  }
  /** Why the latest start of this conversation failed (undefined: it did not, or nothing is known). */
  why(conversationId: string): string | undefined { return this.failures.get(conversationId); }
  /** Did the latest start of this conversation come up? True when there was none to judge. */
  outcome(conversationId: string): Promise<StartOutcome> { return this.byConversation.get(conversationId) ?? Promise.resolve(true); }
}
