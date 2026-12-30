// session-chat.ts — which chat a tab shows, for the screens that belong to a CHAT (the project-copy strip, and its switch).
// WHY asked of the session list and not stored in the shell: the strip only needs it while a copy exists, and the list already carries `resumeSessionId` (the conversation the tab resumed) and `projectNotHere`.
import { useEffect, useState } from 'react';
import { boundChat, useCopyVersion } from '../../state/project-copy';
import { useSyncProblems } from '../../state/sync-problems';
import { meshKindOf } from '../../../shared/mesh-chat-kind';

export interface SessionChatInfo { id: string; provider?: string; resumeSessionId?: string; /** The Mesh's id for the chat, when its file here is named otherwise. */ chatId?: string; projectNotHere?: string; cwd?: string; awaitingStart?: boolean; status?: string }
/** The Mesh's chat id for a tab (mesh-chat-kind.ts), or null for a tab that is no resumed chat. */
export function chatIdOf(s: Pick<SessionChatInfo, 'provider' | 'resumeSessionId' | 'chatId'> | undefined): string | null {
  if (!s?.resumeSessionId) return null;
  return s.chatId ?? `${meshKindOf(s.provider)}:${s.resumeSessionId}`;
}
/** The live tab list, once. */
export async function listTabs(): Promise<SessionChatInfo[]> {
  const list = await window.claude.session.list();
  return Array.isArray(list) ? (list as SessionChatInfo[]) : [];
}
let shared: { at: number; seen: unknown; p: Promise<SessionChatInfo[]> } | null = null;
/** The tab list, shared by everything asking within a second (review S8: every message box used to ask for itself). The switch itself always uses the fresh `listTabs`.
 *  WHY not shared when it lacks the asker's tab, or predates the problem list the asker holds: a list read a moment before the tab opened, or before its folder was
 *  settled, left that tab unknown until the person switched away and back. */
async function listTabsShared(sessionId: string, seen: unknown): Promise<SessionChatInfo[]> {
  const fresh = () => { shared = { at: Date.now(), seen, p: listTabs() }; return shared.p; };
  if (!shared || shared.seen !== seen || Date.now() - shared.at > 1000) return fresh();
  const list = await shared.p;
  return list.some((s) => s.id === sessionId) ? list : fresh();
}
/** Tests only. */
export function forgetSharedTabs(): void { shared = null; }
/** The tab this message box belongs to (null until known). Read again when the sync problem list changes: the notice that names this tab's project must not wait for a tab switch. */
export function useSessionTab(sessionId: string): SessionChatInfo | null {
  const { projects } = useSyncProblems();
  const [read, setRead] = useState<{ id: string; tab: SessionChatInfo | null } | null>(null);
  useEffect(() => {
    let live = true;
    // WHY a failed list is only logged: no strip then, and the next tab switch asks again
    void listTabsShared(sessionId, projects).then((l) => { if (live) setRead({ id: sessionId, tab: l.find((s) => s.id === sessionId) ?? null }); }, (cause) => console.warn('[project-copy] could not read the tab list', cause));
    return () => { live = false; };
  }, [sessionId, projects]);
  return read?.id === sessionId ? read.tab : null;
}
/** The chat the tab shows (null until known, and for a tab that shows none). */
export function useSessionChat(sessionId: string): string | null {
  const own = chatIdOf(useSessionTab(sessionId) ?? undefined);
  useCopyVersion();
  // WHY the fallback (two-computer run 4: no strip for a copy started from a watched chat): a tab that shows a chat another device runs has no conversation id of its own; the copy was bound to it when it started
  return own ?? boundChat(sessionId);
}
