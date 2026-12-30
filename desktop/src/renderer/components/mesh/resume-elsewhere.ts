// The start gate's way out (mesh move rebuild, step 2): the app refused to resume a chat because another device has it. It is never a dead end:
// that device on = the chat opens here as a view of it; off = "<computer> is offline" is asked over whatever is on screen, and ContinueAsk.tsx does the continuing itself.
// Anything else = the Resume list opens and runs its own Resume for that row.
import { keepModelPick } from './model-ask';
import { beginOpening } from './chat-opening';
import { announceFailed } from '../../utils/announce';
import type { MeshChatFact } from '../../../shared/mesh-devices-types';

/** App listens: switch to this tab, if this screen has it. Its detail is the session id. */
export const FRONT_TAB_EVENT = 'youcoded:front-tab';

let wanted: string | null = null;
const listeners = new Set<() => void>();

/** The chat id the main process named in its refusal, or null when the failure is something else. */
export const elsewhereChat = (error: unknown): string | null => /mesh-chat-elsewhere:([a-z-]+:[A-Za-z0-9_.-]+)/.exec(String((error as { message?: string } | null)?.message ?? error))?.[1] ?? null;

/** The question for a chat whose computer is off. The asker answers false when this chat has no such question. */
export type ElsewhereQuestion = { fact: MeshChatFact; go: () => void; cancel: () => void };
let asker: ((q: ElsewhereQuestion) => boolean | void) | null = null;
export function setElsewhereAsker(fn: typeof asker): void { asker = fn; }

/** `showList` opens the Resume list; `leave` closes the screen this was pressed on, when that is needed. Answers true when the chat opened here as a view. */
export async function openWhereItRuns(chat: string, openChat: ((chat: string) => Promise<{ ok?: boolean; reason?: string; sessionId?: string; alreadyShown?: true } | undefined>) | undefined, showList: () => void, leave?: () => void): Promise<boolean> {
  const run = beginOpening(chat);
  if (!run) return false;   // pressed again while it waits
  try {
    const r = await openChat?.(chat).catch(() => undefined /* benign: the list below says why */);
    if (r?.ok && r.alreadyShown) window.dispatchEvent(new CustomEvent(FRONT_TAB_EVENT, { detail: r.sessionId }));
    // 'id-clash': an open of this chat got there first, so it IS open
    if (r?.ok || r?.reason === 'id-clash') { keepModelPick(chat, null); leave?.(); return true; }   // opened to watch: that resume is over
    const onward = (): void => { leave?.(); wanted = chat; showList(); listeners.forEach((l) => l()); };
    const fact = asker && !run.stopped ? (await window.claude.mesh?.chats?.(chat).catch(() => undefined /* benign: the list below says why */))?.find((f) => f.chatId === chat) : undefined;
    if (run.stopped) { keepModelPick(chat, null); return false; }
    // WHY said: with no row for this chat the list has nothing to do, and a Resume press must never do nothing
    if (asker && !fact && r?.reason === 'no-such-chat') announceFailed('open this chat');
    if (fact && asker?.({ fact, go: () => { leave?.(); }, cancel: () => keepModelPick(chat, null) }) !== false) return false;
    onward();
    return false;
  } finally { run.done(); }
}
/** For the Resume list: the row it was asked to resume, taken once. */
export function takeWanted<T extends { mesh?: { chatId: string } }>(rows: T[]): T | null {
  const row = wanted ? rows.find((r) => r.mesh?.chatId === wanted) ?? null : null;
  if (row) wanted = null;
  return row;
}
export const dropWanted = (): void => { wanted = null; };
export const onWanted = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
