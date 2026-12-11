// session-chat.ts — which chat a tab shows, for the screens that belong to a CHAT (the project-copy strip, and its switch).
// WHY asked of the session list and not stored in the shell: the strip only needs it while a copy exists, and the list already carries `resumeSessionId` (the conversation the tab resumed) and `projectNotHere`.
import { useEffect, useState } from 'react';

export interface SessionChatInfo { id: string; provider?: string; resumeSessionId?: string; projectNotHere?: string; cwd?: string }
/** The Mesh's chat id for a tab (`claude-code:<id>` or `native:<id>`), or null for a tab that is no resumed chat. */
export function chatIdOf(s: Pick<SessionChatInfo, 'provider' | 'resumeSessionId'> | undefined): string | null {
  if (!s?.resumeSessionId) return null;
  return `${s.provider === 'native' ? 'native' : 'claude-code'}:${s.resumeSessionId}`;
}
/** The live tab list, once. */
export async function listTabs(): Promise<SessionChatInfo[]> {
  const list = await window.claude.session.list();
  return Array.isArray(list) ? (list as SessionChatInfo[]) : [];
}
/** The chat the tab shows (null until known, and for a tab that shows none). */
export function useSessionChat(sessionId: string): string | null {
  const [chat, setChat] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setChat(null);
    // WHY a failed list is only logged: no strip then, and the next tab switch asks again
    void listTabs().then((l) => { if (live) setChat(chatIdOf(l.find((s) => s.id === sessionId))); }, (cause) => console.warn('[project-copy] could not read the tab list', cause));
    return () => { live = false; };
  }, [sessionId]);
  return chat;
}
