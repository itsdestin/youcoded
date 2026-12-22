// skip-choice.ts — did the person set the Skip permissions switch for THIS resume?
//
// WHY (Destin, 2026-12-21, "always reopen with same permissions settings"): a reopened chat keeps its own mode (main/carried-start.ts), so an untouched
// switch, which only shows the device default, must be told apart from one the person set. WHY kept here and not passed along: a resume travels from the
// form to App through several callbacks and a window event; the note is written by the form and taken once by App's resume.
const chosen = new Set<string>();

export function noteSkipChoice(sessionId: string, set: boolean): void {
  if (set) chosen.add(sessionId); else chosen.delete(sessionId);
}

/** Read once: a later resume of the same chat from a door with no switch must not inherit it. */
export function takeSkipChoice(sessionId: string): boolean { return chosen.delete(sessionId); }
