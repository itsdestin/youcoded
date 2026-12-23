// A command or skill picked from the list that guardedPtySend did not type into Claude Code. Say why, once.
import type { SessionChatState } from './chat-types';
import { providerOrLegacyClaude } from '../../shared/session-capabilities';
import { raiseNotice, raiseNotRunning } from './raise-notice';
import { notRunning, SKILL_CANT_START, SKILL_CANT_START_NATIVE } from '../utils/notice-words';

export function sayPickRefused(
  kind: 'command' | 'skill', sessionId: string, provider: string | undefined,
  getSession: (id: string) => SessionChatState | undefined, commandNotHere: () => void,
): void {
  // An exhaustive switch: a new provider has to say what it shows.
  switch (providerOrLegacyClaude(provider)) {
    case 'shell':
      commandNotHere();
      return;
    case 'native':
      if (kind === 'command') commandNotHere();
      else raiseNotice(sessionId, 'warn', 'skill-cant-start-native', SKILL_CANT_START_NATIVE);
      return;
    case 'antigravity':
      if (!saidEnded(kind, sessionId, getSession)) raiseNotice(sessionId, 'warn', 'skill-cant-start', SKILL_CANT_START);
      return;
    case 'claude':
      // Otherwise a card or pop-up is waiting: the "answer it first" notice and its button are already up.
      saidEnded(kind, sessionId, getSession);
  }
}

/** True, with the notice raised, when the chat has ended. */
function saidEnded(kind: 'command' | 'skill', sessionId: string, getSession: (id: string) => SessionChatState | undefined): boolean {
  if (getSession(sessionId)?.attentionState !== 'session-died') return false;
  raiseNotRunning(sessionId, 'pick-not-live', notRunning(`run the ${kind} in`), getSession);
  return true;
}
