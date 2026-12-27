// A "previous chats" row tapped on the phone. A chat that runs on this device opens as a past tab, restarted at its first
// Send (state/past-chat-reader.ts). A chat that lives on another device is never restarted like that: on = watched, off =
// asked first, and anything else is the Resume list's to say.
import { noteLeftForChat, openPastChat, type PastChat } from '../../state/past-chat-reader';
import { resumeRoute } from '../MeshChatBits';
import { openWhereItRuns } from './resume-elsewhere';

/** App opens the Resume list on this. */
export const OPEN_RESUME_LIST_EVENT = 'youcoded:open-resume-list';

export function openPreviousChat(chat: PastChat): void {
  const fact = chat.mesh;
  if (!fact || resumeRoute(fact) === 'normal') { openPastChat(chat); return; }
  noteLeftForChat();
  void openWhereItRuns(fact.chatId, (c) => window.claude.mesh?.openChat?.(c) ?? Promise.resolve(undefined), () => window.dispatchEvent(new Event(OPEN_RESUME_LIST_EVENT)));
}
