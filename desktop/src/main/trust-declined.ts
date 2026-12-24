// "No, exit" on "Trust this folder?" is the person closing the chat. Claude Code just exits, so the app tells it apart from any other exit like this: the question was
// asked and the program ended before it ever started (answering yes is followed by its start report). Words on the screen are not matched: they change by version.
export function createTrustDeclined() {
  const asked = new Set<string>();
  return {
    asked(sessionId: string): void { asked.add(sessionId); },
    started(sessionId: string): void { asked.delete(sessionId); },
    /** At the end of a session: did it end with the question unanswered or refused? */
    ended(sessionId: string): boolean { return asked.delete(sessionId); },
  };
}
