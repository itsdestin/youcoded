// hand-over-follow.ts — the old tab of a chat that was taken to another device, when no replacement has come.
//
// The engine says `session:replaced [old, '']` when the chat's session here ends, and `session:replaced [old, new]` once the new tab is announced (components/mesh/use-tab-replaced.ts swaps them).
// WHY the old tab stays in between (make before break): a window whose only tab it was would otherwise have no message box for a moment, and keys typed then were lost.
import { isGone, keepDraftForChat } from './chat-draft';
import { showChatNotice } from './chat-notice-store';
import { CHAT_MOVED_AWAY } from '../utils/notice-words';
import { openWhereItRuns } from '../components/mesh/resume-elsewhere';
import { beginOpening } from '../components/mesh/chat-opening';

/** How long an ended old tab waits for its replacement before it SAYS so (it is never removed or replaced on a timer). About the time the main process keeps asking for the new device's copy after a brief "gone". */
export const MOVED_NOTICE_MS = 4000;

/** The old tab of a moved chat whose replacement never came says so, and (when the chat's id is known) offers to open the chat where it runs now. */
export function raiseMovedAway(id: string, chat: string | undefined, open: (oldId: string, chat: string) => void): void {
  showChatNotice(id, { key: 'chat-moved-away', text: CHAT_MOVED_AWAY, tone: 'warn', leave: 'resolved',
    actions: chat ? [{ label: 'Open chat', primary: true, onClick: () => open(id, chat) }] : undefined });
}

/** The old tab's "Open chat". WHY it never ends in an error: the computer the chat went to may be off or removed, and the Resume list's own row is where "Continue here" is. */
export async function openMovedChat(chat: string, d: { openChat?: (chat: string) => Promise<{ ok: boolean; sessionId?: string; reason?: string } | undefined>; show: (sessionId: string) => void; showList: () => void }): Promise<void> {
  const run = beginOpening(chat, 'Opening chat…');
  if (!run) return;   // pressed again while it waits
  const r = await d.openChat?.(chat).catch(() => undefined /* benign: the list says why */).finally(() => run.done());
  if (r?.ok && r.sessionId) { d.show(r.sessionId); return; }
  if (r?.reason === 'id-clash') return; // the automatic open got there first: the chat IS open, and that open swaps this tab out
  await openWhereItRuns(chat, async () => r, d.showList);
}

/** Closing a tab whose session the engine already ended (a leftover view). WHY (review 5): it must NOT be a "the person closed this chat" close (`userClose` tells the person's other devices, and the chat may now run on one of them), and the engine has no session left to send an end-of-tab event for, so the tab is removed here. True when it was such a tab (nothing more to do). */
export function closeLeftoverTab(id: string, d: { destroy: (id: string) => unknown; removeLocally: (id: string) => void; /** the chat's id when known: its draft is kept for the chat's next tab */ chat?: string }): boolean {
  if (!isGone(id)) return false;
  keepDraftForChat(d.chat, id);   // words left in its box are the chat's draft, not the tab's: they stay (item: closing a leftover tab must not lose them)
  void d.destroy(id);       // a plain local teardown: no `userClose`
  d.removeLocally(id);
  return true;
}
