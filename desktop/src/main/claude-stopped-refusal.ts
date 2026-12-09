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

/**
 * THE idle condition for typing the person's own line (shared by /clear, /compact and the model switch): Claude Code reports no
 * turn, the app reads the chat as not working, and the terminal is at its message box. All three, because each alone has been
 * seen to lag a Stop.
 */
export function chatIsIdle(f: { turnActive: boolean; working: boolean; messageBox: boolean }): boolean {
  return !f.turnActive && !f.working && f.messageBox;
}

/** What the shared check needs from the screen reading and the chat's state. */
export interface TypingChecks {
  /** The terminal's message box has the keyboard (resolves true once it does, false at the deadline). */
  waitMessageBox(sessionId: string, deadline: number): Promise<boolean>;
  /** What is typed in the message box now ('' = empty, null = unknown). */
  boxDraft(sessionId: string): string | null;
  /** The chat's reply is still being written. */
  working(sessionId: string): boolean;
  /** Claude Code's helper last reported a turn running. */
  turnActive(sessionId: string): boolean;
}

/**
 * May the person's own command be typed into the terminal now? Only when the chat is idle (chatIsIdle) with NOTHING already in the
 * message box, so the line can neither be swallowed by a menu nor glued onto leftover text. Anything unknown says no (the caller
 * then reports the original refusal loudly).
 */
export async function mayTypeNow(checks: TypingChecks, sessionId: string, waitMs = 5000): Promise<boolean> {
  const messageBox = await checks.waitMessageBox(sessionId, Date.now() + waitMs);
  if (!chatIsIdle({ turnActive: checks.turnActive(sessionId), working: checks.working(sessionId), messageBox })) return false;
  return checks.boxDraft(sessionId) === '';
}

/** The line a /compact or /model request is typed as (exactly what the screen's own fallback writes). */
function typedLine(request: { command?: string; args?: string }): string {
  return `/${request.command}${request.args ? ' ' + request.args : ''}\r`;
}

/**
 * The answer for a command the helper could not run after a Stop. For /compact and the model switch the person's own typed line is
 * the fallback. WHY the host types it here, in the same moment as the check, instead of telling the screen to (the first version):
 * the screen's own re-check reads only what holds the keyboard, not whether the box is empty, and ran a round trip later.
 * `type` writes to the terminal and says whether the write was taken. Otherwise the refusal stays as it is: loud.
 */
export async function answerAfterStoppedRefusal(
  request: { kind: string; command?: string; args?: string }, result: ClaudeControlResult, checks: TypingChecks | undefined, sessionId: string,
  type: (line: string) => boolean,
): Promise<ClaudeControlResult> {
  if (!checks || request.kind !== 'command' || (request.command !== 'compact' && request.command !== 'model') || !isStoppedRefusal(result)) return result;
  if (!(await mayTypeNow(checks, sessionId))) return result;
  // "accepted" without a model or conversation id: the screen has nothing more to do, and no receipt logic has anything to read.
  return type(typedLine(request)) ? { status: 'accepted', requestId: 'typed-' + Date.now() } : result;
}
