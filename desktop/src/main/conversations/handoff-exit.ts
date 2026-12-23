// WHY: the lease and destination pin need the same proof boundary, even when a window close or
// remote destroy bypasses IPC.
export function createTransferredExitGate(
  admission: { protect(id: string): void; clearProtection(id: string): boolean; markExit(id: string, stop?: Promise<void>): void },
  hasSession: (sessionId: string) => boolean,
  ended: (sessionId: string) => void,
) {
  const exits = new Map<string, { conversationId: string; stop: Promise<void>; settling: boolean; failed: boolean }>();
  const proven = new Set<string>();
  function settle(sessionId: string): void {
    const exit = exits.get(sessionId);
    if (!exit || !proven.has(sessionId) || exit.settling) return;
    exit.settling = true;
    // WHY: PTY proof can precede teardown; free neither pin nor lease until both pass.
    void exit.stop.then(() => {
      ended(sessionId);
      admission.clearProtection(exit.conversationId);
      admission.markExit(exit.conversationId);
      // Tombstones keep duplicate notifications idempotent.
      if (exits.size > 1024) for (const [id, old] of exits) {
        if (exits.size <= 1024) break;
        if (id !== sessionId && old.settling && !old.failed) { exits.delete(id); proven.delete(id); }
      }
    }, () => { exit.failed = true; /* unsafe lease and destination pin stay fenced */ });
  }
  return {
    onStopped(sessionId: string): void {
      if (!hasSession(sessionId) && !exits.has(sessionId)) return;
      proven.add(sessionId);
      settle(sessionId);
    },
    onExit(sessionId: string, conversationId: string, stop: Promise<void>): boolean {
      if (exits.has(sessionId)) return true;
      if (!hasSession(sessionId)) return false;
      // WHY: session-exit is not stop proof, and teardown can still fail.
      admission.protect(conversationId);
      exits.set(sessionId, { conversationId, stop, settling: false, failed: false });
      settle(sessionId);
      return true;
    },
  };
}
