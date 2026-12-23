// chat-stuck.ts — a chat that moved to THIS device and cannot run yet, for the strip above its message box (mesh deck rounds 4 and 5). DATA ONLY.
// WHY nothing in the app writes it yet: the engine work that keeps a moved chat here and names why is still being built (today the move gives the chat back).
// Until something calls setChatStuck, no strip appears.
import { useSyncExternalStore } from 'react';

/** `from` = the device the chat came from, when it can still be sent back there. */
export type ChatStuck =
  | { kind: 'signed-out'; from?: { id: string; name: string } }
  | { kind: 'downloading' }
  /** An unexplained failure. `detail` = the real words the program gave. */
  | { kind: 'failed'; from?: { id: string; name: string }; detail?: string };

const by = new Map<string, ChatStuck>();
const subs = new Set<() => void>();
const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };
/** `null` = the chat runs (or left): the strip goes. */
export function setChatStuck(sessionId: string, stuck: ChatStuck | null): void {
  if (stuck) by.set(sessionId, stuck); else if (!by.delete(sessionId)) return;
  for (const cb of [...subs]) cb();
}
export function useChatStuck(sessionId: string | null | undefined): ChatStuck | undefined {
  return useSyncExternalStore(subscribe, () => (sessionId ? by.get(sessionId) : undefined));
}
