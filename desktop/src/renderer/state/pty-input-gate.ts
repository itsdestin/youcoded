import type { SessionChatState } from './chat-types';
import { HISTORY_EXPAND_PROMPT_ID } from './chat-types';
import { getVisibleScreenText } from '../hooks/terminal-registry';
import { readInputFocus, inputIsBlocked, type InputBlock } from '../../shared/cc-input-focus';
import { getCapabilities } from '../platform';
import { getScreenInputBlock } from './screen-input-store';

// Shared safety gate for programmatic PTY writes. While a permission, question or plan
// prompt is pending, Claude Code's menu is live in the PTY behind YouCoded's card, so any
// byte is menu input: a bare `\r` can auto-approve a permission.
// Every AUTOMATED writer must consult these predicates. Deliberate menu-driving writes
// (PlanApprovalCard, PromptCard, terminal keystrokes) must not.

/** A current-turn tool awaiting approval, or an unanswered prompt card. Scans
 *  activeTurnToolIds only: toolCalls keeps stale awaiting-approval entries. */
export function hasPendingInteraction(session: SessionChatState): boolean {
  for (const id of session.activeTurnToolIds) {
    if (session.toolCalls.get(id)?.status === 'awaiting-approval') return true;
  }
  for (const entry of session.timeline) {
    // Not a live menu. Older saved timelines can still hold this marker, and counting it would
    // lock sends with nothing to click.
    if (entry.kind === 'prompt'
        && entry.prompt.promptId !== HISTORY_EXPAND_PROMPT_ID
        && !entry.prompt.completed) {
      return true;
    }
  }
  return false;
}

/** Which interaction blocks sends. Scans like hasPendingInteraction, so they cannot
 *  disagree. */
export function pendingInteractionKind(session: SessionChatState): 'approval' | 'prompt' | null {
  for (const id of session.activeTurnToolIds) {
    if (session.toolCalls.get(id)?.status === 'awaiting-approval') return 'approval';
  }
  for (const entry of session.timeline) {
    if (entry.kind === 'prompt'
        && entry.prompt.promptId !== HISTORY_EXPAND_PROMPT_ID
        && !entry.prompt.completed) {
      return 'prompt';
    }
  }
  return null;
}

/** Is something other than Claude Code's message box holding the keyboard? Claude Code opens
 *  pop-ups no hook reports (some mid-reply) that swallow a send. Null when the box is live
 *  or the terminal is unreadable. */
export function screenInputBlock(sessionId: string): InputBlock | null {
  // With a session record the computer reads each terminal and every screen asks that one
  // reading; a host without one (Android's runtime) reads its own here.
  if (getCapabilities().sessionRecord) return getScreenInputBlock(sessionId);
  const focus = readInputFocus(getVisibleScreenText(sessionId));
  return inputIsBlocked(focus) ? (focus as InputBlock) : null;
}

/** For "Send anyway": after Esc, wait until the pop-up has closed. */
export async function waitForMessageBox(sessionId: string, timeoutMs = 2000, stepMs = 50): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (!screenInputBlock(sessionId)) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** The card a refused send is waiting on, for "Show card". */
export function pendingCardRef(session: SessionChatState | undefined): { toolUseId: string } | { promptId: string } | null {
  if (!session) return null;
  for (const id of session.activeTurnToolIds) {
    if (session.toolCalls.get(id)?.status === 'awaiting-approval') return { toolUseId: id };
  }
  for (const entry of session.timeline) {
    if (entry.kind === 'prompt'
        && entry.prompt.promptId !== HISTORY_EXPAND_PROMPT_ID
        && !entry.prompt.completed) {
      return { promptId: entry.prompt.promptId };
    }
  }
  return null;
}

export type SendBlockKind = 'approval' | 'prompt' | 'screen';

/** One sentence for every reason (the toast's button says where to look). Parameters kept for
 *  a reason-specific sentence later. */
export function pendingInteractionRefusalCopy(_kind?: SendBlockKind | null, _block?: ReturnType<typeof screenInputBlock>): string {
  return 'Claude Code is waiting on something — answer it first.';
}

/** Every send gate: chat state first (it names the card), then the screen. */
export function sendBlock(session: SessionChatState | undefined, sessionId: string): { kind: SendBlockKind; screen?: ReturnType<typeof screenInputBlock> } | null {
  if (session) {
    const kind = pendingInteractionKind(session);
    if (kind) return { kind };
  }
  const screen = screenInputBlock(sessionId);
  return screen ? { kind: 'screen', screen } : null;
}

/**
 * True only when a recovery `\r` can land on nothing but Claude Code's empty input bar.
 * attentionState 'ok' alone is not idle (it is normal mid-turn), so also require no pending
 * interaction, running tool or current turn: a message sent mid-turn is queued, and its
 * transcript line appears only when the queue drains. isThinking is deliberately not used:
 * in the lost-message state it stays true forever.
 */
export function canRetrySubmit(session: SessionChatState): boolean {
  if (session.attentionState !== 'ok') return false;
  if (session.currentTurnId !== null) return false;
  for (const id of session.activeTurnToolIds) {
    const status = session.toolCalls.get(id)?.status;
    if (status === 'running' || status === 'awaiting-approval') return false;
  }
  return !hasPendingInteraction(session);
}

/** PTY sends must only reach live Claude Code sessions: for others sendInput no-ops and the
 *  caller would draw a phantom bubble. No chat state yet (boot) counts as live. */
export function canPtySend(
  session: { provider?: string } | undefined,
  chat: { attentionState?: string } | undefined,
): boolean {
  if (!session) return false;
  // Native and Antigravity sessions have no PTY.
  if (session.provider === 'native' || session.provider === 'antigravity') return false;
  // A shell session HAS a PTY, but every caller writes Claude Code text with Enter, which
  // would run in the user's shell. Raw sendInput callers (App's cyclePermission) skip this
  // gate and need their own shell check.
  if (session.provider === 'shell') return false;
  if (chat?.attentionState === 'session-died') return false;
  return true;
}
