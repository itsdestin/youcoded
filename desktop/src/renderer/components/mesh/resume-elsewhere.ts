// The start gate's way out (mesh move rebuild, step 2): the app refused to resume a chat because another device has it. It is never a dead end:
// that device on = the chat opens here as a view of it; off = "<computer> is offline" is asked over whatever is on screen (ContinueAsk.tsx), and only "Continue here" moves on to the Resume list,
// which does the continuing. Anything else = the Resume list opens and runs its own Resume for that row.
import { holdPick } from './model-ask';
import { beginOpening } from './chat-opening';
import type { MeshChatFact } from '../../../shared/mesh-devices-types';

let wanted: string | null = null;
const listeners = new Set<() => void>();

/** The chat id the main process named in its refusal, or null when the failure is something else. */
export const elsewhereChat = (error: unknown): string | null => /mesh-chat-elsewhere:([a-z-]+:[A-Za-z0-9_.-]+)/.exec(String((error as { message?: string } | null)?.message ?? error))?.[1] ?? null;

/** The question for a chat whose computer is off. The asker answers false when this chat has no such question. */
export type ElsewhereQuestion = { fact: MeshChatFact; go: () => void; cancel: () => void };
let asker: ((q: ElsewhereQuestion) => boolean | void) | null = null;
export function setElsewhereAsker(fn: typeof asker): void { asker = fn; }
let answered: string | null = null;

/** `showList` opens the Resume list; `leave` closes the screen this was pressed on, when that is needed. Answers true when the chat opened here as a view. */
export async function openWhereItRuns(chat: string, openChat: ((chat: string) => Promise<{ ok?: boolean; reason?: string } | undefined>) | undefined, showList: () => void, leave?: () => void): Promise<boolean> {
  const run = beginOpening(chat);
  if (!run) return false;   // pressed again while it waits
  try {
    const r = await openChat?.(chat).catch(() => undefined /* benign: the list below says why */);
    // 'id-clash': an open of this chat got there first, so it IS open
    if (r?.ok || r?.reason === 'id-clash') { holdPick(chat, null); leave?.(); return true; }   // opened to watch: that resume is over
    const onward = (): void => { leave?.(); wanted = chat; showList(); listeners.forEach((l) => l()); };
    const fact = asker && !run.stopped ? (await window.claude.mesh?.chats?.(chat).catch(() => undefined /* benign: the list below says why */))?.find((f) => f.chatId === chat) : undefined;
    if (run.stopped) { holdPick(chat, null); return false; }
    if (fact && asker?.({ fact, go: () => { answered = chat; onward(); }, cancel: () => holdPick(chat, null) }) !== false) return false;
    onward();
    return false;
  } finally { run.done(); }
}
/** For the Resume list: the row it was asked to resume, taken once. `confirmed`: "Continue here" has been pressed already. */
export function takeWanted<T extends { mesh?: { chatId: string } }>(rows: T[]): (T & { confirmed?: boolean }) | null {
  const row = wanted ? rows.find((r) => r.mesh?.chatId === wanted) ?? null : null;
  if (!row) return null;
  const confirmed = answered === wanted;
  wanted = null; answered = null;
  return confirmed ? { ...row, confirmed } : row;
}
export const onWanted = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
