// The chats whose person just chose an exit option on a card ("No, exit" on folder trust or the Skip permissions
// warning). Claude Code leaves with an error code then, but it is their own choice, not a crash.

const chosen = new Map<string, number>();
// Claude Code exits within a second or two; a later exit is something else.
const EXIT_WINDOW_MS = 30_000;
const left = new Set<string>(); // the same choice, still readable after the chat's end has taken it

export function noteExitChoice(sessionId: string, label: string): void {
  if (/\bexit\b/i.test(label)) { chosen.set(sessionId, Date.now()); left.add(sessionId); }
}

export function forgetExitChoice(sessionId: string): void { chosen.delete(sessionId); left.delete(sessionId); }

export function choseExit(sessionId: string): boolean { return left.has(sessionId); }

/** Read once, as the chat ends. */
export function takeExitChoice(sessionId: string): boolean {
  const at = chosen.get(sessionId);
  chosen.delete(sessionId);
  return at !== undefined && Date.now() - at < EXIT_WINDOW_MS;
}
