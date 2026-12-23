// A command or skill picked from the list that guardedPtySend did not type into Claude Code. Say why, once.
import type { SessionChatState } from './chat-types';
import { raiseNotice, raiseNotRunning } from './raise-notice';
import { notRunning, SKILL_CANT_START, SKILL_CANT_START_NATIVE } from '../utils/notice-words';

export function sayPickRefused(
  kind: 'command' | 'skill', sessionId: string, provider: string | undefined,
  getSession: (id: string) => SessionChatState | undefined, commandNotHere: () => void,
): void {
  // No Claude Code behind these two, ever.
  if (provider === 'native' || provider === 'shell') {
    if (kind === 'command' || provider === 'shell') commandNotHere();
    else raiseNotice(sessionId, 'warn', 'skill-cant-start-native', SKILL_CANT_START_NATIVE);
    return;
  }
  if (getSession(sessionId)?.attentionState === 'session-died') {
    raiseNotRunning(sessionId, 'pick-not-live', notRunning(`run the ${kind} in`), getSession);
    return;
  }
  if (provider === 'antigravity') raiseNotice(sessionId, 'warn', 'skill-cant-start', SKILL_CANT_START);
  // Claude Code with a card or pop-up waiting: the "answer it first" notice and its button are already up.
}
