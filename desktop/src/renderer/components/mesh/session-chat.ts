// session-chat.ts — which chat a tab shows, for the screens that belong to a CHAT (the project-copy strip, and its switch).
// WHY asked of the session list and not stored in the shell: the strip only needs it while a copy exists, and the list already carries `resumeSessionId` (the conversation the tab resumed) and `projectNotHere`.
import { useEffect, useState } from 'react';
import { boundChat, useCopyVersion } from '../../state/project-copy';

export interface SessionChatInfo { id: string; provider?: string; resumeSessionId?: string; projectNotHere?: string; cwd?: string; awaitingStart?: boolean; status?: string }
/** The Mesh's chat id for a tab (`claude-code:<id>` or `native:<id>`), or null for a tab that is no resumed chat. */
export function chatIdOf(s: Pick<SessionChatInfo, 'provider' | 'resumeSessionId'> | undefined): string | null {
  if (!s?.resumeSessionId || s.provider === 'antigravity') return null;   // Antigravity chats stay on one device (Destin)
  return `${s.provider === 'native' ? 'native' : 'claude-code'}:${s.resumeSessionId}`;
}
/** The live tab list, once. */
export async function listTabs(): Promise<SessionChatInfo[]> {
  const list = await window.claude.session.list();
  return Array.isArray(list) ? (list as SessionChatInfo[]) : [];
}
let shared: { at: number; p: Promise<SessionChatInfo[]> } | null = null;
/** The tab list, shared by everything asking within a second (review S8: every message box used to ask for itself). The switch itself always uses the fresh `listTabs`. */
function listTabsShared(): Promise<SessionChatInfo[]> {
  const now = Date.now();
  if (!shared || now - shared.at > 1000) shared = { at: now, p: listTabs() };
  return shared.p;
}
/** Tests only. */
export function forgetSharedTabs(): void { shared = null; }
/** The tab this message box belongs to (null until known). */
export function useSessionTab(sessionId: string): SessionChatInfo | null {
  const [tab, setTab] = useState<SessionChatInfo | null>(null);
  useEffect(() => {
    let live = true;
    setTab(null);
    // WHY a failed list is only logged: no strip then, and the next tab switch asks again
    void listTabsShared().then((l) => { if (live) setTab(l.find((s) => s.id === sessionId) ?? null); }, (cause) => console.warn('[project-copy] could not read the tab list', cause));
    return () => { live = false; };
  }, [sessionId]);
  return tab;
}
/** The chat the tab shows (null until known, and for a tab that shows none). */
export function useSessionChat(sessionId: string): string | null {
  const own = chatIdOf(useSessionTab(sessionId) ?? undefined);
  useCopyVersion();
  // WHY the fallback (two-computer run 4: no strip for a copy started from a watched chat): a tab that shows a chat another device runs has no conversation id of its own; the copy was bound to it when it started
  return own ?? boundChat(sessionId);
}
