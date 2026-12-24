// The start gate's way out (mesh move rebuild, step 2): the app refused to resume a chat because another device has it. It is never a dead end:
// that device on = the chat opens here as a view of it; off (or anything else) = the Resume list opens and runs its own Resume for that row, which shows the existing "device is off" popup.
import { holdPick } from './model-ask';

let wanted: string | null = null;
const listeners = new Set<() => void>();

/** The chat id the main process named in its refusal, or null when the failure is something else. */
export const elsewhereChat = (error: unknown): string | null => /mesh-chat-elsewhere:([a-z-]+:[A-Za-z0-9_.-]+)/.exec(String((error as { message?: string } | null)?.message ?? error))?.[1] ?? null;

/** `showList` opens the Resume list. Answers true when the chat opened here as a view. */
export async function openWhereItRuns(chat: string, openChat: ((chat: string) => Promise<{ ok?: boolean } | undefined>) | undefined, showList: () => void): Promise<boolean> {
  const r = await openChat?.(chat).catch(() => undefined /* benign: the list below says why */);
  if (r?.ok) { holdPick(chat, null); return true; }   // opened to watch: that resume is over
  wanted = chat; showList(); listeners.forEach((l) => l());
  return false;
}
/** For the Resume list: the row it was asked to resume, taken once. */
export function takeWanted<T extends { mesh?: { chatId: string } }>(rows: T[]): T | null {
  const row = wanted ? rows.find((r) => r.mesh?.chatId === wanted) ?? null : null;
  if (row) wanted = null;
  return row;
}
export const onWanted = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
