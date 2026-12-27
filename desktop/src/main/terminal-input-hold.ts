// While the computer drives a Claude Code screen with several keystrokes (stopping a workflow), what a person or
// phone types for that chat waits here and is sent afterwards, or it would land in the middle of those keys.

/** Longest pause replayed between two held writes; a send's file paths and words keep their spacing. */
const MAX_GAP_MS = 600;
/** Shortest, so two writes are not read by Claude Code as one paste. */
const MIN_GAP_MS = 100;

interface Held { at: number; run: () => void }

class TerminalInputHold {
  private held = new Map<string, Held[]>();

  /** Start holding. Returns the release, or null while this chat's keys are still held or being replayed. */
  begin(sessionId: string): (() => void) | null {
    if (this.held.has(sessionId)) return null;
    const queue: Held[] = [];
    this.held.set(sessionId, queue);
    return () => this.drain(sessionId, queue);
  }

  /** True while typing for this chat would be kept for later. */
  holds(sessionId: string): boolean { return this.held.has(sessionId); }

  /** True when `run` was kept for later, so the caller must not run it now. */
  offer(sessionId: string, run: () => void): boolean {
    const queue = this.held.get(sessionId);
    if (!queue) return false;
    queue.push({ at: Date.now(), run });
    return true;
  }

  // The entry stays until the last one is sent, so new typing queues behind the held keys and never overtakes them.
  private drain(sessionId: string, queue: Held[]): void {
    const next = queue.shift();
    if (!next) { this.held.delete(sessionId); return; }
    try { next.run(); } finally {
      if (!queue.length) this.held.delete(sessionId);
      else setTimeout(() => this.drain(sessionId, queue), Math.min(MAX_GAP_MS, Math.max(MIN_GAP_MS, queue[0].at - next.at)));
    }
  }
}

export const terminalInputHold = new TerminalInputHold();
