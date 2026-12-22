// raise-notice.ts: how code says, in the chat the action was FOR (never whichever is on screen
// when the reply lands):
//   can't do it here or now   amber, leaves on your next action
//   failed                    red (plus a list dot if you are elsewhere), leaves on your next action
//   not sure it went through  amber, stays until you send again or dismiss it
import type { SessionChatState } from './chat-types';
import { clearChatNotice, showChatNotice, stillBusy, stillNotLive, type ChatNotice } from './chat-notice-store';
import { isTurnBusy } from '../hooks/useStreamingGate';
import { commandNotInNativeChat, skillWhichOne } from '../utils/notice-words';

type Extra = Pick<ChatNotice, 'actions' | 'stillTrue' | 'recheckEverySecond'>;

/** The one raiser. Tone is the only real difference; `leave: 'resolved'` keeps a "not sure" notice. */
export function raiseNotice(
  sessionId: string, tone: 'warn' | 'error', key: string, text: string,
  extra: Extra & Partial<Pick<ChatNotice, 'leave'>> = {},
): void {
  showChatNotice(sessionId, { key, text, tone, leave: 'next-action', ...extra });
}

/**
 * "Still working": a Stop button, gone when the reply ends. State is checked first: a screen
 * that does not know a reply is running would otherwise drop the notice at once.
 */
export function raiseBusy(
  sessionId: string, key: string, text: string,
  io: { getSession?: (id: string) => SessionChatState | undefined; stop: () => void },
): void {
  const get = () => io.getSession?.(sessionId);
  const knownBusy = !!get() && isTurnBusy(get()!);
  raiseNotice(sessionId, 'warn', key, text, {
    actions: [{ label: 'Stop', primary: true, onClick: io.stop }],
    ...(knownBusy ? { stillTrue: stillBusy(get) } : {}),
  });
}

/** "This session isn't running": leaves when it runs again, else on your next action. */
export function raiseNotRunning(
  sessionId: string, key: string, text: string,
  getSession?: (id: string) => SessionChatState | undefined,
): void {
  const get = () => getSession?.(sessionId);
  const endedAtRaise = get()?.attentionState === 'session-died';
  const isLive = () => {
    const s = get();
    if (!s) return false;
    if (s.isThinking) return true;
    return endedAtRaise && s.attentionState !== 'session-died';
  };
  raiseNotice(sessionId, 'warn', key, text, endedAtRaise ? { stillTrue: stillNotLive(isLive) } : {});
}

/** "Browse skills" asks App to open the marketplace. */
export const OPEN_MARKETPLACE_EVENT = 'youcoded:open-marketplace';
export const browseSkillsAction = (): NonNullable<ChatNotice['actions']>[number] => ({
  label: 'Browse skills', primary: true,
  onClick: () => window.dispatchEvent(new Event(OPEN_MARKETPLACE_EVENT)),
});

/** "/doctor isn't available..." in that chat's strip. */
export function raiseCommandNotHere(sessionId: string, command: string): void {
  raiseNotice(sessionId, 'warn', 'not-in-native-runtime', commandNotInNativeChat(command));
}

/** Two skills share the typed name: one button per full id. A question, not a failure. */
const WHICH_SKILL_KEY = 'skill-which-one';
export function raiseWhichSkill(sessionId: string, skill: string, fullIds: string[], run: (fullId: string) => void): void {
  raiseNotice(sessionId, 'warn', WHICH_SKILL_KEY, skillWhichOne(skill), {
    actions: fullIds.map((id) => ({ label: id, onClick: () => { clearChatNotice(sessionId, WHICH_SKILL_KEY); run(id); } })),
  });
}
