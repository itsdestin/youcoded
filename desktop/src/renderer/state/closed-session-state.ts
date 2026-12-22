// Screen-side "chat closed" tidy-ups, shared by the session:destroyed handler and
// removeSessionLocally.

/** The "switching model" pill belongs to the chat that was open when the switch started:
 *  closing it ends the wait (the verify listener only hears the active chat); closing any
 *  other chat leaves it. */
export function pendingModelAfterClose<T>(pending: T | null, closedId: string, activeId: string | null): T | null {
  return closedId === activeId ? null : pending;
}
