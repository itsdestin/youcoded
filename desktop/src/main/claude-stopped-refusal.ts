import { CLAUDE_STOPPED_REFUSAL } from './claude-control-plugin';
import type { ClaudeControlResult } from '../shared/claude-control-types';

/**
 * After the person presses Stop, Claude Code refuses every command the helper runs for them until they type something
 * (docs/cc-dependencies.md, "Stopped-session refusal"). The refusal is definite: nothing ran. The ONE place that recognises it,
 * so /clear (claude-queue-runtime), /compact and the model switch (ipc/session) answer it the same way.
 */
export function isStoppedRefusal(result: { status: string; message?: string }): boolean {
  return result.status === 'rejected' && typeof result.message === 'string' && result.message.includes(CLAUDE_STOPPED_REFUSAL);
}

/** What the shared check needs from the screen reading and the chat's state. */
export interface TypingChecks {
  /** The terminal's message box has the keyboard (resolves true once it does, false at the deadline). */
  waitMessageBox(sessionId: string, deadline: number): Promise<boolean>;
  /** What is typed in the message box now ('' = empty, null = unknown). */
  boxDraft(sessionId: string): string | null;
  /** The chat's reply is still being written. */
  working(sessionId: string): boolean;
}

/**
 * May the person's own command be typed into the terminal now? Only at the idle message box with NOTHING already in it, so the
 * line can neither be swallowed by a menu nor glued onto leftover text. Anything unknown says no (the caller then reports the
 * original refusal loudly).
 */
export async function mayTypeNow(checks: TypingChecks, sessionId: string, waitMs = 5000): Promise<boolean> {
  if (checks.working(sessionId)) return false;
  if (!(await checks.waitMessageBox(sessionId, Date.now() + waitMs))) return false;
  return checks.boxDraft(sessionId) === '';
}

/**
 * The answer for a command the helper could not run after a Stop. For /compact and the model switch the person's own typed
 * line is the existing fallback (the screen types it, as it did before the helper existed), so a definite refusal at an idle,
 * empty message box becomes "unavailable" (= nothing was dispatched, type it). Otherwise the refusal stays as it is: loud.
 */
export async function answerAfterStoppedRefusal(
  request: { kind: string; command?: string }, result: ClaudeControlResult, checks: TypingChecks | undefined, sessionId: string,
): Promise<ClaudeControlResult> {
  if (!checks || request.kind !== 'command' || (request.command !== 'compact' && request.command !== 'model') || !isStoppedRefusal(result)) return result;
  return (await mayTypeNow(checks, sessionId)) ? { status: 'unavailable' } : result;
}
